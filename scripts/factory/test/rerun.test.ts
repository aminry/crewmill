import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { rerunPath } from '../rerun.ts';

test('only the shared branch check constructs GitHub rerun endpoints', () => {
  const root = join(import.meta.dirname, '..');
  const bypasses = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(
      (file) =>
        /\.(?:tsx?|sh|m?js)$/.test(file) &&
        !file.startsWith('test/') &&
        file !== 'rerun.ts',
    )
    .filter((file) =>
      /\bgh\s+run\s+rerun\b|\/rerun(?:-failed-jobs)?[?'"`\s]|['"]rerun(?:-failed-jobs)?['"]/.test(
        readFileSync(join(root, file), 'utf8').replace(
          /^\s*(?:\*|\/\/).*$/gm,
          '',
        ),
      ),
    );
  expect(bypasses).toEqual([]);
});

const identity = {
  repo: 'a/b',
  workflow: 'ci.yml',
  event: 'push',
  branch: 'main',
  runId: 20,
};
const run = {
  id: 21,
  head_branch: 'main',
  head_repository: { full_name: 'a/b' },
  conclusion: null,
};

test('an incomplete branch listing cannot authorize a rerun', () => {
  expect(() =>
    rerunPath(
      () => ({ workflow_runs: [], total_count: 1 }),
      () => {},
      identity,
      'all',
    ),
  ).toThrow('incomplete workflow runs');
});

test.each([
  ['all', 'actions/runs/20/rerun'],
  ['failed', 'actions/runs/20/rerun-failed-jobs'],
  [{ job: 7 }, 'actions/jobs/7/rerun'],
] as const)('a deleted fork on a busy branch permits %j', (target, path) => {
  let reads = 0;
  const result = rerunPath(
    () => {
      reads++;
      return {
        total_count: 2000,
        workflow_runs: [
          { ...run, head_repository: null },
          { ...run, id: 20 },
        ],
      };
    },
    () => {},
    identity,
    target,
  );
  expect(result).toBe(path);
  expect(reads).toBe(1);
});

test('a page of skipped runs cannot hide a newer run on page two', () => {
  const paths: string[] = [];
  const result = rerunPath(
    (path) => {
      paths.push(path);
      return {
        total_count: 2000,
        workflow_runs:
          paths.length === 1
            ? Array.from({ length: 100 }, (_, i) => ({
                ...run,
                id: 121 - i,
                conclusion: 'skipped',
              }))
            : [run],
      };
    },
    () => {},
    identity,
    'all',
  );
  expect(result).toBeNull();
  expect(paths).toHaveLength(2);
  expect(paths[1]).toContain('&page=2');
});

test.each([
  null,
  { id: 0 },
  { head_repository: undefined },
  { head_repository: {} },
  { head_repository: { full_name: 42 } },
  { head_repository: { full_name: '' } },
  { head_branch: '' },
])('unreadable run metadata %j defers a retry', (bad) => {
  const entry = bad === null ? null : { ...run, ...bad };
  expect(() =>
    rerunPath(
      () =>
        ({
          workflow_runs: [entry],
        }) as unknown as import('../rerun.ts').RunPage,
      () => {},
      identity,
      'all',
    ),
  ).toThrow();
});

test.each([
  { branch: '' },
  { event: '' },
  { repo: '' },
  { workflow: '' },
  { workflow: '../ci.yml' },
  { runId: -1 },
  { runId: Number.MAX_SAFE_INTEGER + 1 },
  { runId: 0.5 },
])('invalid identity %j cannot reach GitHub', (bad) => {
  expect(() =>
    rerunPath(
      () => ({ workflow_runs: [] }),
      () => {},
      { ...identity, ...bad },
      'all',
    ),
  ).toThrow('invalid rerun identity');
});
test.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  'rejects unsafe job id %s',
  (job) => {
    expect(() =>
      rerunPath(
        () => ({ workflow_runs: [] }),
        () => {},
        identity,
        { job },
      ),
    ).toThrow('invalid rerun identity');
  },
);
