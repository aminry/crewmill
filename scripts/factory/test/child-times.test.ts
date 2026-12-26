import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { expect, test, TestRunner } from 'vitest';
import '../../testing/child-times-setup.ts';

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
