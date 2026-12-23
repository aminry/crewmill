import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { repositoryAfterRename } from '../legacy-installation.ts';
import { installedFactoryRepo } from '../project-bootstrap.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

test('the installed factory repository is read from git once per process, however many review rows ask', () => {
  const bin = testTempDir('factory-repo-git-');
  const log = join(bin, 'calls.log');
  standIn(
    join(bin, 'git'),
    '#!/bin/sh\necho "$*" >> "$(dirname -- "$0")/calls.log"\necho https://github.com/example/factory.git\n',
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  expect(installedFactoryRepo()).toBe('example/factory');
  // One call per row of a large review queue, as readReviews makes.
  for (let row = 0; row < 500; row++)
    repositoryAfterRename('example/factory', 'example/product');
  expect(installedFactoryRepo()).toBe('example/factory');
  const lookups = (existsSync(log) ? readFileSync(log, 'utf8') : '')
    .split('\n')
    .filter((call) => call.includes('remote get-url origin'));
  expect(lookups).toHaveLength(1);
});
