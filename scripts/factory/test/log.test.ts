import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { emptyState, foldLines } from '../fold.ts';
import { withLock } from '../lock.ts';
import { appendLines, ensureRoot, factoryPaths, readTail } from '../log.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name);
const home = () => testTempDir('factory-');

function child(args: string[], onLine?: (line: string) => void) {
  // The flags keep Node 22.13 (package.json engines) able to run a .ts file.
  const proc = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      ...args,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  proc.stderr.on('data', (data) => (stderr += data));
  proc.stdout.on('data', (data: Buffer) => onLine?.(data.toString()));
  const done = new Promise<number | null>((resolve) =>
    proc.on('exit', (code) => resolve(code)),
  );
  return { proc, done, stderr: () => stderr };
}

/** A lock directory as a holder leaves it. */
function holdLock(path: string, owner: { pid: number; start: string }) {
  mkdirSync(path);
  writeFileSync(join(path, 'owner'), JSON.stringify(owner));
}

describe('concurrent writers (section 7, G5 change 4)', () => {
  test('8 writers x 200 events after a writer killed mid-line: 1,600 events and one malformed line', async () => {
    const dir = home();
    const paths = factoryPaths({ FACTORY_HOME: dir });
    // A writer dies holding the lock, halfway through a line.
    const torn = child([fixture('torn-writer.ts'), dir]);
    await new Promise<void>((resolve, reject) => {
      torn.proc.stdout.on('data', (data: Buffer) => {
        if (data.toString().includes('torn')) resolve();
      });
      void torn.done.then((code) => {
        reject(
          new Error(
            `Torn writer exited before taking the lock (${code}): ${torn.stderr()}`,
          ),
        );
      });
    });
    torn.proc.kill('SIGKILL');
    await torn.done;
    expect(existsSync(paths.lock)).toBe(true);

    const writers = Array.from({ length: 8 }, (_, writer) =>
      child([fixture('writer.ts'), dir, String(writer), '200']),
    );
    const codes = await Promise.all(writers.map((writer) => writer.done));
    expect(codes, writers.map((writer) => writer.stderr()).join('\n')).toEqual(
      Array(8).fill(0),
    );

    const text = readFileSync(paths.log, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    const lines = text.slice(0, -1).split('\n');
    expect(lines).toHaveLength(1601);

    const state = emptyState();
    foldLines(state, lines);
    expect(state.problems.malformed).toBe(1);
    expect(state.problems.recent).toEqual([
      { line: 1, reason: 'not JSON (a torn or hand-edited line)' },
    ]);
    for (let writer = 1; writer <= 8; writer += 1)
      expect(state.subjects[`pr:${writer}`].notes).toBe(200);
    // Each writer's own events stay in its order.
    const order = lines
      .slice(1)
      .map((line) => JSON.parse(line).note as string)
      .filter((note) => note.startsWith('writer 3 '))
      .map((note) => Number(note.split(' ').at(-1)));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Nothing is left behind: no lock, breaker or staging directories.
    expect(readdirSync(dir).sort()).toEqual(['events.jsonl']);
  }, 60_000);
});

describe('the lock', () => {
  const self = { pid: process.pid, start: 'me' };
  // Pids no process can have (Linux stops at 2^22, macOS at 99999): a made-up
  // holder must never be this worker's own pid, which `alive` here calls alive.
  const holder = 2 ** 22 + 1;
  const breakerPid = 2 ** 22 + 2;
  const livePid = 2 ** 22 + 3;
  const heldByHolder = new RegExp(`held by pid ${holder}`);

  test('waits for a live holder, then fails closed without writing', () => {
    const dir = home();
    const paths = factoryPaths({ FACTORY_HOME: dir });
    holdLock(paths.lock, { pid: holder, start: 'Tue Dec  1 06:00:00 2026' });
    const started = Date.now();
    expect(() =>
      appendLines(paths, ['{}'], {
        timeoutMs: 200,
        self,
        alive: () => true,
        startOf: () => 'Tue Dec  1 06:00:00 2026',
      }),
    ).toThrow(new RegExp(`held by pid ${holder}.*nothing was written`));
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(existsSync(paths.log)).toBe(false);
  });

  test('breaks the lock of a holder that is gone', () => {
    const dir = home();
    const paths = factoryPaths({ FACTORY_HOME: dir });
    holdLock(paths.lock, { pid: holder, start: 'x' });
    appendLines(paths, ['{"a":1}'], {
      self,
      alive: () => false,
      startOf: () => '',
    });
    expect(readFileSync(paths.log, 'utf8')).toBe('{"a":1}\n');
  });

  test('breaks the lock of a holder whose pid was reused', () => {
    const dir = home();
    const paths = factoryPaths({ FACTORY_HOME: dir });
    holdLock(paths.lock, { pid: holder, start: 'Mon Nov 30 01:00:00 2026' });
    let asked = 0;
    appendLines(paths, ['{"a":1}'], {
      self,
      alive: () => true,
      startOf: () => {
        asked += 1;
        return 'Tue Dec  1 06:00:00 2026';
      },
    });
    expect(readFileSync(paths.log, 'utf8')).toBe('{"a":1}\n');
    expect(asked).toBe(1);
  });

  test('waits when ps cannot say whether a live pid was reused', () => {
    const dir = home();
    const paths = factoryPaths({ FACTORY_HOME: dir });
    holdLock(paths.lock, { pid: holder, start: 'Mon Nov 30 01:00:00 2026' });
    expect(() =>
      appendLines(paths, ['{}'], {
        timeoutMs: 50,
        self,
        alive: () => true,
        startOf: () => '',
      }),
    ).toThrow(heldByHolder);
  });

  test('clears a breaker left by a dead process, then breaks the stale lock', () => {
    const dir = home();
    const paths = factoryPaths({ FACTORY_HOME: dir });
    holdLock(paths.lock, { pid: holder, start: 'x' });
    holdLock(`${paths.lock}.breaker`, { pid: breakerPid, start: 'y' });
    appendLines(paths, ['{"a":1}'], {
      self,
      alive: (pid) => pid === process.pid,
      startOf: () => '',
    });
    expect(readFileSync(paths.log, 'utf8')).toBe('{"a":1}\n');
    expect(readdirSync(dir).sort()).toEqual(['events.jsonl']);
  });

  test('never removes a live breaker that replaced the dead one it judged (G5, #1412)', () => {
    const dir = home();
    const paths = factoryPaths({ FACTORY_HOME: dir });
    const breaker = `${paths.lock}.breaker`;
    holdLock(paths.lock, { pid: holder, start: 'x' });
    holdLock(breaker, { pid: breakerPid, start: 'y' });
    const live = { pid: livePid, start: 'b' };
    let swapped = false;
    const alive = (pid: number) => {
      if (pid === breakerPid && !swapped) {
        // Waiter B, between A's judgement and A's rename: it clears the dead
        // breaker and takes the breaker itself.
        swapped = true;
        rmSync(breaker, { recursive: true });
        holdLock(breaker, live);
        return false;
      }
      return pid === process.pid || pid === live.pid;
    };
    expect(() =>
      appendLines(paths, ['{}'], {
        timeoutMs: 100,
        self,
        alive,
        startOf: () => '',
      }),
    ).toThrow(heldByHolder);
    expect(swapped).toBe(true);
    expect(JSON.parse(readFileSync(join(breaker, 'owner'), 'utf8'))).toEqual(
      live,
    );
    expect(existsSync(paths.log)).toBe(false);
  });

  test('releases the lock when the body throws', () => {
    const dir = home();
    const lock = join(dir, 'l');
    expect(() =>
      withLock(
        lock,
        () => {
          throw new Error('boom');
        },
        { self },
      ),
    ).toThrow('boom');
    expect(existsSync(lock)).toBe(false);
  });
});

describe('reading the tail', () => {
  test('takes only complete lines and resumes from its offset', () => {
    const dir = home();
    const paths = factoryPaths({ FACTORY_HOME: dir });
    writeFileSync(paths.log, 'one\ntwo\nthr');
    const first = readTail(paths, 0);
    expect(first.lines.map((line) => line.text)).toEqual(['one', 'two']);
    expect(first.offset).toBe(8);
    writeFileSync(paths.log, 'one\ntwo\nthree\n');
    const second = readTail(paths, first.offset);
    expect(second.lines).toEqual([{ text: 'three', at: 8 }]);
    expect(readTail(paths, second.offset).lines).toEqual([]);
  });

  test('an existing factory folder is tightened to 0700 (G6, #1412)', () => {
    const dir = home();
    chmodSync(dir, 0o755);
    ensureRoot(factoryPaths({ FACTORY_HOME: dir }));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test('a missing log reads as empty', () => {
    expect(readTail(factoryPaths({ FACTORY_HOME: home() }), 0)).toMatchObject({
      lines: [],
      offset: 0,
    });
  });
});
