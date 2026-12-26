// Each start of the CLI loads only the modules of the command it runs (issue
// 255). Jobs, hooks and contract tests start it many times, and every module
// another command needs made each of those starts slower, most of all on a
// busy host. A `--import` hook in the child records every module it loads.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';

const factory = fileURLToPath(new URL('../', import.meta.url));

const RECORDER = `import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const loaded = [];
registerHooks({
  load(url, context, next) {
    loaded.push(url);
    return next(url, context);
  },
});
process.on('exit', () => writeFileSync(process.env.LOADED_MODULES, loaded.join('\\n')));
`;

/** The collect job's modules. */
const COLLECTORS: readonly RegExp[] = [
  /^collect(?:-parallel|-worker|-lanes)?\.ts$/,
  /^collectors\//,
  // Two collectors that live beside the modules they read.
  /^queue-runs\.ts$/,
  /^desk-issues\.ts$/,
];

/** The other jobs' and commands' modules, which no start of another command needs. */
const OTHER_JOBS: readonly RegExp[] = [
  // The recycle job.
  /^recycle\.ts$/,
  // The review job and the verdicts it posts.
  /^review-runner\.ts$/,
  /^review-prompt\.ts$/,
  /^verdict\.ts$/,
  // The dashboard.
  /^dashboard\//,
  // The status report.
  /^status-report\.ts$/,
];

// One recorder for every start, so its own module is cached like the CLI's.
const recorder = join(testTempDir('cli-start-recorder-'), 'record-loads.mjs');
writeFileSync(recorder, RECORDER);

function start(args: string[], env: NodeJS.ProcessEnv = {}) {
  const dir = testTempDir('cli-start-');
  const record = join(dir, 'loaded.txt');
  const result = spawnSync(
    process.execPath,
    ['--import', recorder, join(factory, 'factory.ts'), ...args],
    {
      env: {
        ...process.env,
        HOME: process.env.HOME,
        // An empty factory home: nothing collected, nothing queued.
        FACTORY_HOME: join(dir, 'home'),
        LOADED_MODULES: record,
        ...env,
      },
      encoding: 'utf8',
    },
  );
  const loaded = readFileSync(record, 'utf8')
    .split('\n')
    .filter((url) => url.startsWith('file:'))
    .map((url) => relative(factory, fileURLToPath(url)).split(sep).join('/'))
    .filter((path) => !path.startsWith('../'));
  return { ...result, loaded };
}

const matching = (loaded: string[], patterns: readonly RegExp[]) =>
  loaded.filter((path) => patterns.some((pattern) => pattern.test(path)));

test('a verb that names no command loads no command module', () => {
  const { status, stderr, loaded } = start(['--no-such-flag']);
  expect(stderr).toMatch(/^usage: crewmill /);
  expect(status).toBe(2);
  expect(loaded).toEqual(
    expect.arrayContaining(['factory.ts', 'factory-main.ts']),
  );
  expect(
    matching(loaded, [/^commands\//, ...COLLECTORS, ...OTHER_JOBS]),
  ).toEqual([]);
});

test('--version loads only the version command', () => {
  const { status, loaded } = start(['--version']);
  expect(status).toBe(0);
  expect(loaded).toEqual(expect.arrayContaining(['commands/version.ts']));
  expect(
    matching(loaded, [
      /^commands\/(?!version\.ts$)/,
      ...COLLECTORS,
      ...OTHER_JOBS,
    ]),
  ).toEqual([]);
});

test('watch --only loads the watch and none of the other jobs or commands', () => {
  const { status, stderr, loaded } = start([
    'watch',
    '--only',
    'train-stalled',
  ]);
  expect(stderr).toBe('');
  expect(status).toBe(0);
  expect(loaded).toEqual(
    expect.arrayContaining(['commands/watch.ts', 'watch-notify.ts']),
  );
  expect(
    matching(loaded, [
      /^commands\/(?!watch\.ts$)/,
      ...COLLECTORS,
      ...OTHER_JOBS,
    ]),
  ).toEqual([]);
});

test('collect --only loads only the collectors it runs', () => {
  const { status, stderr, stdout, loaded } = start([
    'collect',
    '--only',
    'slots',
  ]);
  expect(stderr).toBe('');
  expect(stdout).toMatch(/ slots: ok, /);
  expect(status).toBe(0);
  // The pass, the slots collector and the roster reader it shares.
  expect(matching(loaded, COLLECTORS).sort()).toEqual([
    'collect.ts',
    'collectors/local.ts',
    'collectors/roster.ts',
  ]);
  expect(
    matching(loaded, [/^commands\/(?!collect\.ts$)/, ...OTHER_JOBS]),
  ).toEqual([]);
});

test('collect refuses an unknown collector before it loads any', () => {
  const { status, stderr, loaded } = start(['collect', '--only', 'slots,nope']);
  expect(stderr).toMatch(/^factory: collectors are github, review-tier, /);
  expect(status).toBe(2);
  expect(matching(loaded, COLLECTORS)).toEqual([]);
});

function cacheFiles(dir: string) {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .map((name) => join(dir, name))
      .filter((path) => statSync(path).isFile())
      .map((path) => [path, statSync(path).mtimeMs]),
  );
}

test('a command reads its modules from NODE_COMPILE_CACHE once it is warm', () => {
  const cache = join(testTempDir('cli-compile-cache-'), 'cache');
  const first = start(['watch', '--only', 'train-stalled'], {
    NODE_COMPILE_CACHE: cache,
  });
  expect(first.stderr).toBe('');
  expect(first.status).toBe(0);
  const written = cacheFiles(cache);
  expect(Object.keys(written).length).toBeGreaterThan(0);
  // Every module of the second start is found in the cache, so none is
  // compiled or written again.
  const second = start(['watch', '--only', 'train-stalled'], {
    NODE_COMPILE_CACHE: cache,
  });
  expect(second.stderr).toBe('');
  expect(second.status).toBe(0);
  expect(cacheFiles(cache)).toEqual(written);
});
