import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { fixtureGit, projectFixture } from '../../test/project-fixture.ts';

const root = join(import.meta.dirname, '../../../..');
const entry = 'scripts/factory/dashboard/server.ts';
const css = 'scripts/factory/dashboard/ui/style.css';

test('keeps serving through product landings and exits for a new factory release', async () => {
  const home = realpathSync(testTempDir('dashboard-release-'));
  const product = projectFixture(join(home, 'product'));

  const app = join(home, 'app');
  const initial = join(home, 'app-release.initial0');
  mkdirSync(initial);
  cpSync(join(root, 'scripts'), join(initial, 'scripts'), { recursive: true });
  cpSync(join(root, 'package.json'), join(initial, 'package.json'));
  symlinkSync(join(root, 'node_modules'), join(initial, 'node_modules'));
  fixtureGit(initial, 'init', '--quiet', '--initial-branch=main');
  fixtureGit(initial, 'add', css);
  fixtureGit(initial, 'commit', '--quiet', '-m', 'Initial factory release');
  symlinkSync(initial, app);

  const preload = join(home, 'poll.mjs');
  writeFileSync(
    preload,
    `import { Server } from 'node:net';
import { mock } from 'node:test';
const listen = Server.prototype.listen;
mock.method(Server.prototype, 'listen', function (_port, ...args) {
  return listen.call(this, 0, ...args);
});
mock.timers.enable({ apis: ['setInterval'] });
process.on('message', () => {
  mock.timers.tick(60_000);
  process.send('polled');
});
`,
  );
  const children: ReturnType<typeof fork>[] = [];
  async function start() {
    const child = fork(join(app, entry), {
      cwd: product,
      env: {
        ...process.env,
        FACTORY_DASHBOARD_CONFIG: join(home, 'no-dashboard-config.json'),
        FACTORY_DASHBOARD_RESTART_ON_CHANGE: '1',
        FACTORY_HOME: home,
        FACTORY_DATA: home,
        FACTORY_PRODUCT_DIR: product,
      },
      execArgv: [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '--import',
        preload,
      ],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(child);
    let output = '';
    child.stdout!.on('data', (data: Buffer) => {
      output += data.toString();
    });
    child.stderr!.on('data', (data: Buffer) => {
      output += data.toString();
    });
    await expect
      .poll(() => output, { timeout: 5_000 })
      .toMatch(/this Mac: http:\/\/127\.0\.0\.1:\d+\//);
    const url = /this Mac: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(output)![1]!;
    return {
      output: () => output,
      async expectCleanExit() {
        await expect
          .poll(() => [child.exitCode, child.signalCode], { timeout: 5_000 })
          .toEqual([0, null]);
      },
      async poll() {
        const checked = once(child, 'message', {
          signal: AbortSignal.timeout(5_000),
        });
        child.send('poll');
        expect((await checked)[0]).toBe('polled');
      },
      async get(path = '') {
        const response = await fetch(new URL(path, url), {
          signal: AbortSignal.timeout(2_000),
        });
        expect(response.status).toBe(200);
        return response.text();
      },
    };
  }
  function publish(path: string) {
    execFileSync('python3', [
      '-I',
      join(initial, 'scripts/factory/app-release.py'),
      'publish',
      home,
      path,
    ]);
  }

  try {
    const dashboard = await start();
    await dashboard.get();
    for (const landing of ['First product landing', 'Second product landing']) {
      fixtureGit(product, 'commit', '--quiet', '--allow-empty', '-m', landing);
      await dashboard.poll();
      expect(dashboard.output()).not.toContain('exiting so launchd restarts');
      await dashboard.get();
    }

    const next = join(home, 'app-release.changed0');
    cpSync(initial, next, { recursive: true, verbatimSymlinks: true });
    // A rule, since the bundle drops comments when it minifies.
    const marker = '.updated-factory-release';
    appendFileSync(join(next, css), `\n${marker} { order: 1; }\n`);
    fixtureGit(next, 'commit', '--quiet', '-am', 'Update factory assets');
    publish(next);
    await dashboard.poll();
    await dashboard.expectCleanExit();

    const restarted = await start();
    // The restarted server built its bundle from the new release.
    expect(await restarted.get('assets/app.css')).toContain(marker);
    const repair = join(home, 'app-release.repair00');
    cpSync(next, repair, { recursive: true, verbatimSymlinks: true });
    expect(fixtureGit(repair, 'rev-parse', 'HEAD')).toBe(
      fixtureGit(next, 'rev-parse', 'HEAD'),
    );
    publish(repair);
    await restarted.poll();
    await restarted.expectCleanExit();
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        }
      }),
    );
  }
});
