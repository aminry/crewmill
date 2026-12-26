import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';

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
