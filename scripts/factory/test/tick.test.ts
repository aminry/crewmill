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
import { projectFixture } from './project-fixture.ts';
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
    'compile-cache.ts',
    'legacy-installation.ts',
    'installation.ts',
    'project-cli.ts',
    'install-commands.sh',
    'retired-names.sh',
    'tick-phase-v1.sh',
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
load_factory_project() { echo 'config ${release}'; [ -z "\${FACTORY_TEST_CONFIG_FAILS:-}" ]; }
ensure_factory_dependencies() {
  echo 'prepare ${release} while live at' "$(git -C "$FACTORY_HOME/app" rev-parse HEAD)"
}
`,
    );
    writeFileSync(
      join(scripts, 'factory.ts'),
      `if (process.env.FACTORY_TICK_REEXEC !== undefined) console.log('restart guard leaked');
if (process.argv[2] === 'collect' && process.env.FACTORY_TEST_OVERHANG) {
  process.env.FACTORY_PRODUCT_DIR=process.env.FACTORY_TEST_CHECKOUT;
  const {collectRepository,requireVerifiedRepository}=await import(process.env.FACTORY_TEST_OVERHANG);
  const paths={root:process.env.FACTORY_HOME,log:process.env.FACTORY_HOME+'/events.jsonl',lock:process.env.FACTORY_HOME+'/events.lock',state:process.env.FACTORY_HOME+'/state.json'};
  const run=(_,args)=>({code:0,stdout:JSON.stringify(args[1].includes('?')?[{number:2,state:'open',created_at:'2024-01-01T00:00:00Z'}]:{id:16}),stderr:''});
  collectRepository(paths,run,line=>{console.log(line);return true;},'example/work');
  requireVerifiedRepository(paths,'example/work');
}
if (process.argv[2] === 'collect' && process.env.FACTORY_COLLECT_ADMITTED) console.log('admission flag leaked');
if (process.argv[2] === 'capacity' && process.env.FACTORY_TICK_ACCOUNTING) console.log('accounting flag leaked');
if (process.argv[2] === 'collect' && process.env.FACTORY_TEST_LOG_PARALLEL) {
  console.log('${release}', 'collect', 'parallel=' + (process.env.FACTORY_TICK_PARALLEL ?? ''));
} else {
  console.log('${release}', ...process.argv.slice(2));
}
if (process.argv[2] === 'collect') {
  const parallelCode = Number(process.env.FACTORY_TEST_COLLECT_PARALLEL_EXIT || 0);
  const serialCode = Number(process.env.FACTORY_TEST_COLLECT_SERIAL_EXIT || 0);
  if (process.env.FACTORY_TICK_PARALLEL === '1' && parallelCode) process.exit(parallelCode);
  if (process.env.FACTORY_TICK_PARALLEL === '0' && serialCode) process.exit(serialCode);
}
if (process.argv[2] === 'project' && process.argv[3] === 'collect-start') process.exitCode = Number(process.env.FACTORY_TEST_PACE_STATUS || 0);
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
  const run = (
    phase?: 'prepare' | 'work' | 'finish',
    paceStatus = 0,
    env: NodeJS.ProcessEnv = {},
  ) =>
    spawnSync(
      'bash',
      [
        join(app, 'scripts/factory/tick.sh'),
        ...(phase ? ['--phase', phase] : []),
      ],
      {
        cwd: home,
        env: {
          ...gitEnv,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          FACTORY_HOME: home,
          ...(phase ? { FACTORY_PROJECT_ID: 'shop' } : {}),
          FACTORY_TEST_PACE_STATUS: String(paceStatus),
          ...(failOffline ? { FACTORY_TEST_FAIL_OFFLINE: '1' } : {}),
          ...env,
        },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
  return { home, app, product, previous, candidate, run };
}

// Timing records share the success stream but are distinct from commands.
function commandLines(stdout: string) {
  return stdout
    .trim()
    .split('\n')
    .filter(
      (line) =>
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z tick profile [a-z -]+: \d+ s(?:, exit \d+)?$/.test(
          line,
        ),
    );
}

test('a deleted high number leaves the whole tick running through landing and merge passes', () => {
  const { home, run } = setup(true, false);
  const log = join(home, 'events.jsonl');
  const original =
    JSON.stringify({
      v: 1,
      by: 'collector:backlog',
      ts: '2026-01-01T00:00:00Z',
      op: 'set',
      subject: 'issue:55',
      state: 'open',
      fields: { labels: ['hold'] },
    }) + '\n';
  writeFileSync(log, original);
  const result = run(undefined, 0, {
    FACTORY_TEST_OVERHANG: new URL('../repository-boundary.ts', import.meta.url)
      .href,
    FACTORY_TEST_CHECKOUT: projectFixture(join(home, 'tick-project')),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('unmoved');
  expect(result.stdout).toContain('candidate collect');
  expect(result.stdout).toContain('candidate auto-queue --write');
  expect(result.stdout).toContain('candidate landed --write');
  expect(result.stdout).toContain('candidate factory-merge --write');
  expect(readFileSync(log, 'utf8')).toBe(original);
});

test.each([false, true])(
  'the tick resumes once on the published SHA (starts with app symlink: %s)',
  (symlinkApp) => {
    const { app, previous, candidate, run } = setup(true, symlinkApp);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(git(app, 'rev-parse', 'HEAD')).toBe(candidate);
    const lines = commandLines(result.stdout);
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

test('a project file the app cannot load stops the tick and leaves the app update due on the next one', () => {
  // CI of the next release has not passed, so the app stays where it is.
  const { home, run } = setup(false, true);
  const env = { FACTORY_TEST_CONFIG_FAILS: '1' };
  const first = run(undefined, 0, env);
  expect(first.status).toBe(1);
  const lines = commandLines(first.stdout);
  // The update runs before the project file is read, and nothing runs after it.
  expect(lines.indexOf('update')).toBeLessThan(
    lines.indexOf('config previous'),
  );
  expect(lines.filter((line) => line.endsWith(' collect'))).toEqual([]);
  expect(first.stdout).toMatch(
    /this project's file does not load with the app at [0-9a-f]+; nothing else of this project runs, and the next tick tries the app update again/,
  );
  expect(existsSync(join(home, 'app-updated'))).toBe(false);
  // Well inside the ten-minute interval, the next tick updates again.
  const second = run(undefined, 0, env);
  expect(commandLines(second.stdout)).toContain('update');
  // Once the file loads, the stamp holds the update back again.
  expect(run().status).toBe(0);
  expect(existsSync(join(home, 'app-updated'))).toBe(true);
  expect(commandLines(run().stdout)).not.toContain('update');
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
  const lines = commandLines(result.stdout);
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
  const lines = commandLines(result.stdout);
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
  const lines = commandLines(result.stdout);
  expect(lines.filter((line) => line.includes('host-offline'))).toEqual([
    'candidate host-offline --write',
    expect.stringContaining('the host-offline pass failed'),
  ]);
  expect(lines.slice(-2)).toEqual([
    'candidate close-tasks --write',
    'candidate project collect-finish 1',
  ]);
  expect(result.stdout).toMatch(/tick profile host-offline: \d+ s, exit 1/);
  expect(result.stdout).toMatch(/tick profile close-tasks: \d+ s, exit 0/);
  expect(result.stdout).toMatch(/tick profile total: \d+ s/);
});

test('preparation resumes on a newly published app and stops after the shared usage poll', () => {
  const { app, candidate, run } = setup(true, true);
  const result = run('prepare');
  expect(result.status, result.stderr).toBe(0);
  expect(git(app, 'rev-parse', 'HEAD')).toBe(candidate);
  expect(result.stdout).toContain('candidate capacity --collect');
  expect(result.stdout).toContain('candidate watch --watch-job --notify');
  expect(result.stdout).not.toContain('candidate collect');
  expect(result.stdout).not.toContain('candidate factory-merge --write');
});

test('the project work phase runs the product passes without updating or merging the factory', () => {
  const { run } = setup(true, true);
  const result = run('work');
  expect(result.status, result.stderr).toBe(0);
  expect(commandLines(result.stdout)).toEqual([
    'tick previous',
    'previous collect',
    'previous refresh-workflows --write',
    'previous auto-queue --write',
    'previous landed --write',
    'previous host-offline --write',
  ]);
});

test('a paced complete tick still prepares and probes watch health but omits heavy and merge passes', () => {
  const { run } = setup(true, true);
  const result = run(undefined, 3);
  expect(result.status, result.stderr).toBe(0);
  expect(commandLines(result.stdout).slice(-3)).toEqual([
    'candidate capacity --collect',
    'candidate watch --watch-job --notify',
    'candidate project collect-start',
  ]);
});

test('a failed collection reservation stops a complete tick even with an unscoped admission flag', () => {
  const { run } = setup(true, true);
  const result = run(undefined, 1, {
    FACTORY_COLLECT_ADMITTED: '1',
    FACTORY_TICK_ACCOUNTING: '1',
  });
  expect(result.status, result.stderr).toBe(1);
  expect(commandLines(result.stdout).slice(-3)).toEqual([
    'candidate capacity --collect',
    'candidate watch --watch-job --notify',
    'candidate project collect-start',
  ]);
  expect(result.stdout).not.toContain('candidate collect');
  expect(result.stdout).not.toContain('accounting flag leaked');
});

test('a scoped, already admitted complete tick skips the reservation and clears the flag before collecting', () => {
  const { run } = setup(true, true);
  const result = run(undefined, 1, {
    FACTORY_PROJECT_ID: 'shop',
    FACTORY_COLLECT_ADMITTED: '1',
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('project collect-start');
  expect(result.stdout).not.toContain('admission flag leaked');
  expect(result.stdout).toContain('candidate collect');
  expect(result.stdout).toContain('candidate close-tasks --write');
  expect(result.stdout).not.toContain('project collect-finish');
});

test('the finish phase runs only factory merge and task closing', () => {
  const { run } = setup(true, true);
  const result = run('finish');
  expect(result.status, result.stderr).toBe(0);
  expect(commandLines(result.stdout)).toEqual([
    'tick previous',
    'previous factory-merge --write',
    'previous close-tasks --write',
  ]);
});

test.each([
  [132, 'SIGILL'],
  [139, 'SIGSEGV'],
])(
  'a %i (%s) crash in parallel collect retries once serially and finishes the tick',
  (code, signal) => {
    const { run } = setup(true, true);
    const result = run(undefined, 0, {
      FACTORY_TEST_LOG_PARALLEL: '1',
      FACTORY_TEST_COLLECT_PARALLEL_EXIT: String(code),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `parallel collect terminated by ${signal} (exit ${code}); retrying serially`,
    );
    expect(result.stdout).toMatch(
      new RegExp(`tick profile collect: \\d+ s, exit ${code}`),
    );
    expect(result.stdout).toMatch(/tick profile collect-serial: \d+ s, exit 0/);
    const lines = commandLines(result.stdout);
    expect(lines).toContain('candidate collect parallel=1');
    expect(lines).toContain('candidate collect parallel=0');
    expect(lines).toContain('candidate refresh-workflows --write');
    expect(lines).toContain('candidate close-tasks --write');
    expect(lines).toContain('candidate project collect-finish 1');
  },
);

test('a SIGILL crash in the work phase retries once serially and completes the work passes', () => {
  const { run } = setup(true, true);
  const result = run('work', 0, {
    FACTORY_TEST_LOG_PARALLEL: '1',
    FACTORY_TEST_COLLECT_PARALLEL_EXIT: '132',
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(
    'parallel collect terminated by SIGILL (exit 132); retrying serially',
  );
  const lines = commandLines(result.stdout);
  expect(lines).toEqual([
    'tick previous',
    'previous collect parallel=1',
    expect.stringContaining(
      'parallel collect terminated by SIGILL (exit 132); retrying serially',
    ),
    'previous collect parallel=0',
    'previous refresh-workflows --write',
    'previous auto-queue --write',
    'previous landed --write',
    'previous host-offline --write',
  ]);
});

test('a failing serial retry after SIGILL exits non-zero without running post-collect passes', () => {
  const { run } = setup(true, true);
  const result = run(undefined, 0, {
    FACTORY_TEST_LOG_PARALLEL: '1',
    FACTORY_TEST_COLLECT_PARALLEL_EXIT: '132',
    FACTORY_TEST_COLLECT_SERIAL_EXIT: '132',
  });
  expect(result.status, result.stderr).toBe(132);
  const lines = commandLines(result.stdout);
  expect(lines.filter((line) => line.startsWith('candidate collect '))).toEqual(
    ['candidate collect parallel=1', 'candidate collect parallel=0'],
  );
  expect(result.stdout).not.toContain('refresh-workflows');
  expect(result.stdout).not.toContain('close-tasks');
  expect(lines).toContain('candidate project collect-finish 0');
});

test('an ordinary non-zero collect failure does not retry serially', () => {
  const { run } = setup(true, true);
  const result = run(undefined, 0, {
    FACTORY_TEST_LOG_PARALLEL: '1',
    FACTORY_TEST_COLLECT_PARALLEL_EXIT: '1',
  });
  expect(result.status, result.stderr).toBe(1);
  const lines = commandLines(result.stdout);
  expect(lines.filter((line) => line.startsWith('candidate collect '))).toEqual(
    ['candidate collect parallel=1'],
  );
  expect(result.stdout).not.toContain('retrying serially');
  expect(result.stdout).not.toContain('tick profile collect-serial:');
  expect(result.stdout).not.toContain('refresh-workflows');
  expect(lines).toContain('candidate project collect-finish 0');
});
