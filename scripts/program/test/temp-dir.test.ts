// When the temp folders a test file makes are removed (scripts/testing/temp-dir.ts).
// The first tests run under the real setup file and read, in a later test,
// what an earlier one left, so they depend on the file's order.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
} from 'vitest';
import {
  createTempDirs,
  fileTempDir,
  testTempDir,
  type TempDirHooks,
} from '../../testing/temp-dir.ts';

/** A tree like a clone's: folders of files. */
function fill(dir: string, folders = 3, files = 5) {
  for (let i = 0; i < folders; i++) {
    mkdirSync(join(dir, `d${i}`));
    for (let j = 0; j < files; j++)
      writeFileSync(join(dir, `d${i}`, `f${j}`), 'x');
  }
}

const fromModule = testTempDir('temp-dir-module-');
let fromBeforeAll = '';
beforeAll(() => {
  fromBeforeAll = testTempDir('temp-dir-before-all-');
});

describe('under the setup file', () => {
  const left: Record<string, string> = {};
  const readable: Record<string, boolean> = {};
  let fromBeforeEach = '';

  beforeEach(() => {
    fromBeforeEach = testTempDir('temp-dir-before-each-');
  });
  afterEach(() => {
    readable.afterEach = existsSync(fromBeforeEach);
  });

  test('a test makes folders of its own and one for the file', () => {
    left.own = testTempDir('temp-dir-own-');
    fill(left.own);
    left.beforeEach = fromBeforeEach;
    left.file = fileTempDir('temp-dir-file-');
    onTestFinished(() => {
      readable.onTestFinished = existsSync(join(left.own, 'd0', 'f0'));
    });
  });

  test('the next test finds its folders gone and the file’s kept', () => {
    expect(existsSync(left.own)).toBe(false);
    expect(existsSync(left.beforeEach)).toBe(false);
    expect(existsSync(left.file)).toBe(true);
    expect(existsSync(fromModule)).toBe(true);
    expect(existsSync(fromBeforeAll)).toBe(true);
    // The test's own hooks ran before the removal.
    expect(readable).toEqual({ onTestFinished: true, afterEach: true });
  });

  test.fails('a failing test makes a folder', () => {
    left.failed = testTempDir('temp-dir-failed-');
    throw new Error('fails on purpose');
  });

  test('a failing test’s folder goes when it ends too', () => {
    expect(existsSync(left.failed)).toBe(false);
  });

  // Concurrent tests overlap, so neither can tell its folders from the other's.
  test.concurrent('a concurrent test makes a folder', async () => {
    left.concurrentA = testTempDir('temp-dir-concurrent-');
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  test.concurrent('another concurrent test makes a folder', async () => {
    left.concurrentB = testTempDir('temp-dir-concurrent-');
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  test('concurrent tests’ folders stay until the file ends', () => {
    expect(existsSync(left.concurrentA)).toBe(true);
    expect(existsSync(left.concurrentB)).toBe(true);
  });
});

/** Vitest's hooks for a file of tests that run one after another. */
function fakeFile() {
  const each: Parameters<TempDirHooks['beforeEach']>[0][] = [];
  const atEnd: (() => void)[] = [];
  let current: object | undefined;
  const dirs = createTempDirs();
  dirs.removeTempDirs({
    afterAll: (hook) => atEnd.push(hook),
    beforeEach: (hook) => each.push(hook),
    currentTest: () => current,
  });
  return {
    ...dirs,
    /** Runs `body` as a test, then the removal its end runs. */
    test(body: () => void, { finishes = true } = {}) {
      const task = {};
      const finished: (() => void)[] = [];
      current = task;
      for (const hook of each)
        hook({ task, onTestFinished: (hook) => finished.push(hook) });
      body();
      if (finishes) for (const hook of finished.reverse()) hook();
      current = undefined;
    },
    end() {
      for (const hook of atEnd) hook();
    },
  };
}

describe('a file of many tests', () => {
  test('removes each test’s folders when it ends, so the file’s end removes only the file’s', () => {
    const parent = testTempDir('temp-dir-many-');
    const file = fakeFile();
    const shared = file.fileTempDir('shared-', parent);
    const made: string[] = [];
    for (let i = 0; i < 40; i++)
      file.test(() => {
        const dir = file.testTempDir(`test-${i}-`, parent);
        fill(dir);
        made.push(dir);
        // Earlier tests' folders are gone before this one starts.
        expect(made.filter(existsSync)).toEqual([dir]);
        expect(existsSync(shared)).toBe(true);
      });
    expect(made.filter(existsSync)).toEqual([]);
    expect(existsSync(shared)).toBe(true);
    file.end();
    expect(existsSync(shared)).toBe(false);
  });

  test('keeps a folder made outside a test, or one a test’s end missed, for the file’s end', () => {
    const parent = testTempDir('temp-dir-kept-');
    const file = fakeFile();
    const outside = file.testTempDir('outside-', parent);
    let skipped = '';
    file.test(() => (skipped = file.testTempDir('skipped-', parent)), {
      finishes: false,
    });
    let after = '';
    file.test(() => (after = file.testTempDir('after-', parent)));
    expect([outside, skipped, after].map(existsSync)).toEqual([
      true,
      true,
      false,
    ]);
    file.end();
    expect([outside, skipped].map(existsSync)).toEqual([false, false]);
  });

  test('refuses a folder before the setup file registered the removal', () => {
    expect(() => createTempDirs().testTempDir('unregistered-')).toThrow(
      'temp-dir-setup.ts',
    );
    expect(() => createTempDirs().fileTempDir('unregistered-')).toThrow(
      'temp-dir-setup.ts',
    );
  });
});
