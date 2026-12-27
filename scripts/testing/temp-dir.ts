// Temp folders for tests. `testTempDir` and `fileTempDir` are the only way a
// test makes one (scripts/program/test/temp-dir-check.test.ts), and
// temp-dir-setup.ts removes them whether the tests passed or not.
//
// A folder a test makes goes when that test ends, so no hook removes more than
// one test's folders: a file of many tests that each cloned a repository once
// left one tree whose removal at the file's end passed the 10 s hook limit on a
// busy host. A folder made outside a test (at module scope or in `beforeAll`),
// in a concurrent test, or with `fileTempDir` goes when the file ends.
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The test the runner is running, as Vitest's `TestRunner.getCurrentTest()` gives it. */
type RunningTest = { concurrent?: boolean };

/** The hooks temp-dir-setup.ts passes in, from Vitest. */
export type TempDirHooks = {
  afterAll: (hook: () => void) => void;
  beforeEach: (
    hook: (context: {
      task: RunningTest;
      onTestFinished: (hook: () => void) => void;
    }) => void,
  ) => void;
  currentTest: () => RunningTest | undefined;
};

/** The folders of one test file, and the hooks that remove them. */
export function createTempDirs() {
  let currentTest: TempDirHooks['currentTest'] | undefined;
  const ofFile: string[] = [];
  const ofTest = new Map<RunningTest, string[]>();

  function make(prefix: string, parent: string): string {
    if (!currentTest)
      throw new Error(
        'Test temp folders need scripts/testing/temp-dir-setup.ts in setupFiles',
      );
    return mkdtempSync(join(parent, prefix));
  }

  function removeTestDirs(test: RunningTest) {
    const dirs = ofTest.get(test);
    ofTest.delete(test);
    if (dirs) removeAll(dirs);
  }

  return {
    /**
     * A new folder under the temp folder (or `parent`), removed when the test
     * that made it ends, or with the file when no single test made it.
     */
    testTempDir(prefix: string, parent = tmpdir()): string {
      const dir = make(prefix, parent);
      const test = currentTest!();
      // Concurrent tests overlap, so the current test need not be the caller.
      if (!test || test.concurrent) ofFile.push(dir);
      else {
        const dirs = ofTest.get(test);
        if (dirs) dirs.push(dir);
        else ofTest.set(test, [dir]);
      }
      return dir;
    },

    /**
     * A new folder that outlives the test that made it, removed when the file
     * ends: for a fixture one test builds and later tests of the file reuse.
     */
    fileTempDir(prefix: string, parent = tmpdir()): string {
      const dir = make(prefix, parent);
      ofFile.push(dir);
      return dir;
    },

    /**
     * For the setup file: registers the removals with the test file's hooks.
     * Registered first, the test's removal runs after the test's own
     * `onTestFinished` and `afterEach` hooks (Vitest runs them as a stack), so
     * those can still read the test's folders.
     */
    removeTempDirs(hooks: TempDirHooks): void {
      currentTest = hooks.currentTest;
      hooks.beforeEach(({ task, onTestFinished }) =>
        onTestFinished(() => removeTestDirs(task)),
      );
      // A defence: what a test's own removal did not take, such as folders made
      // after its end hook ran, goes with the file's.
      hooks.afterAll(() => {
        const dirs = [...ofFile.splice(0), ...[...ofTest.values()].flat()];
        ofTest.clear();
        removeAll(dirs);
      });
    },
  };
}

type Phase = { wallMs: number; cpuMs: number };

function measure(phase: Phase, work: () => void) {
  const start = performance.now();
  const cpu = process.cpuUsage();
  try {
    work();
  } finally {
    const { user, system } = process.cpuUsage(cpu);
    phase.wallMs += performance.now() - start;
    phase.cpuMs += (user + system) / 1000;
  }
}

function cleanupTimes() {
  return {
    walk: { entries: 0, wallMs: 0, cpuMs: 0 },
    removal: { inputEntries: 0, wallMs: 0, cpuMs: 0 },
  };
}

function removeAll(dirs: string[]) {
  if (!dirs.length) return;
  const times = cleanupTimes();
  const { walk, removal } = times;
  const failures: unknown[] = [];
  for (const dir of dirs)
    try {
      removeTree(dir, times);
    } catch (error) {
      failures.push(error);
    }
  if (walk.wallMs + removal.wallMs >= 2000) {
    for (const part of [walk, removal]) {
      part.wallMs = Math.round(part.wallMs);
      part.cpuMs = Math.round(part.cpuMs);
    }
    process.stderr.write(
      `Slow temp cleanup: ${JSON.stringify({ roots: dirs.length, walk, removal })}\n`,
    );
  }
  if (failures.length)
    throw new AggregateError(failures, 'Temp folders could not be removed');
}

// One instance per test file: Vitest isolates each file's modules.
export const { testTempDir, fileTempDir, removeTempDirs } = createTempDirs();

/** A folder a test made unreadable or read-only can't be emptied as it is. */
function restoreOwnerAccess(path: string, walk: { entries: number }) {
  // lstat: a link is removed as a link, and its target is left alone.
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  walk.entries++;
  if (!stat.isDirectory()) return;
  try {
    if ((stat.mode & 0o700) !== 0o700)
      chmodSync(path, (stat.mode & 0o7777) | 0o700);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) restoreOwnerAccess(join(path, entry.name), walk);
      else walk.entries++;
    }
  } catch {
    // Not ours to change: the removal below reports what it could not remove.
  }
}

export function removeTree(
  path: string,
  { walk, removal } = cleanupTimes(),
): void {
  measure(walk, () => restoreOwnerAccess(path, walk));
  // Native rmSync does not report an unlink count. Report the entries handed
  // to it, since a child can still change the tree as it exits.
  removal.inputEntries = walk.entries;
  measure(removal, () => remove(path));
}

function remove(path: string) {
  // Retries cover a child process that is still writing as it exits.
  rmSync(path, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}
