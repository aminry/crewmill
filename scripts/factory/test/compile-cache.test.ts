import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { compileCacheDirectory } from '../compile-cache.ts';

const APP = resolve(import.meta.dirname, '../../..');

/** The environment without Node's compile cache settings, then `extra`. Node reads an empty NODE_DISABLE_COMPILE_CACHE as set. */
function nodeEnv(extra: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, ...extra };
  for (const name of ['NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE'])
    if (!(name in extra)) delete env[name];
  return env;
}

/** The compile cache folder of a process once it has loaded project-bootstrap.ts. */
function cacheOf(env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(join(APP, 'scripts/factory/project-bootstrap.ts'))});
const { getCompileCacheDir } = await import('node:module');
console.log(getCompileCacheDir() ?? '');`,
    ],
    { env: nodeEnv(env), encoding: 'utf8', timeout: 10_000 },
  );
  expect([result.status, result.stderr]).toEqual([0, '']);
  return result.stdout.trim();
}

test("a factory process compiles its modules into its checkout's cache", () => {
  const cache = cacheOf();
  // Node adds a folder for its version, platform and user.
  expect(cache.startsWith(compileCacheDirectory(APP) + '/v')).toBe(true);
});

test('the environment can name the folder or turn the cache off', () => {
  const named = testTempDir('compile-cache-');
  expect(cacheOf({ NODE_COMPILE_CACHE: named }).startsWith(named + '/')).toBe(
    true,
  );
  expect(cacheOf({ NODE_DISABLE_COMPILE_CACHE: '1' })).toBe('');
});

test('a cache folder that cannot be made leaves the process running without one', () => {
  const blocked = testTempDir('compile-cache-blocked-');
  const result = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `import { writeFileSync } from 'node:fs';
const { enableFactoryCompileCache } = await import(${JSON.stringify(join(APP, 'scripts/factory/compile-cache.ts'))});
// node_modules is a file: no folder can be made inside it.
writeFileSync(${JSON.stringify(join(blocked, 'node_modules'))}, '');
const enabled = enableFactoryCompileCache(${JSON.stringify(blocked)});
const { constants } = await import('node:module');
console.log(enabled?.status === constants.compileCacheStatus.FAILED);`,
    ],
    {
      env: nodeEnv(),
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  expect([result.status, result.stdout.trim()]).toEqual([0, 'true']);
});
