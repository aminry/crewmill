import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { realRunner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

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
