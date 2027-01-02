import { spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
} from './project-fixture.ts';

test('parallel lanes run in isolated child processes with metrics forwarded and fd 3 hidden', () => {
  const root = testTempDir('collect-parallel-process-');
  const settings = parse(defaultProjectYaml());
  const actions = 'scripts/ops/watch/actions.ts';
  settings.ops.watchProbes = [
    { id: 'actions', source: 'product', entrypoint: actions },
  ];
  const checkout = projectFixture(join(root, 'product'), stringify(settings));
  const pidFile = join(root, 'lane-ppid.txt');
  mkdirSync(join(checkout, 'scripts/ops/watch'), { recursive: true });
  writeFileSync(
    join(checkout, actions),
    `
      import { fstatSync, statSync, writeFileSync } from 'node:fs';
      if (process.env.FACTORY_TICK_ACCOUNTING || process.env.FACTORY_TICK_PROFILE) process.exit(1);
      let inherited;
      try { inherited = fstatSync(3); } catch {}
      const accounting = statSync(process.env.FACTORY_TEST_ACCOUNT_FILE);
      if (inherited?.dev === accounting.dev && inherited.ino === accounting.ino) process.exit(1);
      writeFileSync(process.env.FACTORY_TEST_PID_FILE, String(process.ppid));
      console.log(JSON.stringify({
        calls: 1,
        observations: [{ subject: 'gate:42', state: 'running', fields: {} }],
      }));
    `,
  );
  fixtureGit(checkout, 'add', 'scripts');
  fixtureGit(checkout, 'commit', '--quiet', '-m', 'Add lane pid probe hook');
  fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  const bin = join(root, 'bin');
  mkdirSync(bin);
  standIn(
    join(bin, 'gh'),
    `#!/bin/sh
case "$2" in
  rate_limit) echo '{"resources":{"core":{"limit":5000,"remaining":5000}}}';;
  *'issues?state=open&'*) echo '[{"number":9,"title":"Task","labels":[{"name":"role:platform"}],"body":""}]';;
  *) exit 1;;
esac
`,
  );

  const home = join(root, 'state');
  mkdirSync(home);
  const accounting = join(root, 'accounting');
  const fd = openSync(accounting, 'wx', 0o600);
  const driver = join(root, 'parallel-driver.mjs');
  writeFileSync(
    driver,
    `
      import { collectParallel } from ${JSON.stringify(new URL('../collect-parallel.ts', import.meta.url).href)};
      import { COLLECT_LANES } from ${JSON.stringify(new URL('../collect-lanes.ts', import.meta.url).href)};
      import { factoryPaths } from ${JSON.stringify(new URL('../log.ts', import.meta.url).href)};
      import { tickMetrics, writeTickAccounting } from ${JSON.stringify(new URL('../tick-metrics.ts', import.meta.url).href)};
      const reports = await collectParallel(
        COLLECT_LANES.flat().filter((c) => ['actions', 'backlog'].includes(c.name)),
        { paths: factoryPaths(), now: () => new Date('2026-12-20T00:00:00Z') },
      );
      writeTickAccounting('gh', tickMetrics().githubCommands);
      console.log(JSON.stringify({ parentPid: process.pid, reports, metrics: tickMetrics() }));
    `,
  );

  const result = spawnSync(process.execPath, [driver], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe', fd],
    env: {
      PATH: `${bin}:${process.env.PATH!}`,
      HOME: root,
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: checkout,
      FACTORY_TICK_PROFILE: '1',
      FACTORY_TICK_ACCOUNTING: '1',
      FACTORY_TEST_ACCOUNT_FILE: accounting,
      FACTORY_TEST_PID_FILE: pidFile,
      VITEST: '1',
    },
  });
  closeSync(fd);

  expect(result.status, result.stderr).toBe(0);
  const payload = JSON.parse(result.stdout) as {
    parentPid: number;
    reports: Array<{ name: string; ok: boolean; events: number }>;
    metrics: { githubCommands: number };
  };
  const lanePid = Number(readFileSync(pidFile, 'utf8').trim());
  expect(lanePid).toBeGreaterThan(0);
  // Under worker_threads, a hook's ppid was the parent process PID itself.
  expect(lanePid).not.toBe(payload.parentPid);
  expect(payload.reports).toMatchObject([
    { name: 'actions', ok: true, events: 1 },
    { name: 'backlog', ok: true, events: 1 },
  ]);
  expect(payload.metrics.githubCommands).toBe(2);
  expect(readFileSync(accounting, 'utf8')).toBe('gh 2\n');
});

test('a lane process killed by a signal does not crash the parent and still completes the other lane', () => {
  const root = testTempDir('collect-parallel-signal-');
  const checkout = projectFixture(join(root, 'product'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  standIn(
    join(bin, 'gh'),
    `#!/bin/sh
case "$2" in
  rate_limit) echo '{"resources":{"core":{"limit":5000,"remaining":5000}}}';;
  *'issues?state=open&'*) echo '[{"number":11,"title":"Work","labels":[{"name":"role:platform"}],"body":""}]';;
  *) exit 1;;
esac
`,
  );

  const signalWorker = join(root, 'signal-worker.ts');
  writeFileSync(signalWorker, `process.kill(process.pid, 'SIGTERM');\n`);

  const home = join(root, 'state');
  mkdirSync(home);
  const driver = join(root, 'signal-driver.mjs');
  writeFileSync(
    driver,
    `
      import { collectParallel, runLane } from ${JSON.stringify(new URL('../collect-parallel.ts', import.meta.url).href)};
      import { COLLECT_LANES } from ${JSON.stringify(new URL('../collect-lanes.ts', import.meta.url).href)};
      import { factoryPaths } from ${JSON.stringify(new URL('../log.ts', import.meta.url).href)};
      const reports = await collectParallel(
        COLLECT_LANES.flat().filter((c) => ['actions', 'deploys', 'backlog'].includes(c.name)),
        { paths: factoryPaths() },
        (input) =>
          input.names.includes('actions')
            ? runLane(input, ${JSON.stringify(signalWorker)})
            : runLane(input),
      );
      console.log(JSON.stringify(reports));
    `,
  );

  const result = spawnSync(process.execPath, [driver], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH!}`,
      HOME: root,
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: checkout,
      VITEST: '1',
    },
  });

  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject([
    { name: 'actions', ok: false, error: 'collector worker failed', events: 0 },
    { name: 'deploys', ok: false, error: 'collector worker failed', events: 0 },
    { name: 'backlog', ok: true, events: 1, calls: 2 },
  ]);
});

test('a large folded state (>128 KB) still runs lanes concurrently with synchronous github and strips tick env from context', () => {
  const root = testTempDir('collect-parallel-large-state-');
  const settings = parse(defaultProjectYaml());
  const actions = 'scripts/ops/watch/actions.ts';
  settings.ops.watchProbes = [
    { id: 'actions', source: 'product', entrypoint: actions },
  ];
  const checkout = projectFixture(join(root, 'product'), stringify(settings));
  const laneStarted = join(root, 'lane-started');
  mkdirSync(join(checkout, 'scripts/ops/watch'), { recursive: true });
  writeFileSync(
    join(checkout, actions),
    `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(laneStarted)}, 'started');
      console.log(JSON.stringify({
        calls: 0,
        observations: [{ subject: 'gate:99', state: 'running', fields: {} }],
      }));
    `,
  );
  fixtureGit(checkout, 'add', 'scripts');
  fixtureGit(checkout, 'commit', '--quiet', '-m', 'Add large-state hook');
  fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  const home = join(root, 'state');
  mkdirSync(home);
  // Seed >128 KB of folded state (well above macOS Unix socketpair buffers).
  const events: string[] = [];
  for (let i = 1; i <= 250; i++) {
    events.push(
      JSON.stringify({
        v: 1,
        by: 'collector:backlog',
        ts: '2026-12-20T00:00:00Z',
        op: 'set',
        subject: `issue:${i}`,
        state: 'open',
        title: `Issue ${i} ${'x'.repeat(500)}`,
      }),
    );
  }
  writeFileSync(join(home, 'events.jsonl'), events.join('\n') + '\n');

  const driver = join(root, 'large-state-driver.mjs');
  writeFileSync(
    driver,
    `
      import { existsSync, readdirSync } from 'node:fs';
      import { collectParallel, runLane } from ${JSON.stringify(new URL('../collect-parallel.ts', import.meta.url).href)};
      import { COLLECT_LANES } from ${JSON.stringify(new URL('../collect-lanes.ts', import.meta.url).href)};
      import { factoryPaths } from ${JSON.stringify(new URL('../log.ts', import.meta.url).href)};
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      let laneEnvLeaked = false;
      const github = {
        name: 'github',
        collect() {
          const deadline = Date.now() + 8_000;
          while (!existsSync(${JSON.stringify(laneStarted)}) && Date.now() < deadline) {
            Atomics.wait(sleeper, 0, 0, 25);
          }
          if (!existsSync(${JSON.stringify(laneStarted)})) {
            throw new Error('lane stalled behind synchronous github');
          }
          return { observations: [] };
        },
      };
      const actionsCollector = COLLECT_LANES.flat().find((c) => c.name === 'actions');
      const reports = await collectParallel(
        [github, actionsCollector],
        { paths: factoryPaths() },
        (input) => {
          if (input.context.env.FACTORY_TICK_PROFILE || input.context.env.FACTORY_TICK_ACCOUNTING) {
            laneEnvLeaked = true;
          }
          return runLane(input);
        },
      );
      const leftovers = readdirSync(${JSON.stringify(home)}).filter((name) => name.startsWith('.collect-lane-'));
      console.log(JSON.stringify({ reports, laneEnvLeaked, leftovers }));
    `,
  );

  const result = spawnSync(process.execPath, [driver], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH!,
      HOME: root,
      FACTORY_HOME: home,
      FACTORY_PRODUCT_DIR: checkout,
      FACTORY_TICK_PROFILE: '1',
      FACTORY_TICK_ACCOUNTING: '1',
      VITEST: '1',
    },
  });

  expect(result.status, result.stderr).toBe(0);
  const payload = JSON.parse(result.stdout) as {
    reports: Array<{ name: string; ok: boolean; error?: string }>;
    laneEnvLeaked: boolean;
    leftovers: string[];
  };
  expect(payload.laneEnvLeaked).toBe(false);
  expect(payload.leftovers).toEqual([]);
  expect(payload.reports).toMatchObject([
    { name: 'github', ok: true },
    { name: 'actions', ok: true, events: 1 },
  ]);
});
