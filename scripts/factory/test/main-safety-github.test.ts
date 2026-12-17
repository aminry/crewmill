import { expect, test, vi } from 'vitest';
import { checkedSpec, RUN_LEVEL, safetyGitHub } from '../main-safety-github.ts';
import { PRODUCT } from '../project.ts';
import type { Runner } from '../runner.ts';

const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const head = 'c'.repeat(40);
const parent = 'd'.repeat(40);
const created_at = '2026-12-11T10:00:00Z';
const completed_at = '2026-12-11T10:03:00Z';
const commit = { sha, tree, pull: 310, time: Date.parse(completed_at) + 1000 };
const head_branch = PRODUCT.mergeQueue.branchPrefix + 'draft';
const repo = { full_name: PRODUCT.repo };
const before = {
  number: 270,
  title: 'Queue merged #310',
  user: { login: PRODUCT.mergeQueue.bot, type: 'Bot' },
  base: { ref: PRODUCT.base, repo },
  head: { ref: head_branch, sha: head, repo },
};
const ci = {
  id: 47,
  display_title: 'CI',
  head_sha: head,
  head_branch,
  event: 'pull_request',
  created_at,
  status: 'completed',
  conclusion: 'success',
};
const classifier = {
  name: 'Classify changed paths',
  id: 90,
  completed_at,
  conclusion: 'success',
  steps: [
    {
      name: `Record equivalent checkout for PR #270 at ${parent}`,
      conclusion: 'success',
    },
    {
      name: 'Select queue lanes and replay selector changes',
      conclusion: 'success',
    },
  ],
};
const result = {
  name: 'CI result',
  id: 91,
  completed_at,
  conclusion: 'success',
};

test('refreshes the product main tracking ref before reading first-parent landings', () => {
  const runner = vi.fn<Runner>((command, args) => {
    expect(command).toBe('git');
    if (args.includes('fetch')) return { code: 0, stdout: '', stderr: '' };
    return {
      code: 0,
      stdout: `${sha}\t${tree}\t${commit.time / 1000}\tA squash (#310)\n`,
      stderr: '',
    };
  });

  expect(safetyGitHub(runner, 'product').history()).toEqual([commit]);
  expect(runner).toHaveBeenCalledTimes(2);
  expect(runner.mock.calls[0]).toEqual([
    'git',
    [
      '-C',
      'product',
      'fetch',
      '--no-tags',
      '--quiet',
      '--no-write-fetch-head',
      'origin',
      `refs/heads/${PRODUCT.base}:refs/remotes/origin/${PRODUCT.base}`,
    ],
    { timeoutMs: 15_000 },
  ]);
  expect(runner.mock.calls[1]?.[1]).toEqual(
    expect.arrayContaining(['log', '--first-parent', `origin/${PRODUCT.base}`]),
  );
});

test('refuses to read cached history when refreshing main fails', () => {
  const runner = vi.fn<Runner>(() => ({
    code: 1,
    stdout: '',
    stderr: 'fetch timed out',
  }));
  expect(() => safetyGitHub(runner, 'product').history()).toThrow(
    'Cannot refresh product main',
  );
  expect(runner).toHaveBeenCalledTimes(1);
  expect(runner.mock.calls[0]?.[1]).toContain('fetch');
});

function fixture() {
  const endpoints = new Map<string, unknown>([
    [
      `pulls?state=all&base=${PRODUCT.base}&sort=created&direction=desc&per_page=100`,
      [before],
    ],
    [`git/commits/${head}`, { tree: { sha: tree } }],
    [
      `actions/workflows/${PRODUCT.workflows.ci}/runs?event=pull_request&head_sha=${head}&per_page=10`,
      { workflow_runs: [ci] },
    ],
    [
      'actions/runs/47/jobs?filter=latest&per_page=100',
      { total_count: 2, jobs: [classifier, result] },
    ],
    [
      'actions/jobs/90/logs',
      '2026-12-11T10:01:00.0000000Z CI lanes: static, program, web\r\n',
    ],
  ]);
  const calls: string[] = [];
  const runner: Runner = (command, args) => {
    const path = args[1]?.slice(`repos/${PRODUCT.repo}/`.length) ?? '';
    if (command !== 'gh' || args[0] !== 'api' || !endpoints.has(path))
      throw new Error('Unexpected command ' + JSON.stringify([command, args]));
    calls.push(path);
    const response = endpoints.get(path);
    return {
      code: 0,
      stderr: '',
      stdout:
        typeof response === 'string' ? response : JSON.stringify(response),
    };
  };
  return { endpoints, calls, github: safetyGitHub(runner, 'product') };
}

test('derives skipped lanes from the trusted queue attempt with the same checkout tree', () => {
  const { github, calls } = fixture();
  expect(github.skipped(commit)).toEqual([
    'browser',
    'visual',
    'accessibility',
    'worker',
    'real-stack',
  ]);
  expect(calls.at(-1)).toBe('actions/jobs/90/logs');
});

test('rejects a matching Mergify draft whose tree differs from the landing', () => {
  const { github, endpoints, calls } = fixture();
  endpoints.set(`git/commits/${head}`, { tree: { sha: parent } });

  expect(github.skipped(commit)).toBeNull();
  expect(calls).toEqual([
    `pulls?state=all&base=${PRODUCT.base}&sort=created&direction=desc&per_page=100`,
    `git/commits/${head}`,
  ]);
});

test('does not borrow a later attempt or a synthetic checkout with no equivalence record', () => {
  const cases = [
    [classifier, { ...result, completed_at: '2026-12-11T10:04:00Z' }],
    [{ ...classifier, steps: classifier.steps.slice(1) }, result],
  ];
  for (const jobs of cases) {
    const { github, endpoints, calls } = fixture();
    endpoints.set('actions/runs/47/jobs?filter=latest&per_page=100', {
      total_count: 2,
      jobs,
    });
    expect(github.skipped(commit)).toBeNull();
    expect(calls).not.toContain('actions/jobs/90/logs');
  }
});

test('requires the draft bot and a complete lane record', () => {
  for (const user of [
    { login: 'other[bot]', type: 'Bot' },
    { login: PRODUCT.mergeQueue.bot, type: 'User' },
  ]) {
    const lookalike = fixture();
    lookalike.endpoints.set(
      `pulls?state=all&base=${PRODUCT.base}&sort=created&direction=desc&per_page=100`,
      [{ ...before, user }],
    );
    expect(lookalike.github.skipped(commit)).toBeNull();
  }
  const malformed = fixture();
  malformed.endpoints.set(
    'actions/jobs/90/logs',
    'CI lanes: workers, static\n',
  );
  expect(malformed.github.skipped(commit)).toBeNull();
});

test('accepts only a verified Mergify merge at the requested commit on product main', () => {
  const { github, endpoints } = fixture();
  const path = `pulls/${commit.pull}`;
  const landing = {
    ...before,
    number: commit.pull,
    merged_at: completed_at,
    merged_by: { login: PRODUCT.mergeQueue.bot },
    merge_commit_sha: commit.sha,
  };
  endpoints.set(path, landing);
  expect(github.pull(commit)).toEqual(landing);

  for (const mismatch of [
    { number: commit.pull + 1 },
    { merged_at: null },
    { merged_by: { login: 'other[bot]' } },
    { merge_commit_sha: head },
    { base: { ...landing.base, ref: 'other' } },
    { base: { ...landing.base, repo: { full_name: 'other/repo' } } },
  ]) {
    endpoints.set(path, { ...landing, ...mismatch });
    expect(github.pull(commit)).toBeNull();
  }
});

test('accepts a red full job with a successful evidence step, and ignores raw test text', () => {
  const { github, endpoints } = fixture();
  endpoints.set('actions/runs/50/jobs?filter=latest&per_page=100', {
    total_count: 1,
    jobs: [
      {
        name: 'Full-run criterion coverage',
        id: 100,
        conclusion: 'failure',
        steps: [
          {
            name: 'Collect failing specs for the main safety net',
            conclusion: 'success',
          },
        ],
      },
    ],
  });
  const spec = {
    suite: 'e2e',
    file: 'apps/web/e2e/local/boards.spec.ts',
    project: 'local-webkit',
  };
  endpoints.set(
    'actions/jobs/100/logs',
    [
      'Ignored output and arbitrary test text.',
      '2026-12-11T10:01:00.0000000Z MAIN_SAFETY_SPECS ' +
        JSON.stringify([spec]),
    ].join('\n'),
  );
  expect(github.failures(50)).toEqual([spec]);
  expect(
    checkedSpec({ ...spec, file: 'apps/web/e2e/../../arbitrary.spec.ts' }),
  ).toBeNull();
  expect(checkedSpec({ ...spec, project: '--config=executable' })).toBeNull();
});

test('keeps a run-level entry of a known suite, and refuses any other unmatched entry', () => {
  const { github, endpoints } = fixture();
  endpoints.set('actions/runs/50/jobs?filter=latest&per_page=100', {
    total_count: 1,
    jobs: [
      {
        name: 'Full-run criterion coverage',
        id: 100,
        conclusion: 'failure',
        steps: [
          {
            name: 'Collect failing specs for the main safety net',
            conclusion: 'success',
          },
        ],
      },
    ],
  });
  const spec = { suite: 'web', file: 'apps/web/test/boards.test.ts' };
  const runLevel = { suite: 'web', file: RUN_LEVEL };
  const marker = (entries: object[]) =>
    endpoints.set(
      'actions/jobs/100/logs',
      '2026-12-11T10:01:00.0000000Z MAIN_SAFETY_SPECS ' +
        JSON.stringify(entries),
    );
  // The product's entry for a report that failed with no failed test.
  marker([spec, runLevel]);
  expect(github.failures(50)).toEqual([spec, runLevel]);
  // Anything else that names no spec still makes the list unreadable.
  for (const entry of [
    { suite: 'nowhere', file: RUN_LEVEL },
    { suite: 'e2e', file: RUN_LEVEL, project: '--config=executable' },
    { suite: 'web', file: RUN_LEVEL, test: 'a name' },
    { suite: 'web', file: '<other>' },
  ]) {
    marker([spec, entry]);
    expect(github.failures(50), JSON.stringify(entry)).toBeNull();
  }
  // It never passes as a spec to replay.
  expect(checkedSpec(runLevel)).toBeNull();
});

test('reads open issues and comments for the red issues, and fails closed', () => {
  const answer = (code: number, stdout: string): Runner =>
    vi.fn(() => ({ code, stderr: '', stdout }));
  const search = (code: number, stdout: string) =>
    safetyGitHub(answer(code, stdout), 'product').openIssues('boards.spec.ts');
  const body = JSON.stringify({
    items: [
      { number: 77, title: 't', body: null, labels: [{ name: 'flaky' }] },
      { number: -1, title: 'bad', body: 'x', labels: [] },
    ],
  });
  expect(search(0, body)).toEqual([
    { number: 77, title: 't', body: '', labels: ['flaky'] },
  ]);
  // A refused search and a body that is not JSON are an unread list, not a throw.
  expect(search(1, '')).toBeNull();
  expect(search(0, '<html>rate limited</html>')).toBeNull();
  expect(search(0, '{}')).toBeNull();

  const marker = '<!-- factory-main-safety: run 1 ' + sha + ' -->';
  const has = (code: number, stdout: string, issue = 77) =>
    safetyGitHub(answer(code, stdout), 'product').hasComment(issue, marker);
  expect(has(0, 'earlier\n' + marker + '\nThe run')).toBe(true);
  expect(has(0, 'earlier comments only')).toBe(false);
  // A listing that failed says nothing: it is not "no comment".
  expect(has(1, marker)).toBeNull();
  expect(has(0, marker, -5)).toBe(false);
});
