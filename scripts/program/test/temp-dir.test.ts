// When the temp folders a test file makes are removed (scripts/testing/temp-dir.ts).
// The first tests run under the real setup file and read, in a later test,
// what an earlier one left, so they depend on the file's order.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import {
  createTempDirs,
  fileTempDir,
  removeTree,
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

test('reports only slow cleanup with separate walk and removal costs and no paths', () => {
  const file = fakeFile();
  const dir = file.testTempDir('temp-dir-clone-');
  fill(dir);
  const empty = fakeFile();
  const fast = empty.testTempDir('temp-dir-empty-');
  const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const clock = vi.spyOn(performance, 'now');
  try {
    clock
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(10)
      .mockReturnValueOnce(10)
      .mockReturnValueOnce(20);
    empty.end();
    expect(existsSync(fast)).toBe(false);
    expect(output).not.toHaveBeenCalled();

    clock
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(250)
      .mockReturnValueOnce(250)
      .mockReturnValueOnce(10250);
    file.end();
    expect(output).toHaveBeenCalledTimes(1);
    const line = String(output.mock.calls[0]![0]);
    expect(line).toMatch(/^Slow temp cleanup: .*\n$/);
    expect(line).not.toContain(dir);
    expect(JSON.parse(line.slice('Slow temp cleanup: '.length))).toEqual({
      roots: 1,
      walk: { entries: 19, wallMs: 250, cpuMs: expect.any(Number) },
      removal: { inputEntries: 19, wallMs: 10000, cpuMs: expect.any(Number) },
    });
  } finally {
    clock.mockRestore();
    output.mockRestore();
  }
});

test('repairs inaccessible folders before removal and leaves link targets alone', () => {
  const dir = testTempDir('temp-dir-locked-');
  const target = testTempDir('temp-dir-target-');
  fill(dir);
  symlinkSync(target, join(dir, 'link'), 'dir');
  chmodSync(target, 0o500);
  chmodSync(join(dir, 'd0'), 0);
  removeTree(dir);
  expect(existsSync(dir)).toBe(false);
  expect(fs.statSync(target).mode & 0o777).toBe(0o500);
});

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
    let missed = '';
    file.test(() => (missed = file.testTempDir('missed-', parent)), {
      finishes: false,
    });
    let after = '';
    file.test(() => (after = file.testTempDir('after-', parent)));
    expect([outside, missed, after].map(existsSync)).toEqual([
      true,
      true,
      false,
    ]);
    file.end();
    expect([outside, missed].map(existsSync)).toEqual([false, false]);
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

describe('the setup file', () => {
  // Vitest warns at import of an entry point it deprecated (`vitest/suite` in
  // 4.1), and a later major may drop it. Every test file loads the setup file,
  // so the warning would print once per file of every run.
  test('loads without a Vitest deprecation warning', () => {
    const root = join(import.meta.dirname, '../../..');
    const vitest = dirname(
      createRequire(import.meta.url).resolve('vitest/package.json'),
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: testTempDir('temp-dir-setup-run-'),
    };
    delete env.FACTORY_CONTRACT;
    // This file, with every test skipped: the setup files still load. The
    // default reporter prints a file's standard error even when it passes.
    const run = spawnSync(
      process.execPath,
      [
        join(vitest, 'vitest.mjs'),
        'run',
        '--reporter=default',
        '--project=factory',
        relative(root, import.meta.filename),
        '--testNamePattern=no such test',
      ],
      { cwd: root, env, encoding: 'utf8' },
    );
    const output = run.stdout + run.stderr;
    expect(run.status, output).toBe(0);
    expect(output).toContain('skipped');
    expect(output).not.toMatch(/"vitest\/[\w-]+" is deprecated/);
  });
});
