import { execFile } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';

const script = join(import.meta.dirname, '../stage-contract.sh');
const run = promisify(execFile);

/** A factory checkout's root and a project checkout beside it. */
function layout() {
  const root = testTempDir('stage-contract-');
  const factory = join(root, 'factory');
  const contract = join(factory, 'scripts/factory/contract');
  mkdirSync(contract, { recursive: true });
  writeFileSync(join(factory, 'package.json'), '{}');
  writeFileSync(join(contract, 'README.md'), '# Contract tests\n');
  const suite = join(root, 'product/.factory/contract');
  mkdirSync(suite, { recursive: true });
  return { factory, contract, suite };
}

const stage = (factory: string, product = '../product') =>
  run('bash', [script, product], { cwd: factory }).then(
    ({ stdout }) => ({ code: 0, stdout, stderr: '' }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );

test("stages the project's suite and replaces what an earlier run staged", async () => {
  const { factory, contract, suite } = layout();
  writeFileSync(join(suite, 'hooks.test.ts'), 'export {};\n');
  writeFileSync(join(suite, 'fixtures.ts'), 'export const a = 1;\n');
  writeFileSync(join(suite, 'README.md'), 'not staged\n');
  writeFileSync(join(contract, 'removed.test.ts'), 'stale\n');

  expect(await stage(factory)).toMatchObject({
    code: 0,
    stdout: 'Staged 2 contract files from ../product/.factory/contract.\n',
  });
  expect(readdirSync(contract).sort()).toEqual([
    'README.md',
    'fixtures.ts',
    'hooks.test.ts',
  ]);
  expect(readFileSync(join(contract, 'fixtures.ts'), 'utf8')).toBe(
    'export const a = 1;\n',
  );
});

test('refuses a project without a suite, and links that could reach elsewhere', async () => {
  const empty = layout();
  expect(await stage(empty.factory)).toMatchObject({
    code: 1,
    stderr:
      'The project has no contract suite: no ../product/.factory/contract/*.ts.\n',
  });

  const linkedFile = layout();
  writeFileSync(join(linkedFile.suite, 'real.ts'), 'export {};\n');
  symlinkSync('/etc/hosts', join(linkedFile.suite, 'linked.ts'));
  expect(await stage(linkedFile.factory)).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('is not one'),
  });
  expect(readdirSync(linkedFile.contract)).toEqual(['README.md']);

  const linkedSuite = layout();
  const elsewhere = testTempDir('stage-contract-elsewhere-');
  writeFileSync(join(elsewhere, 'a.ts'), 'export {};\n');
  const product = join(linkedSuite.factory, '../linked-product');
  mkdirSync(join(product, '.factory'), { recursive: true });
  symlinkSync(elsewhere, join(product, '.factory/contract'));
  expect(await stage(linkedSuite.factory, '../linked-product')).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('needs a real directory'),
  });
  expect(readdirSync(linkedSuite.contract)).toEqual(['README.md']);
});

test('runs only from the root of a factory checkout', async () => {
  const { factory } = layout();
  expect(await stage(join(factory, 'scripts'), '../../product')).toMatchObject({
    code: 1,
    stderr: 'Run this from the root of a factory checkout.\n',
  });
});
