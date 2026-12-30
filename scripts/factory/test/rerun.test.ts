import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { rerunPath } from '../rerun.ts';

test('only the shared branch check constructs GitHub rerun endpoints', () => {
  const root = join(import.meta.dirname, '..');
  const bypasses = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(
      (file) =>
        file.endsWith('.ts') &&
        !file.startsWith('test/') &&
        file !== 'rerun.ts',
    )
    .filter((file) =>
      /\/rerun(?:-failed-jobs)?[?'"`\s]|['"]rerun(?:-failed-jobs)?['"]/.test(
        readFileSync(join(root, file), 'utf8').replace(
          /^\s*(?:\*|\/\/).*$/gm,
          '',
        ),
      ),
    );
  expect(bypasses).toEqual([]);
});

test('an incomplete branch listing cannot authorize a rerun', () => {
  expect(() =>
    rerunPath(
      () => ({ workflow_runs: [], total_count: 1 }),
      () => {},
      {
        repo: 'a/b',
        workflow: 'ci.yml',
        event: 'pull_request',
        branch: 'topic',
        runId: 1,
      },
      'all',
    ),
  ).toThrow('incomplete workflow runs');
});
