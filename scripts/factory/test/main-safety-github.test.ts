import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  checkedSpec,
  DEFAULT_SUITE_ROOTS,
  RUN_LEVEL,
  runLevelEntry,
  safetyGitHub,
} from '../main-safety-github.ts';
import { PRODUCT } from '../project.ts';
import { realRunner, type RunResult, type Runner } from '../runner.ts';
import {
  isPullRead,
  landedPullAnswer,
  onGitHubQueue,
  pullReadNumber,
} from './github-queue-fixture.ts';

vi.mock('../project.ts', async (original) =>
  (await import('./github-queue-fixture.ts')).withLandingQueue(
    await original(),
  ),
);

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

function fixture(pullRead?: (number: number) => RunResult) {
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
    if (pullRead && isPullRead(args)) {
      calls.push(`graphql pull ${pullReadNumber(args)}`);
      return pullRead(pullReadNumber(args));
    }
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

test('lists green release Full CI runs of the CI workflow and compares their lanes with a safety net', () => {
  const t = fixture();
  const green = {
    id: 11183537070,
    path: `.github/workflows/${PRODUCT.workflows.ci}`,
    event: 'workflow_dispatch',
    head_branch: 'release-25-rc3',
    head_sha: 'c'.repeat(40),
    display_title: 'Full CI',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-22T22:13:00Z',
    updated_at: '2026-12-23T00:25:00Z',
  };
  t.endpoints.set(
    `actions/workflows/${PRODUCT.workflows.ci}/runs?event=workflow_dispatch&status=success&per_page=100`,
    { workflow_runs: [green, { ...green, id: 9, head_branch: PRODUCT.base }] },
  );
  expect(t.github.releaseRuns().map(({ id }) => id)).toEqual([11183537070]);
  const jobs = (names: string[]) => ({
    total_count: names.length,
    jobs: names.map((name) => ({ name, conclusion: 'success' })),
  });
  t.endpoints.set(
    'actions/runs/11213993422/jobs?filter=latest&per_page=100',
    jobs(['checks', 'checks-real-stack (1)']),
  );
  t.endpoints.set(
    'actions/runs/11183537070/jobs?filter=latest&per_page=100',
    jobs(['checks']),
  );
  expect(t.github.covers(11183537070, 11213993422)).toBe(false);
  t.endpoints.set(
    'actions/runs/11183537070/jobs?filter=latest&per_page=100',
    jobs(['checks', 'checks-real-stack (2)']),
  );
  expect(t.github.covers(11183537070, 11213993422)).toBe(true);
});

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

// A batch draft (the product issue 5104): the last member's squash holds the
// draft's tree, and Mergify's title names it after a plus.
test.each([
  ['merge queue: checking #305 + #310 together on main (abc1234)', true],
  ['merge queue: checking #310 + #305 + #301 together on main (abc1234)', true],
  ['merge queue: checking #305 + #3100 together on main (abc1234)', false],
  ['merge queue: checking #305 on main (abc1234), stacked on #310', false],
])('finds the queue attempt of a batch draft titled %s: %s', (title, found) => {
  const { github, endpoints } = fixture();
  endpoints.set(
    `pulls?state=all&base=${PRODUCT.base}&sort=created&direction=desc&per_page=100`,
    [{ ...before, title }],
  );
  if (found)
    expect(github.skipped(commit)).toEqual([
      'browser',
      'visual',
      'accessibility',
      'worker',
      'real-stack',
    ]);
  else expect(github.skipped(commit)).toBeNull();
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
  expect(
    has(
      0,
      JSON.stringify([
        [
          {
            id: 1,
            author_association: 'OWNER',
            body: 'earlier\n' + marker + '\nThe run',
          },
        ],
      ]),
    ),
  ).toBe(true);
  expect(
    has(
      0,
      JSON.stringify([
        [{ id: 1, author_association: 'OWNER', body: 'earlier comments only' }],
      ]),
    ),
  ).toBe(false);
  // A listing that failed says nothing: it is not "no comment".
  expect(has(1, marker)).toBeNull();
  expect(has(0, marker, -5)).toBe(false);
});

test('replay matches only the requested run ID and SHA, prefers finished passing, and never reuses an earlier incident', () => {
  const baseSha = '1'.repeat(40);
  const otherSha = '2'.repeat(40);
  const query = `actions/workflows/main-safety-replay.yml/runs?branch=${PRODUCT.base}&event=workflow_dispatch&per_page=50`;
  const makeRun = (
    id: number,
    titleSha: string,
    forRun: number,
    overrides: Partial<{
      status: string;
      conclusion: string | null;
      created_at: string;
    }> = {},
  ) => ({
    id,
    display_title: `Main CI safety replay at ${titleSha} for ${forRun}`,
    head_sha: head,
    head_branch: PRODUCT.base,
    event: 'workflow_dispatch',
    created_at: '2026-12-19T17:04:27Z',
    status: 'completed',
    conclusion: 'success',
    ...overrides,
  });

  // Only an earlier incident's passing replay at baseSha exists: must NOT match.
  const staleOnly = fixture();
  staleOnly.endpoints.set(query, {
    workflow_runs: [
      makeRun(10514872749, baseSha, 10492562404),
      makeRun(10514872750, otherSha, 10513045853),
    ],
  });
  expect(
    staleOnly.github.replay(
      10513045853,
      baseSha,
      Date.parse('2026-12-19T16:00:00Z'),
    ),
  ).toBeUndefined();

  // Earlier incident passed, current incident failed: returns current incident's failed run.
  const currentFailed = fixture();
  currentFailed.endpoints.set(query, {
    workflow_runs: [
      makeRun(10514872749, baseSha, 10492562404, { conclusion: 'success' }),
      makeRun(10534604606, baseSha, 10513045853, {
        created_at: '2026-12-19T20:15:13Z',
        conclusion: 'failure',
      }),
    ],
  });
  expect(
    currentFailed.github.replay(
      10513045853,
      baseSha,
      Date.parse('2026-12-19T20:15:00Z'),
    )?.id,
  ).toBe(10534604606);

  // Finished passing replay for the current incident is preferred over failed or queued attempts,
  // and excluded (already-consumed) IDs are never reused.
  const mixed = fixture();
  mixed.endpoints.set(query, {
    workflow_runs: [
      makeRun(100, baseSha, 10513045853, {
        created_at: '2026-12-19T20:10:00Z',
        conclusion: 'failure',
      }),
      makeRun(101, baseSha, 10513045853, {
        created_at: '2026-12-19T20:12:00Z',
        conclusion: 'success',
      }),
      makeRun(102, baseSha, 10513045853, {
        created_at: '2026-12-19T20:15:00Z',
        status: 'in_progress',
        conclusion: null,
      }),
    ],
  });
  expect(
    mixed.github.replay(
      10513045853,
      baseSha,
      Date.parse('2026-12-19T20:14:00Z'),
      undefined,
      Date.parse('2026-12-19T16:46:47Z'),
    )?.id,
  ).toBe(101);
  // Once 101 is consumed (excluded), the in-progress run 102 is returned over failed 100.
  expect(
    mixed.github.replay(
      10513045853,
      baseSha,
      Date.parse('2026-12-19T20:09:00Z'),
      [101],
    )?.id,
  ).toBe(102);

  // Invalid run ID or SHA fails closed without calling GitHub.
  expect(
    mixed.github.replay(-1, baseSha, Date.parse('2026-12-19T20:09:00Z')),
  ).toBeUndefined();
  expect(
    mixed.github.replay(
      10513045853,
      'short',
      Date.parse('2026-12-19T20:09:00Z'),
    ),
  ).toBeUndefined();
});

test('outcomes matches specs regardless of key order or superset report, and fails closed on conflicts', () => {
  const { github, endpoints } = fixture();
  endpoints.set('actions/runs/500/jobs?filter=latest&per_page=100', {
    total_count: 1,
    jobs: [{ name: 'replay', id: 600, conclusion: 'success', steps: [] }],
  });
  const specA = {
    suite: 'e2e',
    file: 'apps/web/e2e/local/a.spec.ts',
    project: 'local-webkit',
    test: 'test a',
  };
  const specB = {
    suite: 'e2e',
    file: 'apps/web/e2e/local/b.spec.ts',
    project: 'local-firefox',
    test: 'test b',
  };
  endpoints.set(
    'actions/jobs/600/logs',
    '2026-12-19T17:18:56.0000000Z MAIN_SAFETY_REPLAY ' +
      JSON.stringify([
        {
          test: specA.test,
          project: specA.project,
          file: specA.file,
          suite: specA.suite,
          outcome: 'passed',
        },
        { ...specB, outcome: 'absent' },
      ]),
  );
  // Requesting a subset or reordered keys still reads cleanly.
  expect(github.outcomes(500, [specA])).toEqual(['passed']);
  expect(github.outcomes(500, [specB, specA])).toEqual(['absent', 'passed']);

  // A non-empty report that omits one of the requested specs fails closed.
  endpoints.set(
    'actions/jobs/600/logs',
    '2026-12-19T17:18:56.0000000Z MAIN_SAFETY_REPLAY ' +
      JSON.stringify([{ ...specA, outcome: 'passed' }]),
  );
  expect(github.outcomes(500, [specA, specB])).toBeNull();

  // Conflicting duplicate outcomes fail closed.
  endpoints.set(
    'actions/jobs/600/logs',
    '2026-12-19T17:18:56.0000000Z MAIN_SAFETY_REPLAY ' +
      JSON.stringify([
        { ...specA, outcome: 'passed' },
        { ...specA, outcome: 'failed' },
      ]),
  );
  expect(github.outcomes(500, [specA])).toBeNull();
});

test('touchingLandings uses real git log to find commits changing a spec file in base..head', () => {
  const dir = testTempDir('touching-landings-');
  const git = (...args: string[]) => {
    const res = realRunner('git', [
      '-C',
      dir,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgSign=false',
      ...args,
    ]);
    if (res.code !== 0) throw new Error(res.stderr || res.stdout);
    return res.stdout.trim();
  };
  const commitFiles = (files: Record<string, string>, message: string) => {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    git('add', '-A');
    git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  git('init', '--quiet', '-b', 'main');
  const base = commitFiles(
    {
      'apps/web/e2e/local/a.spec.ts': 'test("a", () => {})\n',
      'apps/web/e2e/local/b.spec.ts': 'test("b", () => {})\n',
      'apps/web/e2e/local/untouched.spec.ts': 'test("u", () => {})\n',
    },
    'base',
  );
  const c1 = commitFiles(
    {
      'apps/web/e2e/local/a.spec.ts':
        'test("a", () => { expect(1).toBe(1) })\n',
    },
    'touch a (#9297)',
  );
  const c2 = commitFiles(
    {
      'apps/web/e2e/local/b.spec.ts':
        'test("b", () => { expect(1).toBe(1) })\n',
      'apps/web/e2e/local/c.spec.ts': 'test("c", () => {})\n',
    },
    'touch b and add c (#9311)',
  );
  const c3 = commitFiles(
    {
      'apps/web/e2e/local/b.spec.ts':
        'test("b", () => { expect(2).toBe(2) })\n',
    },
    'touch b again (#9312)',
  );

  const github = safetyGitHub(realRunner, dir);
  expect(
    github.touchingLandings(base, c3, 'apps/web/e2e/local/a.spec.ts'),
  ).toEqual([c1]);
  expect(
    github.touchingLandings(base, c3, 'apps/web/e2e/local/c.spec.ts'),
  ).toEqual([c2]);
  expect(
    github.touchingLandings(base, c3, 'apps/web/e2e/local/b.spec.ts'),
  ).toEqual([c3, c2]);
  expect(
    github.touchingLandings(base, c3, 'apps/web/e2e/local/untouched.spec.ts'),
  ).toEqual([]);
  // Invalid inputs fail closed.
  expect(
    github.touchingLandings('not-a-sha', c3, 'apps/web/e2e/local/a.spec.ts'),
  ).toBeNull();
  expect(
    github.touchingLandings(base, c3, 'apps/web/e2e/../../secret.spec.ts'),
  ).toBeNull();
});

test.each([
  {
    name: 'a dispatchable workflow',
    result: {
      code: 0,
      stdout:
        'on:\n  workflow_dispatch:\n    inputs:\n      mainSafetyNet: {}\n      real-stack: {}\n',
    },
    expected: true,
  },
  {
    name: 'a workflow with no dispatch',
    result: { code: 0, stdout: 'on:\n  push:\n' },
    expected: false,
  },
  {
    name: 'an unreadable workflow (fails open)',
    result: { code: 128, stdout: '' },
    expected: true,
  },
])(
  'canStartFull reads the base branch CI workflow: $name',
  ({ result, expected }) => {
    const runner = vi.fn<Runner>(() => ({ ...result, stderr: '' }));

    expect(safetyGitHub(runner, 'product').canStartFull()).toBe(expected);
    expect(runner).toHaveBeenCalledOnce();
    expect(runner.mock.calls[0]![0]).toBe('git');
    expect(runner.mock.calls[0]![1]).toEqual([
      '--no-replace-objects',
      '-C',
      'product',
      'show',
      `refs/remotes/origin/${PRODUCT.base}:.github/workflows/${PRODUCT.workflows.ci}`,
    ]);
  },
);

test('a suite a project declares in its project file is read under its own roots only', () => {
  // The example project declares `web-isolated` with the root apps/web/src/.
  const spec = { suite: 'web-isolated', file: 'apps/web/src/a.test.ts' };
  expect(checkedSpec(spec)).toEqual(spec);
  expect(checkedSpec({ ...spec, test: 'renders › the button' })).toEqual({
    ...spec,
    test: 'renders › the button',
  });
  // Its roots are its own: a file under another suite's root is refused.
  expect(
    checkedSpec({ suite: 'web-isolated', file: 'apps/worker/a.test.ts' }),
  ).toBeNull();
  expect(
    checkedSpec({ suite: 'web-isolated', file: 'apps/web/e2e/a.spec.ts' }),
  ).toBeNull();
  // It has no browser projects, so an entry naming one is refused.
  expect(checkedSpec({ ...spec, project: 'chromium' })).toBeNull();
  // A suite no project declares is still unknown.
  expect(
    checkedSpec({ suite: 'web-other', file: 'apps/web/src/a.test.ts' }),
  ).toBeNull();
  // A run-level entry of the declared suite is read as well.
  expect(runLevelEntry({ suite: 'web-isolated', file: RUN_LEVEL })).toEqual({
    suite: 'web-isolated',
    file: RUN_LEVEL,
  });
});

test('a suite the project declares takes its roots from the declaration, with every other path check kept', () => {
  const roots = { ...DEFAULT_SUITE_ROOTS, web: ['apps/web/', 'packages/ui/'] };
  const ui = { suite: 'web', file: 'packages/ui/src/button.test.tsx' };

  // Today's defaults refuse a web test outside apps/web/.
  expect(checkedSpec(ui)).toBeNull();
  expect(checkedSpec(ui, roots)).toEqual(ui);
  expect(
    checkedSpec({ suite: 'web', file: 'apps/web/src/a.test.ts' }, roots),
  ).toEqual({ suite: 'web', file: 'apps/web/src/a.test.ts' });
  // A root names a folder, not a prefix of a sibling's name.
  expect(
    checkedSpec({ suite: 'web', file: 'packages/ui-kit/a.test.ts' }, roots),
  ).toBeNull();
  // Other suites keep their own roots.
  expect(
    checkedSpec({ suite: 'worker', file: 'packages/ui/a.test.ts' }, roots),
  ).toBeNull();
  // The safe-path checks still apply under a declared root.
  for (const file of [
    'packages/ui/../../etc/a.test.ts',
    'packages/ui//a.test.ts',
    'packages/ui/a.ts',
    'packages/ui/$(x).test.ts',
  ])
    expect(checkedSpec({ suite: 'web', file }, roots)).toBeNull();
  expect(
    checkedSpec(
      { suite: 'web', file: 'packages/ui/a.test.ts', project: 'x' },
      roots,
    ),
  ).toBeNull();
});

describe("on GitHub's merge queue, whose merger is whoever queued it (issue 166)", () => {
  onGitHubQueue();

  test("accepts the queue's merge at the requested commit by GitHub's record of the queue, and refuses a merge by hand", () => {
    const landing = {
      ...before,
      number: commit.pull,
      merged_at: completed_at,
      merged_by: { login: 'dev-one' },
      merge_commit_sha: commit.sha,
    };
    for (const byQueue of [true, false]) {
      const { github, endpoints, calls } = fixture((number) =>
        landedPullAnswer(number, commit.sha, byQueue),
      );
      endpoints.set(`pulls/${commit.pull}`, landing);
      expect(github.pull(commit)).toEqual(byQueue ? landing : null);
      expect(calls).toEqual([
        `pulls/${commit.pull}`,
        `graphql pull ${commit.pull}`,
      ]);
    }
  });

  test('refuses a landing when GitHub cannot tell whether the queue merged it', () => {
    const { github, endpoints } = fixture(() => ({
      code: 1,
      stdout: '',
      stderr: 'HTTP 502',
    }));
    endpoints.set(`pulls/${commit.pull}`, {
      ...before,
      number: commit.pull,
      merged_at: completed_at,
      merged_by: { login: 'dev-one' },
      merge_commit_sha: commit.sha,
    });
    expect(github.pull(commit)).toBeNull();
  });
});
