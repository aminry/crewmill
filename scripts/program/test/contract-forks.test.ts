import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, vi } from 'vitest';
import { ForksPoolWorker, type PoolOptions } from 'vitest/node';
import { ContractFork } from '../../testing/contract-forks.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

test('only a clean exit is expected between the stop request and termination', async () => {
  using start = vi
    .spyOn(ForksPoolWorker.prototype, 'start')
    .mockResolvedValue();
  using send = vi
    .spyOn(ForksPoolWorker.prototype, 'send')
    .mockImplementation(() => {});
  using on = vi
    .spyOn(ForksPoolWorker.prototype, 'on')
    .mockImplementation(() => {});
  using stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const worker = new ContractFork({
    project: { vitest: { logger: {} } },
    distPath: '',
  } as PoolOptions);
  await worker.start();
  expect(start).toHaveBeenCalledOnce();
  const exit = on.mock.calls[0]![1] as (
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void;
  exit(0, null);
  expect(stderr).toHaveBeenCalledWith(
    'contract worker exited unexpectedly: file=<startup> code=0 signal=null\n',
  );
  stderr.mockClear();
  const request = { type: 'stop', __vitest_worker_request__: true } as const;
  worker.send(request);
  expect(send).toHaveBeenCalledWith(request);
  exit(0, null);
  expect(stderr).not.toHaveBeenCalled();
  exit(17, null);
  exit(null, 'SIGKILL');
  expect(stderr).toHaveBeenCalledTimes(2);
});

test('contract forks report the assigned file and exit status only on unexpected exits', () => {
  const root = testTempDir('contract-forks-');
  const repo = resolve(import.meta.dirname, '../../..');
  const suite = join(root, 'scripts/factory/contract');
  mkdirSync(suite, { recursive: true });
  writeFileSync(join(suite, 'code.test.js'), 'process.reallyExit(17)');
  writeFileSync(
    join(suite, 'signal.test.js'),
    "process.kill(process.pid, 'SIGKILL')",
  );
  writeFileSync(
    join(suite, 'normal.test.js'),
    "throw new Error('ordinary failure')",
  );
  // Use the contract pool without needing a product checkout or staging files in this tree.
  writeFileSync(
    join(root, 'vitest.config.mjs'),
    `
    import config from '${repo}/vitest.config.ts';
    export default { test: {
      pool: config.test.projects[0].test.pool,
      include: ['scripts/factory/contract/*.test.js'],
    }};
  `,
  );
  const result = spawnSync(
    process.execPath,
    [join(repo, 'node_modules/vitest/vitest.mjs'), 'run', '--maxWorkers=2'],
    {
      cwd: root,
      env: { ...process.env, FACTORY_CONTRACT: '1' },
      encoding: 'utf8',
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('ordinary failure');
  expect(result.stderr).toContain(
    'contract worker exited unexpectedly: file=scripts/factory/contract/code.test.js code=17 signal=null',
  );
  expect(result.stderr).toContain(
    'contract worker exited unexpectedly: file=scripts/factory/contract/signal.test.js code=null signal=SIGKILL',
  );
  expect(
    result.stderr.match(/contract worker exited unexpectedly:/g),
  ).toHaveLength(2);
});
