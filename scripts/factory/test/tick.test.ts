import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const source = join(import.meta.dirname, '..');
const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Factory test',
  GIT_AUTHOR_EMAIL: 'factory-test@example.invalid',
  GIT_COMMITTER_NAME: 'Factory test',
  GIT_COMMITTER_EMAIL: 'factory-test@example.invalid',
};

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
  }).trim();
}

function setup(
  publish: boolean,
  symlinkApp: boolean,
  failOffline = false,
  repairManifest = false,
  manifestStaysBroken = false,
) {
  const home = realpathSync(testTempDir('factory-tick-'));
  const remote = join(home, 'remote');
  const scripts = join(remote, 'scripts/factory');
  const app = join(home, 'app');
  const product = join(home, 'product');
  const bin = join(home, 'bin');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(bin);
  git(remote, 'init', '-q', '-b', 'main');
  for (const file of [
    'app-release.py',
    'project-bootstrap.ts',
    'legacy-installation.ts',
    'installation.ts',
    'project-cli.ts',
    'install-commands.sh',
    'retired-names.sh',
  ]) {
    cpSync(join(source, file), join(scripts, file));
  }
  writeFileSync(
    join(remote, 'package.json'),
    '{"type":"module","dependencies":{}}\n',
  );

  const update = readFileSync(join(source, 'update.sh'), 'utf8');
  const tick = readFileSync(join(source, 'tick.sh'), 'utf8');
  const projectEnv = readFileSync(join(source, 'project-env.sh'), 'utf8');
  function commit(release: 'previous' | 'candidate') {
    // Remove the refresh stamp on entry to the candidate to exercise the
    // restart guard independently of the ten-minute refresh interval.
    const clearStamp =
      release === 'candidate' ? 'rm -f "$FACTORY_HOME/app-updated"\n' : '';
    writeFileSync(
      join(scripts, 'tick.sh'),
      `echo 'tick ${release}'\n${clearStamp}${tick}`,
    );
    writeFileSync(
      join(scripts, 'update.sh'),
      `if [[ \${1:-} != --locked ]]; then echo update; fi\n${update}`,
    );
    writeFileSync(
      join(scripts, 'project-env.sh'),
      `${projectEnv}
load_factory_project() { echo 'config ${release}'; }
ensure_factory_dependencies() {
  echo 'prepare ${release} while live at' "$(git -C "$FACTORY_HOME/app" rev-parse HEAD)"
}
`,
    );
    writeFileSync(
      join(scripts, 'factory.ts'),
      `if (process.env.FACTORY_TICK_REEXEC !== undefined) console.log('restart guard leaked');
console.log('${release}', ...process.argv.slice(2));
if (process.argv[2] === 'host-offline' && process.env.FACTORY_TEST_FAIL_OFFLINE) process.exitCode = 1;\n`,
    );
    if (repairManifest) {
      mkdirSync(join(remote, '.factory'), { recursive: true });
      writeFileSync(
        join(remote, '.factory/legacy-installation.json'),
        release === 'previous' || manifestStaysBroken
          ? `broken JSON ${release}`
          : JSON.stringify({
              home: '.local/share/old-factory',
              configDir: '.config/old-factory',
              jobPrefix: 'com.acme.old-factory-',
              repo: 'acme/old-factory',
            }),
      );
    }
    git(remote, 'add', '--all');
    git(remote, 'commit', '-qm', release);
    return git(remote, 'rev-parse', 'HEAD');
  }

  const previous = commit('previous');
  git(home, 'clone', '-q', remote, app);
  git(home, 'clone', '-q', remote, product);
  if (symlinkApp) {
    const release = join(home, 'app-release.previous');
    renameSync(app, release);
    symlinkSync(release, app);
  }
  const candidate = commit('candidate');
  standIn(
    join(bin, 'gh'),
    `#!/bin/sh\necho ${publish ? 'success' : 'failure'}\n`,
  );
  const run = () =>
    spawnSync('bash', [join(app, 'scripts/factory/tick.sh')], {
      cwd: home,
      env: {
        ...gitEnv,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        FACTORY_HOME: home,
        ...(failOffline ? { FACTORY_TEST_FAIL_OFFLINE: '1' } : {}),
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
  return { home, app, product, previous, candidate, run };
}

test.each([false, true])(
  'the tick resumes once on the published SHA (starts with app symlink: %s)',
  (symlinkApp) => {
    const { app, previous, candidate, run } = setup(true, symlinkApp);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(git(app, 'rev-parse', 'HEAD')).toBe(candidate);
    const lines = result.stdout.trim().split('\n');
    expect(lines.slice(0, 5)).toEqual([
      'tick previous',
      'update',
      `prepare candidate while live at ${previous}`,
      'tick candidate',
      'config candidate',
    ]);
    expect(lines.filter((line) => line === 'update')).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('tick '))).toHaveLength(2);
    expect(lines).not.toContain('restart guard leaked');
    expect(lines.filter((line) => line.endsWith(' collect'))).toEqual([
      'candidate collect',
    ]);
    expect(
      lines.filter((line) => line.endsWith(' refresh-workflows --write')),
    ).toEqual(['candidate refresh-workflows --write']);
    expect(lines.indexOf('candidate refresh-workflows --write')).toBeLessThan(
      lines.indexOf('candidate auto-queue --write'),
    );
  },
);

test('the scheduled tick updates a product with a broken compatibility declaration', () => {
  const { app, product, previous, candidate, run } = setup(
    false,
    true,
    false,
    true,
  );
  expect(
    readFileSync(join(product, '.factory/legacy-installation.json'), 'utf8'),
  ).toBe('broken JSON previous');
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('previous collect');
  expect(git(app, 'rev-parse', 'HEAD')).toBe(previous);
  expect(git(product, 'rev-parse', 'HEAD')).toBe(candidate);
  expect(
    JSON.parse(
      readFileSync(join(product, '.factory/legacy-installation.json'), 'utf8'),
    ).home,
  ).toBe('.local/share/old-factory');
});

test('the collect tick leaves command installation to the installer even with a broken compatibility declaration', () => {
  const { home, run } = setup(false, true, false, true, true);
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('previous collect');
  expect(existsSync(join(home, '.local/bin/crewmill'))).toBe(false);
});

test('updating only the product leaves the current tick running once', () => {
  const { app, product, previous, candidate, run } = setup(false, true);
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(git(product, 'rev-parse', 'HEAD')).toBe(candidate);
  expect(git(app, 'rev-parse', 'HEAD')).toBe(previous);
  const lines = result.stdout.trim().split('\n');
  expect(lines.filter((line) => line.startsWith('tick '))).toEqual([
    'tick previous',
  ]);
  expect(lines.filter((line) => line === 'update')).toHaveLength(1);
  expect(lines.filter((line) => line.endsWith(' collect'))).toEqual([
    'previous collect',
  ]);
});

test('the tick resumes once when the updater replaces a drifted release at the same SHA', () => {
  const { app, previous, run } = setup(false, true);
  const oldRelease = realpathSync(app);
  writeFileSync(join(oldRelease, 'drift'), '');
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(git(app, 'rev-parse', 'HEAD')).toBe(previous);
  expect(realpathSync(app)).not.toBe(oldRelease);
  const lines = result.stdout.trim().split('\n');
  expect(lines.filter((line) => line.startsWith('tick '))).toEqual([
    'tick previous',
    'tick previous',
  ]);
  expect(lines.filter((line) => line === 'update')).toHaveLength(1);
  expect(lines).not.toContain('restart guard leaked');
  expect(lines.filter((line) => line.endsWith(' collect'))).toEqual([
    'previous collect',
  ]);
});

test('the installed collect tick closes tasks after a host-offline failure', () => {
  const { run } = setup(true, false, true);
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  const lines = result.stdout.trim().split('\n');
  expect(lines.filter((line) => line.includes('host-offline'))).toEqual([
    'candidate host-offline --write',
    expect.stringContaining('the host-offline pass failed'),
  ]);
  expect(lines.at(-1)).toBe('candidate close-tasks --write');
});
