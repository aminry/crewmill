import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { drainGroup, killGroupOnce } from '../run-group.ts';
import { realRunner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const RUN_GROUP = fileURLToPath(new URL('../run-group.ts', import.meta.url));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const errno = (code: string) =>
  Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

// A step that leaves a grandchild holding its output, then hangs.
const script = (file: string) =>
  `sleep 60 & echo $! > ${JSON.stringify(file)}; echo started; sleep 60`;

test('a group step that times out takes its grandchildren with it, and returns at once', () => {
  const dir = testTempDir('runner-group-');
  const file = join(dir, 'grandchild');
  const started = Date.now();
  const result = realRunner('bash', ['-c', script(file)], {
    timeoutMs: 1_000,
    group: true,
  });
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(result.code).toBe(124);
  expect(result.signal).toBe('SIGKILL');
  expect(result.stdout).toBe('started\n');
  expect(result.stderr).toContain('timed out after 1000 ms');
  const grandchild = Number(readFileSync(file, 'utf8'));
  expect(grandchild).toBeGreaterThan(0);
  expect(alive(grandchild)).toBe(false);
});

test('a group step that exits leaves nothing of its group running, and keeps its status and output', () => {
  const dir = testTempDir('runner-group-');
  const file = join(dir, 'grandchild');
  const result = realRunner(
    'bash',
    [
      '-c',
      `sleep 60 >/dev/null 2>&1 & echo $! > ${JSON.stringify(file)}; echo out; echo err >&2; exit 3`,
    ],
    { timeoutMs: 30_000, group: true },
  );
  expect(result).toEqual({ code: 3, stdout: 'out\n', stderr: 'err\n' });
  expect(alive(Number(readFileSync(file, 'utf8')))).toBe(false);
});

test('without group, a timeout ends only the command, as before', () => {
  const dir = testTempDir('runner-group-');
  const file = join(dir, 'grandchild');
  const result = realRunner(
    'bash',
    [
      '-c',
      `sleep 60 >/dev/null 2>&1 & echo $! > ${JSON.stringify(file)}; sleep 60`,
    ],
    { timeoutMs: 1_000 },
  );
  const grandchild = Number(readFileSync(file, 'utf8'));
  try {
    expect(result.signal).toBe('SIGTERM');
    expect(alive(grandchild)).toBe(true);
  } finally {
    // Only the grandchild this test started.
    if (grandchild > 0 && alive(grandchild))
      process.kill(grandchild, 'SIGKILL');
  }
});

test('a group command that itself exits 124 is not reported as timed out', () => {
  const result = realRunner('bash', ['-c', 'exit 124'], {
    timeoutMs: 30_000,
    group: true,
  });
  expect(result).toEqual({ code: 124, stdout: '', stderr: '' });
});

test('a group step waits for a heavy orphaned grandchild to finish tearing down before exiting', () => {
  // Keep 128 MB mapped so kernel teardown and reaping after SIGKILL take
  // milliseconds instead of finishing before run-group.ts can exit.
  const grandchildScript =
    'const b = Buffer.alloc(128 * 1024 * 1024, 1); process.stdout.write(String(process.pid)); setTimeout(() => b[0], 60_000);';
  const childScript = `
    const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    c.stdout.once('data', (chunk) => {
      process.stdout.write(chunk.toString().trim());
      process.exit(3);
    });
  `;
  for (let i = 0; i < 3; i++) {
    const result = realRunner(process.execPath, ['-e', childScript], {
      timeoutMs: 30_000,
      group: true,
    });
    expect(result.code).toBe(3);
    const grandchild = Number(result.stdout.trim());
    expect(grandchild).toBeGreaterThan(0);
    expect(alive(grandchild)).toBe(false);
  }
});

test('a signal to run-group kills and drains the child process group before exiting', async () => {
  const grandchildScript =
    'const b = Buffer.alloc(128 * 1024 * 1024, 1); process.stdout.write(String(process.pid)); setTimeout(() => b[0], 60_000);';
  const childScript = `
    const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    c.stdout.once('data', (chunk) => {
      process.stdout.write(process.pid + ',' + chunk.toString().trim() + '\\n');
    });
    setTimeout(() => {}, 60_000);
  `;
  const wrapper = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      RUN_GROUP,
      '30000',
      process.execPath,
      '-e',
      childScript,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let childPid = 0;
  let grandchildPid = 0;
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let out = '';
      wrapper.stdout.setEncoding('utf8');
      wrapper.stdout.on('data', (chunk: string) => {
        out += chunk;
        const newline = out.indexOf('\n');
        if (newline !== -1) resolve(out.slice(0, newline));
      });
      wrapper.once('error', reject);
      wrapper.once('exit', (code, signal) =>
        reject(
          new Error(`wrapper exited early: code=${code} signal=${signal}`),
        ),
      );
    });
    [childPid, grandchildPid] = line.split(',').map(Number);
    expect(childPid).toBeGreaterThan(0);
    expect(grandchildPid).toBeGreaterThan(0);

    const exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      wrapper.once('exit', (code, signal) => resolve({ code, signal }));
    });
    wrapper.kill('SIGTERM');
    const status = await exited;
    expect(status).toEqual({
      code: 128 + constants.signals.SIGTERM,
      signal: null,
    });
    expect(alive(childPid)).toBe(false);
    expect(alive(grandchildPid)).toBe(false);
  } finally {
    if (wrapper.exitCode === null && wrapper.signalCode === null)
      wrapper.kill('SIGKILL');
    for (const pid of [childPid, grandchildPid])
      if (pid > 0 && alive(pid))
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
  }
});

describe('drainGroup', () => {
  test('returns gone immediately on ESRCH and ignores invalid pgids', async () => {
    const calls: Array<[number, NodeJS.Signals | number]> = [];
    const kill = (pid: number, signal: NodeJS.Signals | number) => {
      calls.push([pid, signal]);
      throw errno('ESRCH');
    };
    for (const invalid of [
      0,
      -5,
      1,
      Number.NaN,
      1.5,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(killGroupOnce(invalid, kill)).toBe('gone');
      expect(await drainGroup(invalid, { kill })).toBe('gone');
    }
    expect(await drainGroup(undefined, { kill })).toBe('gone');
    expect(calls).toEqual([]);

    expect(await drainGroup(4321, { kill, pollMs: 1, timeoutMs: 500 })).toBe(
      'gone',
    );
    expect(calls).toEqual([[-4321, 'SIGKILL']]);
  });

  test('keeps polling across live and macOS EPERM zombie states until ESRCH', async () => {
    const responses: Array<Error | undefined> = [
      undefined,
      errno('EPERM'),
      errno('EPERM'),
      errno('ESRCH'),
    ];
    const calls: Array<[number, NodeJS.Signals | number]> = [];
    const kill = (pid: number, signal: NodeJS.Signals | number) => {
      calls.push([pid, signal]);
      const next = responses.shift();
      if (next) throw next;
    };
    const result = await drainGroup(9876, {
      kill,
      pollMs: 1,
      timeoutMs: 1_000,
    });
    expect(result).toBe('gone');
    expect(calls).toEqual([
      [-9876, 'SIGKILL'],
      [-9876, 'SIGKILL'],
      [-9876, 'SIGKILL'],
      [-9876, 'SIGKILL'],
    ]);
  });

  test('stops at its bounded deadline when the group never yields ESRCH', async () => {
    let probes = 0;
    let clock = 0;
    const result = await drainGroup(2468, {
      kill: () => {
        probes++;
        clock += 10;
      },
      now: () => clock,
      pollMs: 1,
      timeoutMs: 25,
    });
    expect(result).toBe('timed-out');
    expect(probes).toBe(4);
  });
});
