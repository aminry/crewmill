import childProcess, {
  exec,
  execFileSync,
  spawn,
  spawnSync,
} from 'node:child_process';
import { once } from 'node:events';
import { beforeEach, expect, test, TestRunner, vi } from 'vitest';
import { installChildTimes } from '../../testing/child-times.ts';

const original = childProcess.spawnSync;
beforeEach(() => installChildTimes());

test('contract diagnostics time sync, throwing and async children in launch order', async () => {
  const result = spawnSync(process.execPath, [
    '-e',
    'console.error("private output\\ncontract import ms: 12.6")',
  ]);
  expect(result.status).toBe(0);
  expect(result.stderr.toString()).toContain('private output');
  expect(() =>
    execFileSync(process.execPath, ['-e', 'process.exit(1)']),
  ).toThrow();
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'close');
  const times = TestRunner.getCurrentTest()?.meta.contractChildren;
  expect(times).toEqual([
    { api: 'spawnSync', ms: expect.any(Number), importMs: 13 },
    { api: 'execFileSync', ms: expect.any(Number) },
    { api: 'spawn', ms: expect.any(Number) },
  ]);
});

test('re-entering after missed cleanup wraps once and restores the original', () => {
  const stale = installChildTimes();
  const reset = installChildTimes();
  try {
    stale();
    expect(spawnSync).not.toBe(original);
    spawnSync(process.execPath, ['-v']);
    expect(TestRunner.getCurrentTest()?.meta.contractChildren).toHaveLength(1);
  } finally {
    reset();
  }
  expect(childProcess.spawnSync).toBe(original);
  expect(spawnSync).toBe(original);
});

test('rejects malformed import reports and keeps private output out of metadata', () => {
  const stderr = ['-1', 'NaN', '1234567890', '1 private', '1.2.3']
    .map((value) => 'contract import ms: ' + value)
    .concat('private contract import ms: 8')
    .join('\n');
  spawnSync(process.execPath, [
    '-e',
    `console.error(${JSON.stringify(stderr)})`,
  ]);
  expect(TestRunner.getCurrentTest()?.meta.contractChildren).toEqual([
    { api: 'spawnSync', ms: expect.any(Number) },
  ]);
});

test.concurrent('omits children without exclusive test ownership', () => {
  spawnSync(process.execPath, ['-v']);
  expect(TestRunner.getCurrentTest()?.meta.contractChildren).toBeUndefined();
});

test.each([
  ['0', '0'],
  ['0', '1'],
  ['1', '0'],
  ['1', '1'],
])(
  'contract %s and timing %s gate both diagnostics',
  async (contract, timing) => {
    vi.stubEnv('FACTORY_CONTRACT', contract);
    vi.stubEnv('FACTORY_TEST_TIMES', timing);
    try {
      vi.resetModules();
      const { default: config } = await import('../../../vitest.config.ts');
      const enabled = contract === '1' && timing === '1';
      expect(
        JSON.stringify(config.test?.projects).includes('child-times-setup.ts'),
      ).toBe(enabled);
      expect(
        JSON.stringify(config.test?.reporters ?? []).includes(
          './scripts/testing/test-times-reporter.ts',
        ),
      ).toBe(enabled);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test('exec delegates to execFile but records just one child per call', async () => {
  await once(exec('exit 0'), 'close');
  await once(childProcess.execFile(process.execPath, ['-v']), 'close');
  expect(TestRunner.getCurrentTest()?.meta.contractChildren).toEqual([
    { api: 'exec', ms: expect.any(Number) },
    { api: 'execFile', ms: expect.any(Number) },
  ]);
});
