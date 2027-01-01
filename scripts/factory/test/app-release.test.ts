import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { projectFixture } from './project-fixture.ts';

const source = join(import.meta.dirname, '..');
const node = process.execPath;

function hasPopulatedStore(dir: string): boolean {
  try {
    accessSync(dir, constants.R_OK | constants.X_OK);
    return (
      existsSync(join(dir, 'files')) &&
      readdirSync(join(dir, 'files')).length > 0
    );
  } catch {
    return false;
  }
}

/**
 * Finds the populated pnpm store for offline fixture installs. Under a
 * restricted sandbox where the user's home store is read-only, pnpm's default
 * store-path check falls back to an empty `.pnpm-store` inside the writable
 * tree, while passing `--store-dir` explicitly still reads from the populated
 * store.
 */
function resolvePnpmStore(repoRoot: string, realHome: string): string | null {
  const candidates: string[] = [];
  const modulesYaml = join(repoRoot, 'node_modules/.modules.yaml');
  if (existsSync(modulesYaml)) {
    try {
      const parsed: unknown = parseYaml(readFileSync(modulesYaml, 'utf8'));
      if (
        parsed &&
        typeof parsed === 'object' &&
        'storeDir' in parsed &&
        typeof parsed.storeDir === 'string' &&
        parsed.storeDir.length > 0
      ) {
        candidates.push(resolve(repoRoot, parsed.storeDir));
      }
    } catch {
      // Fall through to environment and standard store locations.
    }
  }
  for (const key of ['pnpm_config_store_dir', 'npm_config_store_dir']) {
    const value = process.env[key];
    if (value) candidates.push(resolve(repoRoot, value));
  }
  const storeBases =
    process.platform === 'darwin'
      ? [join(realHome, 'Library/pnpm/store')]
      : [
          join(
            process.env.XDG_DATA_HOME || join(realHome, '.local/share'),
            'pnpm/store',
          ),
        ];
  for (const base of storeBases) {
    try {
      for (const entry of readdirSync(base)
        .filter((name) => /^v\d+$/.test(name))
        .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))) {
        candidates.push(join(base, entry));
      }
    } catch {
      // Standard store directory absent or unreadable.
    }
  }
  for (const candidate of candidates) {
    if (hasPopulatedStore(candidate)) return candidate;
  }
  return null;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function fixture(extraEnv: NodeJS.ProcessEnv = {}) {
  const home = realpathSync(testTempDir('factory-update-'));
  const remote = join(home, 'remote');
  const bin = join(home, 'bin');
  const app = join(home, 'app');
  mkdirSync(remote);
  mkdirSync(bin);
  mkdirSync(join(remote, 'scripts/factory'), { recursive: true });
  git(remote, 'init', '-b', 'main');
  git(remote, 'config', 'user.name', 'Factory test');
  git(remote, 'config', 'user.email', 'factory-test@example.invalid');
  for (const file of [
    'update.sh',
    'project-env.sh',
    'app-release.py',
    'project-cli.ts',
    'project-bootstrap.ts',
    'compile-cache.ts',
    'legacy-installation.ts',
    'installation.ts',
  ]) {
    cpSync(join(source, file), join(remote, 'scripts/factory', file));
  }
  writeFileSync(join(remote, 'job.mjs'), "console.log('previous')\n");
  git(remote, 'add', '.');
  git(remote, 'commit', '-m', 'Previous release');
  git(home, 'clone', remote, app);
  git(home, 'clone', remote, join(home, 'product'));
  const previous = git(app, 'rev-parse', 'HEAD');

  const repo = join(source, '../..');
  for (const file of ['package.json', 'pnpm-lock.yaml']) {
    cpSync(join(repo, file), join(remote, file));
  }
  writeFileSync(
    join(remote, 'job.mjs'),
    "import { parse } from 'yaml'; console.log(parse('candidate'))\n",
  );
  git(remote, 'add', '.');
  git(remote, 'commit', '-m', 'Add runtime dependencies');
  const target = git(remote, 'rev-parse', 'HEAD');
  const realHome = userInfo().homedir;
  const pnpmStore = resolvePnpmStore(repo, realHome);
  const updateEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // These cases run the real pnpm, which finds its pinned version and its
    // package store under the user's home, not the run's empty one.
    HOME: realHome,
    FACTORY_HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    ...extraEnv,
  };
  const updaterPath = join(app, 'scripts/factory/update.sh');

  standIn(join(bin, 'gh'), '#!/bin/sh\necho success\n');
  const pnpm = execFileSync('sh', ['-c', 'command -v pnpm'], {
    encoding: 'utf8',
  }).trim();
  standIn(
    join(bin, 'pnpm'),
    `#!/bin/sh
set -eu
touch "$FACTORY_HOME/install-started"
while [ ! -e "$FACTORY_HOME/install-continue" ]; do sleep 0.02; done
if [ "$TEST_INSTALL" = fail ]; then exit 17; fi
if [ -n "\${TEST_PNPM_STORE:-}" ]; then
  "$TEST_PNPM" "$@" --offline --store-dir "$TEST_PNPM_STORE"
else
  "$TEST_PNPM" "$@" --offline
fi
if [ "$TEST_INSTALL" = broken ]; then rm node_modules/yaml; fi
`,
  );

  return {
    app,
    home,
    previous,
    target,
    head: () => git(app, 'rev-parse', 'HEAD'),
    nextRelease(name: string) {
      writeFileSync(
        join(remote, 'job.mjs'),
        `import { parse } from 'yaml'; console.log(parse('${name}'))\n`,
      );
      git(remote, 'commit', '-am', name);
      return git(remote, 'rev-parse', 'HEAD');
    },
    overlappingUpdate: () =>
      spawnSync('bash', [updaterPath], {
        cwd: home,
        env: updateEnv,
        encoding: 'utf8',
        timeout: 2000,
      }),
    job: () =>
      spawnSync(node, [join(app, 'job.mjs')], {
        encoding: 'utf8',
      }),
    async update(
      install: 'success' | 'fail' | 'broken',
      during: () => void = () => {},
    ) {
      rmSync(join(home, 'install-started'), { force: true });
      rmSync(join(home, 'install-continue'), { force: true });
      const output: string[] = [];
      const updater = spawn('bash', [updaterPath], {
        cwd: home,
        timeout: 15_000,
        env: {
          ...updateEnv,
          TEST_INSTALL: install,
          TEST_PNPM: pnpm,
          TEST_PNPM_STORE: pnpmStore ?? '',
        },
      });
      updater.stdout.on('data', (chunk: Buffer) => output.push(String(chunk)));
      updater.stderr.on('data', (chunk: Buffer) => output.push(String(chunk)));
      const done = once(updater, 'close');
      const deadline = Date.now() + 5000;
      try {
        while (
          !existsSync(join(home, 'install-started')) &&
          updater.exitCode === null &&
          Date.now() < deadline
        ) {
          await setTimeout(20);
        }
        expect(existsSync(join(home, 'install-started')), output.join('')).toBe(
          true,
        );
        during();
      } finally {
        writeFileSync(join(home, 'install-continue'), '');
        await done;
      }
      const [code] = await done;
      return { code, output: output.join('') };
    },
  };
}

test('jobs can start while a release adding a dependency is being installed', async () => {
  const t = fixture();
  const result = await t.update('success', () => {
    const job = t.job();
    expect(job.status, job.stderr).toBe(0);
    expect(job.stdout.trim()).toBe('previous');
    expect(t.head()).toBe(t.previous);
    const overlapping = t.overlappingUpdate();
    expect(overlapping.status, overlapping.stderr).toBe(1);
    expect(overlapping.stderr).toContain('locked');
  });
  expect(result.code, result.output).toBe(0);
  expect(t.head()).toBe(t.target);
  const job = t.job();
  expect(job.status, job.stderr).toBe(0);
  expect(job.stdout.trim()).toBe('candidate');
  expect(git(join(t.home, 'app-previous'), 'rev-parse', 'HEAD')).toBe(
    t.previous,
  );
});

test.each(['fail', 'broken'] as const)(
  'leaves the previous release live when dependency provisioning is %s',
  async (install) => {
    const t = fixture();
    const result = await t.update(install);
    expect(result.code, result.output).not.toBe(0);
    expect(t.head()).toBe(t.previous);
    const job = t.job();
    expect(job.status, job.stderr).toBe(0);
    expect(job.stdout.trim()).toBe('previous');
  },
);

test('later releases switch symlinks and keep just the previous release', async () => {
  const t = fixture();
  const previousLink = join(t.home, 'app-previous');
  const first = await t.update('success');
  expect(first.code, first.output).toBe(0);
  const legacy = realpathSync(previousLink);
  const active = realpathSync(t.app);
  const target = t.nextRelease('next');

  const second = await t.update('success', () => {
    expect(realpathSync(t.app)).toBe(active);
    expect(realpathSync(previousLink)).toBe(legacy);
    expect(t.job().stdout.trim()).toBe('candidate');
  });
  expect(second.code, second.output).toBe(0);
  expect(t.head()).toBe(target);
  expect(t.job().stdout.trim()).toBe('next');
  expect(realpathSync(previousLink)).toBe(active);
  expect(
    spawnSync(node, [join(active, 'job.mjs')], {
      encoding: 'utf8',
    }).stdout.trim(),
  ).toBe('candidate');
  expect(existsSync(legacy)).toBe(false);
});

test('an idle updater retries cleanup after the last job exits', async () => {
  const t = fixture();
  const result = await t.update('success');
  expect(result.code, result.output).toBe(0);
  // The miniature remote only carries runtime files. Ignore the install
  // output just as the real checkout does, so this tick sees a clean tree.
  writeFileSync(join(t.app, '.git/info/exclude'), 'node_modules/\n');
  expect(git(t.app, 'status', '--porcelain')).toBe('');
  const retired = join(t.home, 'app-release.idle0001');
  mkdirSync(retired);
  const marker = join(t.home, '.app-release.idle0001.retired');
  writeFileSync(marker, '');
  const idle = t.overlappingUpdate();
  expect(idle.status, idle.stderr).toBe(0);
  expect(existsSync(retired)).toBe(false);
  expect(existsSync(marker)).toBe(false);
  expect(t.head()).toBe(t.target);
});

const watchCommands = [
  'nightly',
  'watch --push --only routed --notify',
  'pr-check-notices',
  'dependency-notices',
  'doctor --auto',
];

const tickCommands = [
  ['watch', ...watchCommands],
  ['recycle', 'recycle'],
  ['backup', 'backup'],
  ['cost', 'cost'],
  ['workspace-sweep', 'workspace-sweep'],
  ['sweep', 'sweep'],
  ['fleet', 'fleet-tick'],
  ['resets', 'staging-reset'],
  [
    'collect',
    'capacity --collect',
    'watch --watch-job --notify',
    'project collect-start',
    'collect',
    'refresh-workflows --write',
    'auto-queue --write',
    'landed --write',
    'host-offline --write',
    'factory-merge --write',
    'close-tasks --write',
    'project collect-finish 1',
  ],
];

function scheduledTick(job: string) {
  const home = realpathSync(testTempDir('factory-tick-release-'));
  const product = join(home, 'product');
  projectFixture(product);
  mkdirSync(join(product, 'node_modules'));
  writeFileSync(join(home, 'app-updated'), '');
  const trace = join(home, 'trace');
  const app = join(home, 'app');
  const previous = join(home, 'app-release.prev0001');
  const candidate = join(home, 'app-release.next0001');
  const publisher = join(source, 'app-release.py');
  const script = job === 'collect' ? 'tick.sh' : join(job, 'tick.sh');
  for (const [release, path] of [
    ['previous', previous],
    ['candidate', candidate],
  ]) {
    const scripts = join(path, 'scripts/factory');
    mkdirSync(join(scripts, dirname(script)), { recursive: true });
    cpSync(join(source, script), join(scripts, script));
    // The scripts a job's tick runs beside it (workspace-sweep's retention step).
    if (job !== 'collect')
      for (const name of readdirSync(join(source, job)))
        if (name.endsWith('.sh') && name !== 'install.sh')
          cpSync(join(source, job, name), join(scripts, job, name));
    symlinkSync(join(source, '../../node_modules'), join(path, 'node_modules'));
    for (const file of [
      'project-bootstrap.ts',
      'compile-cache.ts',
      'legacy-installation.ts',
      'installation.ts',
      'project-file.ts',
      'project-defaults.ts',
      'project-operations.ts',
      'commit-identity.ts',
      'entry-point.ts',
      'local-settings.ts',
      'model-routes.ts',
      'project-roles.ts',
      'review-policy.ts',
      'role-reminders.ts',
      'watch-routes.ts',
      'project.schema.json',
      'project.ts',
    ])
      cpSync(join(source, file), join(scripts, file));
    cpSync(
      join(source, '../ci/check-commit-identities.ts'),
      join(scripts, '../ci/check-commit-identities.ts'),
    );

    writeFileSync(
      join(scripts, 'project-env.sh'),
      readFileSync(join(source, 'project-env.sh'), 'utf8') +
        `\nprintf '%s\\n' '${release} helper' >> "$TEST_TRACE"
if [ "$TEST_PUBLISH" = helper ]; then
  python3 -I "$TEST_PUBLISHER" publish "$FACTORY_HOME" "$TEST_CANDIDATE"
fi
`,
    );
    writeFileSync(
      join(scripts, 'project-cli.ts'),
      `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.TEST_TRACE!, '${release} settings ' + process.argv[2] + '\\n');
` + readFileSync(join(source, 'project-cli.ts'), 'utf8'),
    );
    writeFileSync(
      join(scripts, 'factory.ts'),
      `import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.TEST_TRACE!, '${release} ' + args.join(' ') + '\\n');
if (args[0] === process.env.TEST_PUBLISH) {
  execFileSync('python3', ['-I', process.env.TEST_PUBLISHER!, 'publish',
    process.env.FACTORY_HOME!, process.env.TEST_CANDIDATE!]);
}
if (process.env.TEST_SECOND) {
  execFileSync('python3', ['-I', process.env.TEST_PUBLISHER!, 'publish',
    process.env.FACTORY_HOME!, process.env.TEST_SECOND]);
  execFileSync(process.execPath, [process.argv[1]!, 'retry'], {
    env: { ...process.env, TEST_SECOND: '' },
  });
}
if (process.cwd() !== process.env.FACTORY_PRODUCT_DIR) process.exit(3);
`,
    );
  }
  symlinkSync(previous, app);

  return (publishDuring = '', extra: NodeJS.ProcessEnv = {}) => {
    writeFileSync(trace, '');
    const second = join(home, 'app-release.another1');
    const twice = publishDuring === 'twice';
    if (twice) mkdirSync(second);
    const result = spawnSync('bash', [join(app, 'scripts/factory', script)], {
      cwd: '/',
      env: {
        PATH: `${dirname(node)}:${process.env.PATH}`,
        HOME: home,
        FACTORY_HOME: home,
        FACTORY_PRODUCT_DIR: product,
        TEST_CANDIDATE: candidate,
        TEST_PUBLISHER: publisher,
        TEST_PUBLISH: twice ? 'contract-runs' : publishDuring,
        TEST_TRACE: trace,
        ...extra,
        TEST_SECOND: twice ? second : '',
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    expect(realpathSync(app)).toBe(twice ? second : candidate);
    return readFileSync(trace, 'utf8').trim().split('\n');
  };
}

test('a contract tick can start a retry from its physical release after two publishes', () => {
  const run = scheduledTick('contract-runs');
  expect(run('twice')).toEqual([
    ...tickTrace('contract-runs', 'previous', ['contract-runs --write']),
    'previous retry',
  ]);
});

test.each([false, true])(
  'a scheduled job survives two updates and cleanup waits for the last reader (concurrent shell: %s)',
  (concurrent) => {
    const home = realpathSync(testTempDir('release-job-'));
    const release = join(home, 'app-release.initial1');
    const scripts = join(release, 'scripts/factory');
    mkdirSync(scripts, { recursive: true });
    for (const file of [
      'project-env.sh',
      'release-lock.ts',
      'run-group.ts',
      'entry-point.ts',
    ])
      cpSync(join(source, file), join(scripts, file));
    symlinkSync(release, join(home, 'app'));
    const publisher = join(source, 'app-release.py');
    writeFileSync(
      join(scripts, 'job.mjs'),
      `
    import { keepRelease } from './release-lock.ts';
    import { execFileSync } from 'node:child_process';
    import { mkdirSync } from 'node:fs';
    import { resolve, join } from 'node:path';
    const [publisher, home] = process.argv.slice(2);
    keepRelease(resolve(import.meta.dirname, '../..'));
    for (const id of ['second01', 'third001']) {
      const candidate = join(home, 'app-release.' + id);
      mkdirSync(candidate);
      execFileSync('python3', ['-I', publisher, 'publish', home, candidate]);
    }
    execFileSync(process.execPath, [join(import.meta.dirname, 'run-group.ts'), '5000', 'true']);
    process.kill(process.pid, 'SIGKILL');
  `,
    );
    if (concurrent) {
      const job = spawnSync(
        'bash',
        [
          '-c',
          `
    set -eu
    factory_scripts=$1
    . "$factory_scripts/project-env.sh"
    "$2" "$factory_scripts/job.mjs" "$3" "$4" 9<&- || status=$?
    [ "$status" = 137 ]
    python3 -I "$3" prune "$4"
    test -d "$4/app-release.initial1"
  `,
          'tick',
          scripts,
          node,
          publisher,
          home,
        ],
        { encoding: 'utf8' },
      );
      expect(job.status, job.stderr).toBe(0);
    } else {
      const job = spawnSync(
        node,
        [join(home, 'app/scripts/factory/job.mjs'), publisher, home],
        { encoding: 'utf8' },
      );
      expect(job.signal, job.stderr).toBe('SIGKILL');
    }
    expect(existsSync(release)).toBe(true);
    execFileSync('python3', ['-I', publisher, 'prune', home]);
    expect(existsSync(release)).toBe(false);
    expect(existsSync(join(home, 'app-previous'))).toBe(true);
  },
);

test.each(['busy', 'unlinked'])(
  'readers reject a %s helper during startup',
  (mode) => {
    const home = realpathSync(testTempDir('release-race-'));
    const scripts = join(home, 'app-release.initial1/scripts/factory');
    mkdirSync(scripts, { recursive: true });
    symlinkSync(join(home, 'app-release.initial1'), join(home, 'app'));
    cpSync(join(source, 'release-lock.ts'), join(scripts, 'release-lock.ts'));
    const helper = join(scripts, 'project-env.sh');
    // Pause at the open/lock boundary by interposing the lock command.
    standIn(
      join(home, 'python3'),
      `#!/bin/sh
set -eu
if [ "$MODE" = unlinked ]; then
  rm "$HELPER"
else
  exec "$PYTHON" -I -c 'import os, sys, fcntl
lock = open(os.environ["HELPER"])
fcntl.flock(lock, fcntl.LOCK_EX)
os.set_inheritable(lock.fileno(), True)
os.execv(sys.executable, [sys.executable, *sys.argv[1:]])' "$@"
fi
exec "$PYTHON" "$@"
`,
    );
    const env = {
      ...process.env,
      PATH: home + ':' + process.env.PATH,
      MODE: mode,
      HELPER: helper,
      PYTHON: execFileSync(
        'python3',
        ['-I', '-c', 'import sys; print(sys.executable)'],
        { encoding: 'utf8' },
      ).trim(),
    };
    cpSync(join(source, 'project-env.sh'), helper);
    const shell = spawnSync(
      'bash',
      ['-c', 'factory_scripts=$1; . "$1/project-env.sh"', 'tick', scripts],
      { env, encoding: 'utf8' },
    );
    expect(shell.status).toBe(1);
    cpSync(join(source, 'project-env.sh'), helper);
    const direct = spawnSync(
      node,
      [
        '--input-type=module',
        '-e',
        `
    import { keepRelease } from './app/scripts/factory/release-lock.ts';
    keepRelease('./app');
  `,
      ],
      { env, cwd: home, encoding: 'utf8' },
    );
    expect(direct.status).toBe(1);
    for (const result of [shell, direct])
      expect(result.stderr).toContain(
        mode === 'busy' ? 'BlockingIOError' : 'lost its app release',
      );
  },
);

function tickTrace(job: string, release: string, commands: readonly string[]) {
  return [
    `${release} helper`,
    ...(['collect', 'recycle', 'contract-runs'].includes(job)
      ? [`${release} settings bootstrap`]
      : []),
    `${release} settings shell`,
    ...commands.map((command) => `${release} ${command}`),
  ];
}

for (const [job, ...commands] of tickCommands) {
  test(`${job} keeps its release when the app changes after loading the helper`, () => {
    const run = scheduledTick(job);
    expect(run('helper')).toEqual(tickTrace(job, 'previous', commands));
  });
}

test("workspace-sweep's retention step runs on the tick's release when the app changes during the sweep", () => {
  const run = scheduledTick('workspace-sweep');
  expect(run('workspace-sweep', { FACTORY_SESSION_RETENTION: 'dry' })).toEqual([
    ...tickTrace('workspace-sweep', 'previous', ['workspace-sweep']),
    // session-retention.sh loads the helper of the same release, then the pass.
    'previous helper',
    'previous session-retention',
  ]);
});

test('watch stays on its release between Node steps and the next tick starts on the new release', () => {
  const run = scheduledTick('watch');
  expect(run('nightly')).toEqual(tickTrace('watch', 'previous', watchCommands));
  expect(run()).toEqual(tickTrace('watch', 'candidate', watchCommands));
});

test('offline release install uses the checkout store when HOME is read-only', async () => {
  const isolatedHome = realpathSync(testTempDir('readonly-home-'));
  const realHome = userInfo().homedir;
  chmodSync(isolatedHome, 0o555);
  try {
    const t = fixture({
      HOME: isolatedHome,
      XDG_DATA_HOME: join(isolatedHome, '.local/share'),
      pnpm_config_store_dir: undefined,
      npm_config_store_dir: undefined,
      ...(process.env.COREPACK_HOME
        ? { COREPACK_HOME: process.env.COREPACK_HOME }
        : existsSync(join(realHome, '.cache/node/corepack'))
          ? { COREPACK_HOME: join(realHome, '.cache/node/corepack') }
          : {}),
    });
    const result = await t.update('success');
    expect(result.code, result.output).toBe(0);
    expect(t.head()).toBe(t.target);
    const job = t.job();
    expect(job.status, job.stderr).toBe(0);
    expect(job.stdout.trim()).toBe('candidate');
  } finally {
    chmodSync(isolatedHome, 0o755);
  }
});

test.each([
  ['sweep', '12', ['sweep']],
  ['workspace-sweep', '10', ['workspace-sweep']],
] as const)(
  '%s uses taskpolicy -b when permitted and falls back when setpriority is denied',
  (job, niceLevel, commands) => {
    const bin = realpathSync(testTempDir('taskpolicy-bin-'));
    const log = join(bin, 'taskpolicy.log');
    standIn(
      join(bin, 'taskpolicy'),
      `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$TEST_TASKPOLICY_LOG"
if [ "$TEST_TASKPOLICY_MODE" = deny ]; then
  echo 'taskpolicy: setpriority(): Operation not permitted' >&2
  exit 70
fi
shift
exec "$@"
`,
    );
    const pathEnv = `${bin}:${dirname(node)}:${process.env.PATH}`;

    writeFileSync(log, '');
    const allowed = scheduledTick(job);
    expect(
      allowed('helper', {
        PATH: pathEnv,
        TEST_TASKPOLICY_LOG: log,
        TEST_TASKPOLICY_MODE: 'allow',
      }),
    ).toEqual(tickTrace(job, 'previous', commands));
    const allowedCalls = readFileSync(log, 'utf8').trim().split('\n');
    expect(allowedCalls).toHaveLength(2);
    expect(allowedCalls[0]).toBe('-b true');
    expect(allowedCalls[1]).toMatch(
      new RegExp(`^-b nice -n ${niceLevel} .*factory\\.ts ${job}$`),
    );

    writeFileSync(log, '');
    const denied = scheduledTick(job);
    expect(
      denied('helper', {
        PATH: pathEnv,
        TEST_TASKPOLICY_LOG: log,
        TEST_TASKPOLICY_MODE: 'deny',
      }),
    ).toEqual(tickTrace(job, 'previous', commands));
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['-b true']);
  },
);
