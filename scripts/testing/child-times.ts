// Patch before the test imports Node's named exports and restore them before another file can reuse this worker.
import childProcess, { ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { TestRunner } from 'vitest';

type ChildTime = {
  api: string;
  ms?: number;
  importMs?: number;
};

declare module 'vitest' {
  interface TaskMeta {
    contractChildren?: ChildTime[];
  }
}

// Never log command lines, environment, or raw child output.
function finish(time: ChildTime, start: number, stderr?: unknown) {
  time.ms = Math.round(performance.now() - start);
  if (typeof stderr !== 'string' && !Buffer.isBuffer(stderr)) return;
  const match = /^contract import ms: (\d{1,9}(?:\.\d+)?)\r?$/m.exec(
    String(stderr),
  );
  if (match) time.importMs = Math.round(Number(match[1]));
}

// A skipped or uncollectable file can miss afterAll. The builtin survives
// worker module resets, so recover its originals before wrapping it again.
const timing = Symbol.for('crewmill.childTimes.restore');
const fixture = Symbol.for('crewmill.watchFixture.restore');
const worker = childProcess as typeof childProcess & {
  [timing]?: () => void;
  [fixture]?: () => void;
};

export function installChildTimes() {
  return wrapChildren(timing);
}

export function installWatchFixture() {
  // A timed file may have missed both cleanup hooks.
  worker[timing]?.();
  return wrapChildren(fixture);
}

function wrapChildren(key: typeof timing | typeof fixture) {
  worker[key]?.();
  const restore: (() => void)[] = [];
  const apis = [
    'spawnSync',
    'execSync',
    'execFileSync',
    'spawn',
    'exec',
    'execFile',
    'fork',
  ] as const;
  // Node's exec delegates to the exported execFile. Count the outer launch once.
  let launching = false;
  for (const api of apis) {
    const original = childProcess[api];
    const wrapped = new Proxy(original, {
      apply(target, receiver, args) {
        if (key === fixture) {
          // A contract helper can replace the entire environment. Keep the
          // fixture local to factory children and respect an explicit opt-out.
          const index = Array.isArray(args[1]) ? 2 : 1;
          const options = args[index];
          const env = options?.env;
          if (env?.FACTORY_PRODUCT_DIR && !('CREWMILL_TEST_WATCH' in env)) {
            args[index] = {
              ...options,
              env: { ...env, CREWMILL_TEST_WATCH: '1' },
            };
          }
          return Reflect.apply(target, receiver, args);
        }
        const test = TestRunner.getCurrentTest();
        if (launching || !test || test.concurrent)
          return Reflect.apply(target, receiver, args);
        const time: ChildTime = { api };
        (test.meta.contractChildren ??= []).push(time);
        const start = performance.now();
        try {
          launching = true;
          const result = Reflect.apply(target, receiver, args);
          if (result instanceof ChildProcess) {
            const done = () => {
              if (time.ms === undefined) finish(time, start);
            };
            result.once('exit', done);
            // Failed spawns can close without an exit event.
            result.once('close', done);
          } else {
            finish(time, start, result?.stderr);
          }
          return result;
        } catch (error) {
          finish(
            time,
            start,
            error instanceof Error && 'stderr' in error
              ? error.stderr
              : undefined,
          );
          throw error;
        } finally {
          launching = false;
        }
      },
    });
    Object.assign(childProcess, { [api]: wrapped });
    restore.push(() => Object.assign(childProcess, { [api]: original }));
  }
  syncBuiltinESMExports();
  const resetWorker = () => {
    if (worker[key] !== resetWorker) return;
    delete worker[key];
    for (const reset of restore) reset();
    syncBuiltinESMExports();
  };
  worker[key] = resetWorker;
  return resetWorker;
}
