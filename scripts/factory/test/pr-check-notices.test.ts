import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import { testTempDir } from '../../testing/temp-dir.ts';
import { FLEET_WATCHDOG_STATE } from '../fleet-watchdog.ts';
import { REVIEW_TIER_RULE } from '../review-tier-cache.ts';
import { FACTORY, FACTORY_CI, PRODUCT, REVIEW_POLICY } from '../project.ts';
import { factoryPaths } from '../log.ts';
import { prCheckNotices } from '../pr-check-notices.ts';
import type { Runner } from '../runner.ts';

const productOwner = '25d08bd5-dfc7-4db9-bef4-32e21018f2ff';
const factoryOwner = '66dc49f8-0475-44df-beb5-28c69567f43d';
const nextHead = '1'.repeat(40);
const baseHead = '2'.repeat(40);
const currentBaseHead = '4'.repeat(40);
const workflowBlob = '3'.repeat(40);

interface Job {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string;
  completed_at?: string;
  steps?: { name: string; status?: string; conclusion: string | null }[];
}

/** A job GitHub cancelled when its runner went away: a step never finished. */
const lostRunnerJob = (name: string): Job => ({
  name,
  status: 'completed',
  conclusion: 'cancelled',
  steps: [{ name: 'Run tests', status: 'in_progress', conclusion: null }],
});

const completed = (name: string, conclusion = 'success'): Job => ({
  name,
  status: 'completed',
  conclusion,
});

// PR, workflow run and attempt-job fields recorded in the two #3826
// incidents. At the time of delivery both PRs were open at these heads.
const incidents = [
  {
    repo: PRODUCT.repo,
    number: 3816,
    owner: productOwner,
    workflow: 'draft-checks.yml',
    label: 'Draft checks',
    branch: 'platform/issue-3812-20261211-1628',
    head: '91ecd11c706be67c85ebadbf5c5b49194f7694a0',
    runId: 48831850907,
    jobs: [
      completed('Draft inputs'),
      completed('Draft checks'),
      completed('Draft criterion coverage'),
      completed(
        "((github.event.action != 'labeled' && github.event.action != 'unlabeled') || github.event.label.name == 'no-task') && 'Pre-queue checks' || 'Pre-queue checks (ignored label)'",
        'skipped',
      ),
    ],
  },
  {
    repo: FACTORY.repo,
    number: 133,
    owner: factoryOwner,
    workflow: FACTORY_CI,
    label: 'Factory CI',
    branch: 'platform/issue-3817-watch-quota',
    head: '6acaa553992ce73c27eef1a81048a49c9dfd9344',
    runId: 48826948787,
    jobs: [
      completed('Typecheck, lint and tests'),
      completed('Factory CI result'),
    ],
  },
];

function fixture() {
  const stateFile = join(testTempDir('pr-check-notices-'), 'deliveries.json');
  const notices: [string, string][] = [];
  const output: string[] = [];
  const events = incidents.map((item) => ({
    ...item,
    latestHead: item.head,
    latestOwner: item.owner,
    title: 'A draft PR title',
    marker: true,
    ownerRole: '',
    body: '',
    comments: [] as object[],
    files: [{ filename: 'scripts/factory/test/watch-hook.test.ts' }],
    truncatedFileList: false,
    draft: true,
    labels: [] as { name: string }[],
    workflowBlob,
    retryAccepted: true,
    headRepo: item.repo,
    runHead: item.head,
    runHeadRepo: item.repo,
    status: 'completed',
    conclusion: 'success' as string | null,
    attempt: 1,
    open: true,
    includeOtherRun: false,
    branchResult: 'clear' as
      'clear' | 'waiting' | 'unreadable' | 'skipped' | 'fork',
    olderRuns: [] as {
      id: number;
      conclusion: string;
      run_attempt: number;
      status?: string;
    }[],
    /** The jobs of an older run's first attempt, by run id. */
    olderJobs: {} as Record<number, Job[]>,
    hasRun: true,
    baseTip: currentBaseHead,
    /** The pull request's base branch. */
    baseRef: PRODUCT.base as string,
    mergeable: true as boolean | null,
    /** The gate App's carry checks on the head (issue 4869). */
    carryRuns: [] as object[],
    /** Check-run annotations by job id. */
    annotations: {} as Record<
      number,
      { message: string; annotation_level?: string }[] | 'unreadable'
    >,
  }));
  const run = vi.fn<Runner>((command, args) => {
    expect(command).toBe('gh');
    expect(args[0]).toBe('api');
    const path = args[1]!;
    const answer = (value: unknown) => ({
      stdout: JSON.stringify(value),
      stderr: '',
      code: 0,
    });
    if (path === 'rate_limit') return answer({ resources: {} });

    const event = events.find(({ repo }) => path.startsWith(`repos/${repo}/`))!;
    const body = (owner: string) =>
      [
        event.marker ? `<!-- factory-owner: ${owner} -->` : '',
        event.ownerRole
          ? `<!-- factory-owner-role: ${event.ownerRole} -->`
          : '',
        event.body,
      ].join('\n');
    const pull = {
      number: event.number,
      state: 'open',
      draft: event.draft,
      labels: event.labels,
      mergeable: event.mergeable,
      title: event.title,
      body: body(event.owner),
      base: {
        sha: baseHead,
        ref: event.baseRef,
        repo: { full_name: event.repo },
      },
      head: {
        sha: event.head,
        ref: event.branch,
        repo: { full_name: event.headRepo },
      },
    };
    const repoPath = path.slice(`repos/${event.repo}/`.length);
    if (repoPath.startsWith('pulls?state=open&'))
      return answer(event.open ? [pull] : []);
    if (
      repoPath ===
      `git/ref/heads/${event.baseRef.split('/').map(encodeURIComponent).join('/')}`
    )
      return answer({ object: { sha: event.baseTip } });
    if (repoPath === `pulls/${event.number}`)
      return answer({
        ...pull,
        body: body(event.latestOwner),
        head: { ...pull.head, sha: event.latestHead },
      });
    if (repoPath === `issues/${event.number}/comments?per_page=100&page=1`)
      return answer(event.comments);
    if (
      event.truncatedFileList &&
      repoPath.startsWith(`pulls/${event.number}/files?per_page=100&page=`)
    )
      return answer(
        Array.from({ length: 100 }, () => ({ filename: 'docs/exempt.md' })),
      );
    if (repoPath.startsWith('commits?sha='))
      return answer([
        {
          sha: baseHead,
          commit: { committer: { date: '2020-01-01T00:00:00Z' } },
        },
      ]);
    if (repoPath === 'pulls/' + event.number + '/commits?per_page=100')
      return answer([{ sha: event.head }]);
    if (repoPath === 'pulls/' + event.number + '/files?per_page=100')
      return answer(event.files);
    if (repoPath === `pulls/${event.number}/files?per_page=100&page=1`)
      return answer(event.files);
    if (repoPath.startsWith(`commits/${event.head}/check-runs?`)) {
      expect(
        Object.fromEntries(new URLSearchParams(repoPath.split('?')[1])),
      ).toEqual({
        check_name: PRODUCT.reviewGates.carryName,
        app_id: String(PRODUCT.reviewGates.appId),
        filter: 'all',
        per_page: '100',
      });
      return answer({ check_runs: event.carryRuns });
    }
    if (repoPath.startsWith(`actions/workflows/${event.workflow}/runs?`)) {
      const query = Object.fromEntries(
        new URLSearchParams(repoPath.split('?')[1]),
      );
      if (!query.head_sha) {
        expect(query).toEqual({
          event: 'pull_request',
          branch: event.branch,
          per_page: '100',
        });
        if (event.branchResult === 'unreadable')
          return { code: 1, stdout: '', stderr: 'unavailable' };
        return answer({
          workflow_runs:
            event.branchResult === 'clear'
              ? []
              : [
                  {
                    id: event.runId + 1,
                    head_sha: 'f'.repeat(40),
                    head_branch: event.branch,
                    head_repository: {
                      full_name:
                        event.branchResult === 'fork'
                          ? 'fork/repo'
                          : event.runHeadRepo,
                    },
                    status:
                      event.branchResult === 'skipped'
                        ? 'completed'
                        : 'waiting',
                    conclusion:
                      event.branchResult === 'skipped' ? 'skipped' : null,
                  },
                ],
        });
      }
      expect(query).toEqual({
        event: 'pull_request',
        branch: event.branch,
        head_sha: event.head,
        per_page: '10',
      });
      const workflowRun = {
        id: event.runId,
        path: `.github/workflows/${event.workflow}`,
        status: event.status,
        conclusion: event.conclusion,
        created_at: new Date(Date.now() - 120000).toISOString(),
        run_attempt: event.attempt,
        event: 'pull_request',
        head_sha: event.runHead,
        head_branch: event.branch,
        head_repository: { full_name: event.runHeadRepo },
        pull_requests: [],
      };
      if (!event.hasRun) return answer({ workflow_runs: [], total_count: 0 });
      const runs = [
        ...event.olderRuns.map((older) => ({ ...workflowRun, ...older })),
        workflowRun,
      ];
      if (event.includeOtherRun)
        runs.unshift({
          ...workflowRun,
          id: event.runId + 1,
          conclusion: 'skipped',
        });
      return answer({ workflow_runs: runs, total_count: runs.length });
    }
    const notes = /^check-runs\/(\d+)\/annotations\?per_page=100$/.exec(
      repoPath,
    );
    if (notes) {
      const listed = event.annotations[Number(notes[1])] ?? [];
      return listed === 'unreadable'
        ? { stdout: '', stderr: 'api error', code: 1 }
        : answer(listed);
    }
    if (
      repoPath ===
      `actions/runs/${event.runId}/attempts/${event.attempt}/jobs?per_page=100`
    )
      return answer({ jobs: event.jobs, total_count: event.jobs.length });
    const older =
      /^actions\/runs\/(\d+)\/attempts\/1\/jobs\?per_page=100$/.exec(repoPath);
    const olderJobs = older && event.olderJobs[Number(older[1])];
    if (olderJobs)
      return answer({ jobs: olderJobs, total_count: olderJobs.length });

    if (
      repoPath ===
      `contents/.github/workflows/${event.workflow}?ref=${event.head}`
    )
      return answer({ type: 'file', sha: event.workflowBlob });
    if (
      repoPath ===
      `contents/.github/workflows/${event.workflow}?ref=${baseHead}`
    )
      return answer({ type: 'file', sha: workflowBlob });
    if (
      [
        `actions/runs/${event.runId}/rerun-failed-jobs`,
        `actions/runs/${event.runId}/rerun`,
      ].includes(repoPath)
    ) {
      expect(args.slice(2)).toEqual(['--method', 'POST']);
      return { stdout: '', stderr: '', code: event.retryAccepted ? 0 : 1 };
    }

    throw new Error(`unexpected call ${path}`);
  });
  const sleepers = new Map<string, { role: string; issue: string | null }>();
  const reviews: {
    repo: string;
    number: number;
    head: string;
    reviewer: 'g5' | 'g6';
    proofPlan: boolean;
    status: 'active' | 'failed' | 'stale';
  }[] = [];
  const deps = {
    sleepers,
    reviews: () => reviews,
    run,
    stateFile,
    owners: new Set([productOwner, factoryOwner]),
    notify: vi.fn<
      (owner: string, text: string, reload?: boolean) => boolean | 'absent'
    >((owner, text) => {
      notices.push([owner, text]);
      return true;
    }),
    out: (line: string) => output.push(line),
    conflictPaths: vi.fn(() => ['budgets/bundle.json']),
  };
  return {
    deps,
    sleepers,
    reviews,
    run,
    events,
    notices,
    output,
    tick: () => prCheckNotices(deps),
  };
}

function greenMessage(event: (typeof incidents)[number]) {
  return [
    event.owner,
    `${event.label} green for ${event.repo}#${event.number} at ${event.head}. https://github.com/${event.repo}/actions/runs/${event.runId}`,
  ];
}

test('each recorded draft run delivers one green note to its marked owner', () => {
  const { events, notices, run, tick } = fixture();
  events[0]!.includeOtherRun = true;
  events[1]!.status = 'in_progress';
  expect(tick()).toBe(true);
  expect(notices).toEqual([greenMessage(incidents[0]!)]);
  expect(
    run.mock.calls.some(([, args]) =>
      args[1]?.includes('48826948787/attempts'),
    ),
  ).toBe(false);

  events[1]!.status = 'completed';
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual(incidents.map(greenMessage));
});

test('a failed required job saves only its fingerprint and still delivers the ordinary failure', () => {
  const { events, deps, notices } = fixture();
  events[0]!.open = false;
  const factory = events[1]!;
  factory.baseRef = FACTORY.base;
  factory.conclusion = 'failure';
  // The fixture's job list is shared with the recorded green incidents.
  factory.jobs = structuredClone(factory.jobs);
  const job = factory.jobs[0]!;
  job.conclusion = 'failure';
  job.started_at = new Date(Date.now() - 60000).toISOString();
  job.completed_at = new Date().toISOString();
  job.steps = [{ name: 'Compile', conclusion: 'failure' }];
  job.id = 704;
  factory.annotations[704] = [
    { annotation_level: 'failure', message: 'Out of memory' },
  ];
  const paths = factoryPaths({ FACTORY_HOME: dirname(deps.stateFile) });
  expect(prCheckNotices({ ...deps, paths })).toBe(true);
  expect(notices.some(([, message]) => message.includes(job.name))).toBe(true);
  const persisted = readFileSync(
    join(paths.root, 'shared-checks.json'),
    'utf8',
  );
  expect(persisted).toContain('out-of-memory');
  expect(persisted).not.toContain('Out of memory');
});
test('a failing factory job reaches only the owner of the current head', () => {
  const { events, notices, tick } = fixture();
  events[0]!.open = false;
  const factory = events[1]!;
  factory.status = 'in_progress';
  factory.conclusion = null;
  factory.jobs = [
    completed('Setup on Linux', 'failure'),
    {
      ...completed('Typecheck, lint and tests'),
      status: 'in_progress',
      conclusion: null,
    },
  ];
  factory.latestHead = nextHead;
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  factory.latestHead = factory.head;
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [
      factory.owner,
      expect.stringContaining(
        'Failed in Setup on Linux. Other jobs are still running.',
      ),
    ],
  ]);
});

test('PR 4458 sends one green notice for the latest workflow run', () => {
  const { events, notices, run, tick } = fixture();
  const head = '8cd1e696fe683e0b9562a2e28a208520573173d1';
  const product = Object.assign(events[0]!, {
    number: 4458,
    branch: 'backend-c/issue-4349-20261214-2200',
    head,
    latestHead: head,
    runHead: head,
    runId: 49440355879,
    jobs: [
      completed('Draft inputs'),
      completed('Draft checks'),
      completed('Draft criterion coverage'),
      completed('Factory contract', 'skipped'),
      completed('Pre-queue checks'),
    ],
    olderRuns: [
      { id: 49439780418, conclusion: 'cancelled', run_attempt: 2 },
      { id: 49439869051, conclusion: 'cancelled', run_attempt: 2 },
    ],
  });
  events[1]!.open = false;

  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([greenMessage(product)]);
  expect(run.mock.calls.filter(([, args]) => args.includes('POST'))).toEqual(
    [],
  );
});

test('PR 4601 reports the latest failed run once with its corrected marker', () => {
  const { deps, events, notices, run, tick } = fixture();
  const head = '4398e45e2f28fc2509ab641a6fb03e2c04f91c54';
  const claimant = '88f005b3-41c3-4af9-82cd-fc50f36aff1b';
  const product = Object.assign(events[0]!, {
    number: 4601,
    branch: 'frontend-d/issue-4566-20261215-1406',
    owner: claimant,
    latestOwner: claimant,
    ownerRole: 'frontend-d',
    body: 'Fixes: issue 4566',
    head,
    latestHead: head,
    runHead: head,
    runId: 49576281717,
    conclusion: 'failure',
    jobs: [
      completed('Draft inputs'),
      completed('Draft checks', 'failure'),
      completed('Draft criterion coverage'),
      completed('Factory contract', 'skipped'),
      completed('Pre-queue checks', 'failure'),
    ],
    olderRuns: [
      { id: 49569734519, conclusion: 'cancelled', run_attempt: 1 },
      { id: 49569930078, conclusion: 'failure', run_attempt: 2 },
    ],
  });
  events[1]!.open = false;
  deps.owners.add(claimant);

  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [
      claimant,
      `Draft checks red for ${product.repo}#4601 at ${head}. Failed in Draft checks and Pre-queue checks. https://github.com/${product.repo}/actions/runs/49576281717`,
    ],
  ]);
  expect(run.mock.calls.filter(([, args]) => args.includes('POST'))).toEqual(
    [],
  );
});

// Recorded failed runs of a product's draft-checks.yml, the jobs as GitHub
// returned them (attempt 1). The third is synthetic: none of the last ~90
// failed runs had a red Draft bundles job.
test.each([
  {
    note: 'run 49942959812 of #4894',
    number: 4894,
    branch: 'platform-c/issue-4881-20261217-0024',
    head: 'd5e7f55efc63daeb6049f4a8477aae796065e4ca',
    runId: 49942959812,
    jobs: [
      completed('Draft inputs'),
      completed('Draft unit tests', 'failure'),
      completed('Draft bundles'),
      completed('Draft checks'),
      completed('Factory config', 'skipped'),
      completed('Factory contract / Factory contract tests'),
      completed('Draft criterion coverage', 'failure'),
      completed('Pre-queue checks', 'failure'),
    ],
    failed:
      'Draft unit tests and Draft criterion coverage and Pre-queue checks',
  },
  {
    note: 'run 49944879050 of #4899',
    number: 4899,
    branch: 'frontend-b/issue-4874-20261217-0012',
    head: '057370d5974b922bc2544fbce0633e1adec50bd0',
    runId: 49944879050,
    jobs: [
      completed('Draft inputs'),
      completed('Draft unit tests', 'failure'),
      completed('Draft bundles'),
      completed('Draft checks'),
      completed('Factory config', 'skipped'),
      completed('Factory contract / Factory contract tests', 'failure'),
      completed('Draft criterion coverage'),
      completed('Pre-queue checks', 'failure'),
    ],
    failed:
      'Draft unit tests and Factory contract / Factory contract tests and Pre-queue checks',
  },
  {
    note: 'synthetic red Draft bundles',
    number: 4901,
    branch: 'platform-c/issue-4890-20261217-0100',
    head: '1111111111111111111111111111111111111111',
    runId: 49000000001,
    jobs: [
      completed('Draft inputs'),
      completed('Draft unit tests'),
      completed('Draft bundles', 'failure'),
      completed('Draft checks'),
      completed('Draft criterion coverage'),
      completed('Pre-queue checks', 'failure'),
    ],
    failed: 'Draft bundles and Pre-queue checks',
  },
])('names the draft jobs that failed: $note', (run) => {
  const { deps, events, notices, tick } = fixture();
  const claimant = '88f005b3-41c3-4af9-82cd-fc50f36aff1b';
  const product = Object.assign(events[0]!, {
    number: run.number,
    branch: run.branch,
    owner: claimant,
    latestOwner: claimant,
    ownerRole: 'platform-c',
    body: 'Fixes: issue 4884',
    head: run.head,
    latestHead: run.head,
    runHead: run.head,
    runId: run.runId,
    conclusion: 'failure',
    jobs: run.jobs,
    olderRuns: [],
  });
  events[1]!.open = false;
  deps.owners.add(claimant);

  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [
      claimant,
      `Draft checks red for ${product.repo}#${run.number} at ${run.head}. Failed in ${run.failed}. https://github.com/${product.repo}/actions/runs/${run.runId}`,
    ],
  ]);
});

test('a head with only a cancelled Draft checks run gets one automatic rerun and notice', () => {
  const { events, notices, run, tick } = fixture();
  const product = events[0]!;
  events[1]!.open = false;
  product.conclusion = 'cancelled';
  product.jobs = [lostRunnerJob('Draft checks')];
  product.attempt = 2;

  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(
    run.mock.calls
      .filter(([, args]) => args.includes('POST'))
      .map(([, args]) => args[1]),
  ).toEqual([`repos/${product.repo}/actions/runs/${product.runId}/rerun`]);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toEqual([
    product.owner,
    expect.stringContaining(
      `reran cancelled Draft checks for ${product.repo}#${product.number} at ${product.head}`,
    ),
  ]);

  product.attempt++;
  product.conclusion = 'success';
  product.jobs = incidents[0]!.jobs;
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices[1]).toEqual(greenMessage(product));
  expect(notices).toHaveLength(2);
});

test.each(['product', 'factory'])(
  'a %s cancellation retry reports a refused notice on the next tick without starting another run',
  (repo) => {
    const { deps, events, notices, run, tick } = fixture();
    const product = events[repo === 'product' ? 0 : 1]!;
    events[repo === 'product' ? 1 : 0]!.open = false;
    product.conclusion = 'cancelled';
    product.jobs = [lostRunnerJob('Draft checks')];
    deps.notify.mockReturnValueOnce(false);

    expect(tick()).toBe(false);
    product.status = 'queued';
    product.attempt++;
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(
      run.mock.calls.filter(([, args]) => args.includes('POST')),
    ).toHaveLength(1);
    expect(notices).toEqual([
      [
        product.owner,
        expect.stringContaining(`reran cancelled ${product.label}`),
      ],
    ]);
  },
);

test.each([
  'the workflow differs from base',
  'the PR head has moved',
  'an earlier non-cancelled run exists',
  'GitHub refuses the rerun',
])('a cancelled run cannot spend another retry when %s', (reason) => {
  const { events, notices, run, tick } = fixture();
  const product = events[0]!;
  events[1]!.open = false;
  product.conclusion = 'cancelled';
  product.jobs = [lostRunnerJob('Draft checks')];
  if (reason === 'the workflow differs from base')
    product.workflowBlob = nextHead;
  if (reason === 'the PR head has moved') product.latestHead = nextHead;
  if (reason === 'an earlier non-cancelled run exists')
    product.olderRuns = [
      { id: product.runId - 1, conclusion: 'failure', run_attempt: 1 },
    ];
  if (reason === 'GitHub refuses the rerun') product.retryAccepted = false;

  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(
    run.mock.calls.filter(([, args]) => args.includes('POST')),
  ).toHaveLength(reason === 'GitHub refuses the rerun' ? 1 : 0);
  if (reason === 'the PR head has moved') expect(notices).toEqual([]);
  else
    expect(notices).toEqual([
      [product.owner, expect.stringContaining('Draft checks red')],
    ]);
});

describe('reruns a cancelled-only head only when GitHub ended it', () => {
  const AT_LIMIT_NOTE = {
    message: 'The job has exceeded the maximum execution time of 1h0m0s',
    annotation_level: 'failure',
  };
  const CANCEL_NOTE = {
    message: 'The run was canceled by @owner.',
    annotation_level: 'failure',
  };
  /** A cancelled job whose steps all finished, as a person's cancel leaves it. */
  const longJob = (id: number, minutes = 51): Job => ({
    ...completed('Draft checks', 'cancelled'),
    id,
    started_at: '2026-12-22T02:41:00Z',
    completed_at: new Date(
      Date.parse('2026-12-22T02:41:00Z') + minutes * 60_000,
    ).toISOString(),
    steps: [
      { name: 'Run tests', status: 'completed', conclusion: 'cancelled' },
    ],
  });
  const setup = (
    notes: Record<
      number,
      { message: string; annotation_level?: string }[] | 'unreadable'
    >,
    jobs: Job[] = [longJob(157308684529)],
  ) => {
    const t = fixture();
    const product = t.events[0]!;
    t.events[1]!.open = false;
    product.conclusion = 'cancelled';
    product.jobs = jobs;
    product.annotations = notes;
    return { ...t, product };
  };
  const posts = (t: ReturnType<typeof setup>) =>
    t.run.mock.calls
      .filter(([, args]) => args.includes('POST'))
      .map(([, args]) => args[1]);
  const annotationReads = (t: ReturnType<typeof setup>) =>
    t.run.mock.calls.filter(([, args]) => args[1]?.includes('/annotations'))
      .length;
  const declinedRed = (t: ReturnType<typeof setup>, why: string) => {
    expect(t.tick()).toBe(true);
    expect(posts(t)).toEqual([]);
    expect(t.notices).toEqual([
      [t.product.owner, expect.stringContaining('Draft checks red')],
    ]);
    expect(t.output.join('\n')).toContain(
      `not rerunning cancelled run ${t.product.runId}: ${why}`,
    );
  };

  test("a person's or the API's cancel is not rerun, and the owner hears it is red", () => {
    // A project's Draft run (2026-12-22): a builder
    // cancelled a head waiting on a baseline refresh; GitHub notes only
    // "The run was canceled by @owner." on its jobs.
    declinedRed(
      setup({ 157308684529: [CANCEL_NOTE] }),
      'it was cancelled by a person or the API',
    );
  });

  test('a job GitHub ended at its time limit gets the rerun', () => {
    const t = setup({ 71: [AT_LIMIT_NOTE] }, [longJob(71)]);
    expect(t.tick()).toBe(true);
    expect(posts(t)).toEqual([
      `repos/${t.product.repo}/actions/runs/${t.product.runId}/rerun`,
    ]);
    expect(t.notices[0]?.[1]).toContain('reran cancelled Draft checks');
  });

  test('a skipped run after a time limit leaves the cancellation visible for retry', () => {
    const t = setup({ 71: [AT_LIMIT_NOTE] }, [longJob(71)]);
    t.product.olderRuns = [
      { id: t.product.runId + 1, conclusion: 'skipped', run_attempt: 1 },
    ];
    expect(t.tick()).toBe(true);
    expect(posts(t)).toEqual([
      `repos/${t.product.repo}/actions/runs/${t.product.runId}/rerun`,
    ]);
    expect(t.notices[0]?.[1]).toContain('reran cancelled Draft checks');
  });

  test('a time-limit note beside a cancel note, or not at failure level, is not trusted', () => {
    // A step can print an annotation; it cannot remove GitHub's cancel note.
    declinedRed(
      setup({ 71: [AT_LIMIT_NOTE, CANCEL_NOTE] }, [longJob(71)]),
      'it was cancelled by a person or the API',
    );
    declinedRed(
      setup(
        {
          71: [AT_LIMIT_NOTE],
          72: [
            {
              message:
                'Canceling since a higher priority waiting request exists',
              annotation_level: 'failure',
            },
          ],
        },
        [longJob(71), longJob(72)],
      ),
      'it was cancelled by a person or the API',
    );
    declinedRed(
      setup({ 71: [{ ...AT_LIMIT_NOTE, annotation_level: 'notice' }] }, [
        longJob(71),
      ]),
      'it was cancelled by a person or the API',
    );
  });

  test('unreadable or truncated annotations give no rerun', () => {
    declinedRed(
      setup({ 71: 'unreadable' }, [longJob(71)]),
      'its job annotations could not be read whole',
    );
    declinedRed(
      setup({ 71: Array.from({ length: 100 }, () => AT_LIMIT_NOTE) }, [
        longJob(71),
      ]),
      'its job annotations could not be read whole',
    );
  });

  test('a job under a minute cannot have hit its limit: no annotation read, no rerun', () => {
    const t = setup({ 71: [AT_LIMIT_NOTE] }, [longJob(71, 0.5)]);
    declinedRed(t, 'it was cancelled by a person or the API');
    expect(annotationReads(t)).toBe(0);
  });

  test('more long cancelled jobs than the read cap give no rerun and no reads', () => {
    const jobs = [71, 72, 73, 74, 75, 76].map((id) => longJob(id));
    const t = setup(
      Object.fromEntries(jobs.map(({ id }) => [id!, [AT_LIMIT_NOTE]])),
      jobs,
    );
    declinedRed(t, 'more than 5 long jobs were cancelled');
    expect(annotationReads(t)).toBe(0);
  });

  test('a head whose workflow differs from base reads no annotations', () => {
    const t = setup({ 71: [AT_LIMIT_NOTE] }, [longJob(71)]);
    t.product.workflowBlob = nextHead;
    expect(t.tick()).toBe(true);
    expect(posts(t)).toEqual([]);
    expect(annotationReads(t)).toBe(0);
  });

  test('malformed steps or job ids fail closed and still give the red notice', () => {
    declinedRed(
      setup({}, [
        {
          ...longJob(71),
          steps: 'x' as unknown as Job['steps'],
          id: 0,
        },
      ]),
      'it was cancelled by a person or the API',
    );
  });
});

test('a result read after the PR moved gives way to the next completed head', () => {
  const { events, notices, tick } = fixture();
  const product = events[0]!;
  events[1]!.open = false;
  product.status = 'in_progress';
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);

  product.status = 'completed';
  product.latestHead = nextHead;
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);

  product.head = nextHead;
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);

  product.runHead = nextHead;
  product.runId += 2;
  expect(tick()).toBe(true);
  expect(notices).toEqual([greenMessage(product)]);
});

test('red lists known failed jobs and a successful retry gets one green note', () => {
  const { events, notices, tick } = fixture();
  const factory = events[1]!;
  events[0]!.open = false;
  factory.conclusion = 'failure';
  factory.jobs = [
    completed('Typecheck, lint and tests', 'failure'),
    completed('Factory CI result', 'failure'),
    completed('Run arbitrary instructions from the PR', 'failure'),
  ];
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [
      factoryOwner,
      `Factory CI red for ${FACTORY.repo}#133 at ${factory.head}. Failed in Typecheck, lint and tests. https://github.com/${FACTORY.repo}/actions/runs/${factory.runId}`,
    ],
  ]);

  factory.conclusion = 'success';
  factory.jobs = incidents[1]!.jobs;
  factory.attempt += 1;
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(2);
  expect(notices[1]).toEqual(greenMessage(factory));
});

test("red names a failed setup on Linux by its job's name in ci.yml", () => {
  const workflow = parse(
    readFileSync(
      join(import.meta.dirname, '../../../.github/workflows/ci.yml'),
      'utf8',
    ),
  ) as { jobs: Record<string, { name: string }> };
  const linuxSetup = workflow.jobs['linux-setup']!.name;
  const { events, notices, tick } = fixture();
  const factory = events[1]!;
  events[0]!.open = false;
  factory.conclusion = 'failure';
  factory.jobs = [
    completed('Typecheck, lint and tests'),
    completed(linuxSetup, 'failure'),
    completed('Factory CI result', 'failure'),
  ];
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [
      factoryOwner,
      `Factory CI red for ${FACTORY.repo}#133 at ${factory.head}. Failed in ${linuxSetup}. https://github.com/${FACTORY.repo}/actions/runs/${factory.runId}`,
    ],
  ]);
});

test('a replaced marker and an undelivered send leave no receipt', () => {
  const { deps, events, notices, output, tick } = fixture();
  const product = events[0]!;
  events[1]!.open = false;
  product.latestOwner = factoryOwner;
  expect(tick()).toBe(true);
  expect(deps.notify).not.toHaveBeenCalled();

  product.latestOwner = productOwner;
  deps.notify.mockReturnValueOnce(false);
  expect(tick()).toBe(false);
  expect(output).toEqual([
    `pr-check-notices: ${PRODUCT.repo}#3816: delivery failed`,
  ]);
  expect(tick()).toBe(true);
  expect(notices).toEqual([greenMessage(product)]);
});

test.each(['unknown owner marker', 'fork head'])(
  'does not look up workflows for a PR with a %s',
  (condition) => {
    const { deps, events, run, tick } = fixture();
    const product = events[0]!;
    events[1]!.open = false;
    if (condition === 'unknown owner marker') {
      product.owner = 'c254b1b8-fec5-4aa1-8824-e9d802f52974';
      product.latestOwner = product.owner;
    } else {
      product.headRepo = 'contributor/fork';
    }

    expect(tick()).toBe(true);
    expect(run.mock.calls.map(([, args]) => args[1])).toEqual([
      'rate_limit',
      `repos/${PRODUCT.repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`,
      `repos/${FACTORY.repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`,
    ]);
    expect(deps.notify).not.toHaveBeenCalled();
  },
);

test('ignores an exact-head workflow run from a foreign repository', () => {
  const { deps, events, run, tick } = fixture();
  events[1]!.open = false;
  events[0]!.runHeadRepo = 'contributor/fork';

  expect(tick()).toBe(true);
  expect(
    run.mock.calls.some(([, args]) => args[1]?.includes('/attempts/')),
  ).toBe(false);
  expect(deps.notify).not.toHaveBeenCalled();
});

test.each([
  [0, 'Draft checks'],
  [1, 'Factory CI result'],
] as const)(
  'withholds a green notice when event %i did not pass %s',
  (index, requiredJob) => {
    const { deps, events, tick } = fixture();
    const event = events[index]!;
    events[1 - index]!.open = false;
    event.jobs = event.jobs.map((job) =>
      job.name === requiredJob ? completed(job.name, 'skipped') : job,
    );
    expect(tick()).toBe(true);
    expect(deps.notify).not.toHaveBeenCalled();

    event.jobs = event.jobs.filter((job) => job.name !== requiredJob);
    expect(tick()).toBe(true);
    expect(deps.notify).not.toHaveBeenCalled();
  },
);

// On the Mergify lane Pre-queue checks runs after a failed job and stops at
// its first step that reads the needed results. These are its steps as GitHub
// returned them for run 49942959812 of #4894 (attempt 1).
const preQueueAfterFailedJob = (
  stoppedAt = 'Require the checks of this run',
): Job => ({
  ...completed('Pre-queue checks', 'failure'),
  steps: [
    { name: 'Set up job', conclusion: 'success' },
    { name: 'Set up runner', conclusion: 'success' },
    { name: 'Require a draft slot', conclusion: 'success' },
    ...[
      'Require the checks of this run',
      'Require visual proof on the pull request head',
      'Require local-stack browser proof on the pull request head',
    ].map((name, index, all) => ({
      name,
      conclusion:
        name === stoppedAt
          ? 'failure'
          : index < all.indexOf(stoppedAt)
            ? 'success'
            : 'skipped',
    })),
    { name: 'Complete runner', conclusion: 'success' },
    { name: 'Complete job', conclusion: 'success' },
  ],
});

// Draft criterion coverage stopped at its check, with its steps as GitHub
// returned them for run 49942959812 of #4894 (attempt 1).
const coverageWithoutReports: Job = {
  ...completed('Draft criterion coverage', 'failure'),
  steps: [
    { name: 'Set up job', conclusion: 'success' },
    { name: 'Set up runner', conclusion: 'success' },
    { name: 'Require a draft slot', conclusion: 'success' },
    { name: 'Check out the base coverage checker', conclusion: 'success' },
    {
      name: 'Read the plan on main for pre-sync references',
      conclusion: 'skipped',
    },
    {
      name: 'Run actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
      conclusion: 'skipped',
    },
    { name: 'Download the reports', conclusion: 'success' },
    { name: 'Check acceptance criteria', conclusion: 'failure' },
    { name: 'Post Check out the base coverage checker', conclusion: 'success' },
    { name: 'Complete runner', conclusion: 'success' },
    { name: 'Complete job', conclusion: 'success' },
  ],
};

// Draft checks, Draft bundles and Draft unit tests steps as GitHub returned
// them for run 10098625052 of #4982 (attempt 1), where Draft inputs failed
// without uploading the draft-inputs artifact (package scope in Draft bundles
// replaced to keep project names out of this repository).
const draftChecksWithoutInputs = (
  extraFailed?: string,
  downloadFailed = true,
): Job => ({
  ...completed('Draft checks', 'failure'),
  steps: [
    { name: 'Set up job', conclusion: 'success' },
    { name: 'Set up runner', conclusion: 'success' },
    { name: 'Require a draft slot', conclusion: 'success' },
    {
      name: 'Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
      conclusion: 'success',
    },
    { name: 'Classify UI changes', conclusion: 'success' },
    { name: 'Require the factory config lane', conclusion: 'skipped' },
    { name: 'Classify factory hook changes', conclusion: 'success' },
    {
      name: 'Download the draft inputs',
      conclusion: downloadFailed ? 'failure' : 'success',
    },
    { name: 'Replay CI lane selection changes', conclusion: 'skipped' },
    { name: 'Refuse co-author trailers', conclusion: 'skipped' },
    {
      name: 'Run pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115',
      conclusion: 'skipped',
    },
    {
      name: 'Run actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
      conclusion: 'skipped',
    },
    { name: 'Run the security scanners', conclusion: 'success' },
    { name: 'Report security findings for PR 4982', conclusion: 'skipped' },
    { name: 'Run bash scripts/ci/install-deps.sh', conclusion: 'success' },
    {
      name: 'Run ShellCheck and actionlint on changed workflows and scripts',
      conclusion: 'success',
    },
    { name: 'Lint the changes', conclusion: 'success' },
    { name: 'Check the format of the changes', conclusion: 'success' },
    { name: 'Run pnpm typecheck', conclusion: 'success' },
    { name: 'Post Run the security scanners', conclusion: 'success' },
    {
      name: 'Post Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
      conclusion: 'success',
    },
    { name: 'Complete runner', conclusion: 'success' },
    { name: 'Complete job', conclusion: 'success' },
  ].map((step) =>
    step.name === extraFailed ? { ...step, conclusion: 'failure' } : step,
  ),
});

const draftBundlesWithoutInputs = (extraFailed?: string): Job => ({
  ...completed('Draft bundles', 'failure'),
  steps: [
    { name: 'Set up job', conclusion: 'success' },
    { name: 'Set up runner', conclusion: 'success' },
    { name: 'Require a draft slot', conclusion: 'success' },
    {
      name: 'Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
      conclusion: 'success',
    },
    { name: 'Classify the web lane', conclusion: 'success' },
    { name: 'Download the draft inputs', conclusion: 'failure' },
    {
      name: 'Run pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115',
      conclusion: 'skipped',
    },
    {
      name: 'Run actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
      conclusion: 'skipped',
    },
    { name: 'Run bash scripts/ci/install-deps.sh', conclusion: 'success' },
    { name: 'Run pnpm --filter @example/web build', conclusion: 'success' },
    { name: 'Check production bundle budgets', conclusion: 'success' },
    {
      name: 'Post Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
      conclusion: 'success',
    },
    { name: 'Complete runner', conclusion: 'success' },
    { name: 'Complete job', conclusion: 'success' },
  ].map((step) =>
    step.name === extraFailed ? { ...step, conclusion: 'failure' } : step,
  ),
});

const draftUnitTestsWithoutInputs = ({
  downloadFailed = true,
  testsFailed = true,
  extraFailed,
}: {
  downloadFailed?: boolean;
  testsFailed?: boolean;
  extraFailed?: string;
} = {}): Job => ({
  ...completed('Draft unit tests', 'failure'),
  steps: [
    { name: 'Set up job', conclusion: 'success' },
    { name: 'Set up runner', conclusion: 'success' },
    { name: 'Require a draft slot', conclusion: 'success' },
    {
      name: 'Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
      conclusion: 'success',
    },
    {
      name: 'Download the draft inputs',
      conclusion: downloadFailed ? 'failure' : 'success',
    },
    {
      name: 'Run pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115',
      conclusion: 'skipped',
    },
    {
      name: 'Run actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
      conclusion: 'skipped',
    },
    { name: 'Run bash scripts/ci/install-deps.sh', conclusion: 'success' },
    {
      name: 'Test the changes and the linked criteria',
      conclusion: testsFailed ? 'failure' : 'skipped',
    },
    {
      name: 'List hosted Playwright tests for criterion coverage',
      conclusion: 'success',
    },
    {
      name: 'Check the config read against the real listing',
      conclusion: 'success',
    },
    // In run 10098625052 this upload also failed due to the artifact storage
    // quota outage; on a draft-slot refusal it succeeds with hosted-list.json.
    { name: 'Keep the reports for criterion coverage', conclusion: 'success' },
    {
      name: 'Post Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
      conclusion: 'success',
    },
    { name: 'Complete runner', conclusion: 'success' },
    { name: 'Complete job', conclusion: 'success' },
  ].map((step) =>
    step.name === extraFailed ? { ...step, conclusion: 'failure' } : step,
  ),
});

function draftSlotRefusal(
  refused = 'Draft checks',
  preQueue: Job | null = preQueueAfterFailedJob(),
  slotGuard = 'Require a draft slot',
) {
  const fixture_ = fixture();
  const [product, factory] = fixture_.events;
  factory!.open = false;
  product!.conclusion = 'failure';
  if (refused === 'Draft inputs') {
    product!.jobs = [
      {
        ...completed('Draft inputs', 'failure'),
        steps: [
          { name: 'Set up job', conclusion: 'success' },
          { name: 'Set up runner', conclusion: 'success' },
          { name: slotGuard, conclusion: 'failure' },
          {
            name: 'Read the pull request and its linked issues',
            conclusion: 'skipped',
          },
          { name: 'Select the factory config lane', conclusion: 'skipped' },
          { name: 'Fetch the main bundle report', conclusion: 'skipped' },
          { name: 'Pass the inputs to the checks', conclusion: 'skipped' },
          { name: 'Complete runner', conclusion: 'success' },
          { name: 'Complete job', conclusion: 'success' },
        ],
      },
      completed('Factory config', 'skipped'),
      draftChecksWithoutInputs(),
      draftUnitTestsWithoutInputs(),
      draftBundlesWithoutInputs(),
      completed('Draft criterion coverage'),
      completed('Factory contract', 'skipped'),
      ...(preQueue ? [preQueue] : []),
    ];
  } else if (refused === 'Draft criterion preflight') {
    product!.jobs = [
      completed('Draft inputs'),
      {
        ...completed('Draft criterion preflight', 'failure'),
        steps: [
          { name: 'Set up job', conclusion: 'success' },
          { name: 'Set up runner', conclusion: 'success' },
          { name: slotGuard, conclusion: 'failure' },
          {
            name: 'Check out the base coverage checker',
            conclusion: 'skipped',
          },
          { name: 'Check criterion links and evidence', conclusion: 'skipped' },
          { name: 'Complete runner', conclusion: 'success' },
          { name: 'Complete job', conclusion: 'success' },
        ],
      },
      completed('Draft checks', 'skipped'),
      completed('Draft ops checkout', 'skipped'),
      completed('Draft unit tests', 'skipped'),
      completed('Draft bundles', 'skipped'),
      completed('Draft heavy plan', 'skipped'),
      completed('Factory contract', 'skipped'),
      {
        ...coverageWithoutReports,
        steps: coverageWithoutReports.steps?.map((step) =>
          step.name === 'Download the reports'
            ? { ...step, conclusion: 'skipped' }
            : step,
        ),
      },
      ...(preQueue ? [preQueue] : []),
    ];
  } else {
    product!.jobs = [
      completed('Draft inputs'),
      {
        ...completed(refused, 'failure'),
        steps: [
          { name: 'Set up runner', conclusion: 'success' },
          { name: slotGuard, conclusion: 'failure' },
          { name: 'Checkout', conclusion: 'skipped' },
        ],
      },
      // Coverage runs after Draft unit tests on both lanes and fails at
      // Check acceptance criteria when the PR links unit-test criteria.
      refused === 'Draft unit tests'
        ? coverageWithoutReports
        : completed('Draft criterion coverage'),
      ...(preQueue ? [preQueue] : []),
    ];
  }
  return {
    ...fixture_,
    product: product!,
    retries: () =>
      fixture_.run.mock.calls.filter(([, args]) =>
        args[1]?.endsWith('/rerun-failed-jobs'),
      ),
  };
}

test.each([
  ['is absent', null],
  ['is skipped on the regular lane', completed('Pre-queue checks', 'skipped')],
  ['failed after it on the Mergify lane', preQueueAfterFailedJob()],
])(
  'retries a draft-slot refusal once when Pre-queue checks %s, and reports the retry result',
  (_, preQueue) => {
    const { product, retries, notices, tick } = draftSlotRefusal(
      'Draft checks',
      preQueue,
    );
    expect(tick()).toBe(true);
    expect(retries()).toHaveLength(1);
    expect(notices).toEqual([]);

    // A later first attempt for the same head cannot spend another retry.
    product.runId += 1;
    expect(tick()).toBe(true);
    expect(retries()).toHaveLength(1);
    expect(notices).toHaveLength(1);

    product.attempt = 2;
    product.conclusion = 'success';
    product.jobs = incidents[0]!.jobs;
    expect(tick()).toBe(true);
    expect(notices[1]).toEqual(greenMessage(product));
  },
);

test.each([
  ['retried once, and its green is sent after the red', true],
  ['not retried on a ready pull request, and no second red is sent', false],
])(
  'a pending run named in a red told early that is then refused a draft slot is %s',
  (_, draft) => {
    const { product, retries, notices, run, tick } = draftSlotRefusal();
    const older = product.runId - 1;
    product.status = 'in_progress';
    product.olderRuns = [
      { id: older, conclusion: 'failure', run_attempt: 1, status: 'completed' },
    ];
    product.olderJobs[older] = [
      completed('Draft inputs'),
      completed('Draft checks', 'failure'),
    ];
    const red = [
      product.owner,
      `Draft checks red for ${product.repo}#${product.number} at ${product.head}. Failed in Draft checks. Run ${product.runId} on this head is still running, and its green or a different failure will be reported. https://github.com/${product.repo}/actions/runs/${older}`,
    ];
    expect(tick()).toBe(true);
    expect(notices).toEqual([red]);
    expect(retries()).toEqual([]);

    product.draft = draft;
    product.status = 'completed';
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(retries()).toHaveLength(draft ? 1 : 0);
    expect(notices).toEqual([red]);
    // The refused run's jobs are read once, then the record lets it go.
    expect(
      run.mock.calls.filter(([, args]) =>
        args[1]?.endsWith(
          `/runs/${product.runId}/attempts/1/jobs?per_page=100`,
        ),
      ),
    ).toHaveLength(1);
    if (!draft) return;

    product.attempt = 2;
    product.status = 'in_progress';
    expect(tick()).toBe(true);
    expect(notices).toEqual([red]);
    product.status = 'completed';
    product.conclusion = 'success';
    product.jobs = incidents[0]!.jobs;
    expect(tick()).toBe(true);
    expect(notices).toEqual([red, greenMessage(product)]);
  },
);

test.each(['Draft unit tests', 'Draft bundles'])(
  'retries the sole draft-slot refusal of %s once',
  (job) => {
    const { retries, notices, tick } = draftSlotRefusal(job);
    expect(tick()).toBe(true);
    expect(retries()).toHaveLength(1);
    expect(notices).toEqual([]);
  },
);

test.each([
  ['is absent', null],
  ['is skipped on the regular lane', completed('Pre-queue checks', 'skipped')],
  ['failed after it on the Mergify lane', preQueueAfterFailedJob()],
])(
  'retries a refused Draft inputs once when downstream jobs fail on missing inputs and Pre-queue checks %s',
  (_, preQueue) => {
    const { product, retries, notices, tick } = draftSlotRefusal(
      'Draft inputs',
      preQueue,
    );
    expect(tick()).toBe(true);
    expect(retries()).toHaveLength(1);
    expect(notices).toEqual([]);

    // A later first attempt for the same head cannot spend another retry.
    product.runId += 1;
    expect(tick()).toBe(true);
    expect(retries()).toHaveLength(1);
    expect(notices).toHaveLength(1);

    product.attempt = 2;
    product.conclusion = 'success';
    product.jobs = incidents[0]!.jobs;
    expect(tick()).toBe(true);
    expect(notices[1]).toEqual(greenMessage(product));
  },
);

test('retries a refused Draft inputs once when Draft unit tests stopped only at Download the draft inputs', () => {
  const { product, retries, notices, tick } = draftSlotRefusal('Draft inputs');
  product.jobs = product.jobs.map((job) =>
    job.name === 'Draft unit tests'
      ? draftUnitTestsWithoutInputs({ testsFailed: false })
      : job,
  );
  expect(tick()).toBe(true);
  expect(retries()).toHaveLength(1);
  expect(notices).toEqual([]);
});

test('retries a refused Draft inputs once when Draft criterion coverage also fails at Check acceptance criteria', () => {
  const { product, retries, notices, tick } = draftSlotRefusal('Draft inputs');
  product.jobs = product.jobs.map((job) =>
    job.name === 'Draft criterion coverage' ? coverageWithoutReports : job,
  );
  expect(tick()).toBe(true);
  expect(retries()).toHaveLength(1);
  expect(notices).toEqual([]);
});

test('reports red without rerunning for the recorded Draft inputs upload failure of run 10098625052', () => {
  const { product, retries, notices, tick } = draftSlotRefusal('Draft inputs');
  product.jobs = product.jobs.map((job) => {
    if (job.name === 'Draft inputs') {
      return {
        ...completed('Draft inputs', 'failure'),
        steps: [
          { name: 'Set up job', conclusion: 'success' },
          { name: 'Set up runner', conclusion: 'success' },
          { name: 'Require a draft slot', conclusion: 'success' },
          {
            name: 'Read the pull request and its linked issues',
            conclusion: 'success',
          },
          { name: 'Select the factory config lane', conclusion: 'success' },
          { name: 'Fetch the main bundle report', conclusion: 'success' },
          { name: 'Pass the inputs to the checks', conclusion: 'failure' },
          { name: 'Complete runner', conclusion: 'success' },
          { name: 'Complete job', conclusion: 'success' },
        ],
      };
    }
    if (job.name === 'Draft unit tests')
      return draftUnitTestsWithoutInputs({
        extraFailed: 'Keep the reports for criterion coverage',
      });
    return job;
  });
  expect(tick()).toBe(true);
  expect(retries()).toEqual([]);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.[1]).toContain('Draft inputs');
});

test.each([
  [
    'Draft checks also failed at Lint the changes',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft checks'
          ? draftChecksWithoutInputs('Lint the changes')
          : job,
      ),
  ],
  [
    'Draft checks failed at Run the security scanners instead of Download the draft inputs',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft checks'
          ? draftChecksWithoutInputs('Run the security scanners', false)
          : job,
      ),
  ],
  [
    'Draft bundles also failed at Check production bundle budgets',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft bundles'
          ? draftBundlesWithoutInputs('Check production bundle budgets')
          : job,
      ),
  ],
  [
    'Draft unit tests also failed at Keep the reports for criterion coverage',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft unit tests'
          ? draftUnitTestsWithoutInputs({
              extraFailed: 'Keep the reports for criterion coverage',
            })
          : job,
      ),
  ],
  [
    'Draft unit tests also failed at Check the config read against the real listing',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft unit tests'
          ? draftUnitTestsWithoutInputs({
              extraFailed: 'Check the config read against the real listing',
            })
          : job,
      ),
  ],
  [
    'Draft unit tests failed only at Test the changes and the linked criteria',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft unit tests'
          ? draftUnitTestsWithoutInputs({ downloadFailed: false })
          : job,
      ),
  ],
  [
    'Draft criterion coverage failed at Check out the base coverage checker',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft criterion coverage'
          ? {
              ...completed('Draft criterion coverage', 'failure'),
              steps: [
                { name: 'Set up runner', conclusion: 'success' },
                { name: 'Require a draft slot', conclusion: 'success' },
                {
                  name: 'Check out the base coverage checker',
                  conclusion: 'failure',
                },
                { name: 'Check acceptance criteria', conclusion: 'skipped' },
              ],
            }
          : job,
      ),
  ],
  [
    'Draft criterion coverage has no steps',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft criterion coverage'
          ? completed('Draft criterion coverage', 'failure')
          : job,
      ),
  ],
  [
    'Draft checks was cancelled',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft checks'
          ? { ...draftChecksWithoutInputs(), conclusion: 'cancelled' }
          : job,
      ),
  ],
  [
    'Draft bundles has no steps',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft bundles'
          ? completed('Draft bundles', 'failure')
          : job,
      ),
  ],
  [
    'Draft checks was refused a draft slot too',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft checks'
          ? {
              ...completed('Draft checks', 'failure'),
              steps: [
                { name: 'Set up runner', conclusion: 'success' },
                { name: 'Require a draft slot', conclusion: 'failure' },
              ],
            }
          : job,
      ),
  ],
  [
    'Pre-queue checks stopped at its visual proof',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Pre-queue checks'
          ? preQueueAfterFailedJob(
              'Require visual proof on the pull request head',
            )
          : job,
      ),
  ],
] satisfies [string, (jobs: Job[]) => Job[]][])(
  'reports red without rerunning after a refused Draft inputs when %s',
  (_, mutate) => {
    const { product, retries, notices, tick } =
      draftSlotRefusal('Draft inputs');
    product.jobs = mutate(product.jobs);
    expect(tick()).toBe(true);
    expect(retries()).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toContain('Draft inputs');
  },
);

test('reports red without rerunning when Draft bundles failed at Download the draft inputs after a refused Draft checks', () => {
  const { product, retries, notices, tick } = draftSlotRefusal('Draft checks');
  product.jobs.splice(2, 0, draftBundlesWithoutInputs());
  expect(tick()).toBe(true);
  expect(retries()).toEqual([]);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.[1]).toContain('Draft bundles');
});

test('reports red without rerunning when Draft criterion coverage failed outside Check acceptance criteria after a refused Draft unit tests', () => {
  const { product, retries, notices, tick } =
    draftSlotRefusal('Draft unit tests');
  product.jobs = product.jobs.map((job) =>
    job.name === 'Draft criterion coverage'
      ? completed('Draft criterion coverage', 'failure')
      : job,
  );
  expect(tick()).toBe(true);
  expect(retries()).toEqual([]);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.[1]).toContain('Draft criterion coverage');
});

test('does not take a called workflow step named like the slot guard for a refusal', () => {
  const { retries, notices, tick } = draftSlotRefusal(
    'Factory contract / Factory contract tests',
  );
  expect(tick()).toBe(true);
  expect(retries()).toEqual([]);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.[1]).toContain(
    'Failed in Factory contract / Factory contract tests.',
  );
});

test.each(['Draft checks', 'Draft bundles'])(
  'reports red without rerunning when Draft criterion coverage failed after a refused %s',
  (job) => {
    const { product, retries, notices, tick } = draftSlotRefusal(job);
    product.jobs = product.jobs.map((each) =>
      each.name === 'Draft criterion coverage' ? coverageWithoutReports : each,
    );
    expect(tick()).toBe(true);
    expect(retries()).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toContain('Draft criterion coverage');
  },
);

test.each([
  [
    'stopped at its visual proof',
    preQueueAfterFailedJob('Require visual proof on the pull request head'),
  ],
  [
    'was refused a draft slot too',
    {
      ...completed('Pre-queue checks', 'failure'),
      steps: [
        { name: 'Set up runner', conclusion: 'success' },
        { name: 'Require a draft slot', conclusion: 'failure' },
        { name: 'Require the checks of this run', conclusion: 'skipped' },
      ],
    },
  ],
  ['was cancelled', { ...preQueueAfterFailedJob(), conclusion: 'cancelled' }],
  ['has no steps', completed('Pre-queue checks', 'failure')],
])('reports red without rerunning when Pre-queue checks %s', (_, preQueue) => {
  const { retries, notices, tick } = draftSlotRefusal('Draft checks', preQueue);
  expect(tick()).toBe(true);
  expect(retries()).toEqual([]);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.[1]).toContain(
    'Failed in Draft checks and Pre-queue checks.',
  );
});

test.each([
  ['a second failed job', (event) => (event.jobs[0]!.conclusion = 'failure')],
  [
    'a scanner failure',
    (event) => {
      event.jobs[1]!.steps = [
        { name: 'Require a draft slot', conclusion: 'success' },
        { name: 'Run the security scanners', conclusion: 'failure' },
      ];
    },
  ],
  [
    'an independent Pre-queue proof failure',
    (event) => {
      event.jobs.at(-1)!.steps = [
        { name: 'Require a draft slot', conclusion: 'success' },
        { name: 'Require the checks of this run', conclusion: 'success' },
        {
          name: 'Require visual proof on the pull request head',
          conclusion: 'failure',
        },
      ];
    },
  ],
  ['a changed workflow', (event) => (event.workflowBlob = nextHead)],
  ['a ready PR', (event) => (event.draft = false)],
  ['a rerun', (event) => (event.attempt = 2)],
] satisfies [
  string,
  (event: ReturnType<typeof draftSlotRefusal>['product']) => void,
][])('reports red without rerunning when there is %s', (_, change) => {
  const { product, retries, notices, tick } = draftSlotRefusal();
  change(product);
  expect(tick()).toBe(true);
  expect(retries()).toEqual([]);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.[1]).toContain('Draft checks red');
});

test('does not retry a factory contract job with a step named like a slot guard', () => {
  for (const guard of ['Require a draft slot', 'Require a secret slot']) {
    const { retries, notices, tick } = draftSlotRefusal(
      'Factory contract / Factory contract tests',
      preQueueAfterFailedJob(),
      guard,
    );
    expect(tick()).toBe(true);
    expect(retries()).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toContain(
      'Factory contract / Factory contract tests',
    );
  }
});

test.each([
  ['Require a secret slot', preQueueAfterFailedJob(), 'failed'],
  ['Require a draft slot', preQueueAfterFailedJob(), 'failed'],
  ['Require a secret slot', preQueueAfterFailedJob(), 'succeeded'],
  [
    'Require a secret slot',
    completed('Pre-queue checks', 'skipped'),
    'skipped',
  ],
  ['Require a secret slot', null, 'failed'],
] satisfies [string, Job | null, 'failed' | 'succeeded' | 'skipped'][])(
  'retries a refused Draft criterion preflight (%s) once when coverage %s and Pre-queue checks matches the lane',
  (guard, preQueue, coverageState) => {
    const { product, retries, notices, tick } = draftSlotRefusal(
      'Draft criterion preflight',
      preQueue,
      guard,
    );
    if (coverageState !== 'failed') {
      product.jobs = product.jobs.map((job) =>
        job.name === 'Draft criterion coverage'
          ? completed(
              'Draft criterion coverage',
              coverageState === 'succeeded' ? 'success' : 'skipped',
            )
          : job,
      );
    }
    expect(tick()).toBe(true);
    expect(retries()).toHaveLength(1);
    expect(notices).toEqual([]);

    // A later first attempt for the same head cannot spend another retry.
    product.runId += 1;
    expect(tick()).toBe(true);
    expect(retries()).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toContain('Draft criterion preflight');

    product.attempt = 2;
    product.conclusion = 'success';
    product.jobs = incidents[0]!.jobs;
    expect(tick()).toBe(true);
    expect(notices[1]).toEqual(greenMessage(product));
  },
);

test('retries a refused Draft inputs at Require a secret slot once', () => {
  const { retries, notices, tick } = draftSlotRefusal(
    'Draft inputs',
    preQueueAfterFailedJob(),
    'Require a secret slot',
  );
  expect(tick()).toBe(true);
  expect(retries()).toHaveLength(1);
  expect(notices).toEqual([]);
});

test.each([
  [
    'genuine missing links or evidence on a secret slot',
    [
      { name: 'Set up job', conclusion: 'success' },
      { name: 'Set up runner', conclusion: 'success' },
      { name: 'Require a secret slot', conclusion: 'success' },
      { name: 'Check out the base coverage checker', conclusion: 'success' },
      { name: 'Check criterion links and evidence', conclusion: 'failure' },
      { name: 'Complete runner', conclusion: 'success' },
      { name: 'Complete job', conclusion: 'success' },
    ],
  ],
  [
    'genuine missing links or evidence on a draft slot',
    [
      { name: 'Set up job', conclusion: 'success' },
      { name: 'Set up runner', conclusion: 'success' },
      { name: 'Require a draft slot', conclusion: 'success' },
      { name: 'Check out the base coverage checker', conclusion: 'success' },
      { name: 'Check criterion links and evidence', conclusion: 'failure' },
      { name: 'Complete runner', conclusion: 'success' },
      { name: 'Complete job', conclusion: 'success' },
    ],
  ],
  [
    'a base checkout failure',
    [
      { name: 'Set up job', conclusion: 'success' },
      { name: 'Set up runner', conclusion: 'success' },
      { name: 'Require a secret slot', conclusion: 'success' },
      { name: 'Check out the base coverage checker', conclusion: 'failure' },
      { name: 'Check criterion links and evidence', conclusion: 'skipped' },
    ],
  ],
  [
    'both the slot guard and the check failing',
    [
      { name: 'Set up job', conclusion: 'success' },
      { name: 'Set up runner', conclusion: 'success' },
      { name: 'Require a secret slot', conclusion: 'failure' },
      { name: 'Check criterion links and evidence', conclusion: 'failure' },
    ],
  ],
  ['no steps recorded', undefined],
] satisfies [string, Job['steps']][])(
  'reports red without rerunning when Draft criterion preflight failed with %s',
  (_, steps) => {
    const { product, retries, notices, tick } = draftSlotRefusal(
      'Draft criterion preflight',
      preQueueAfterFailedJob(),
      'Require a secret slot',
    );
    product.jobs = product.jobs.map((job) =>
      job.name === 'Draft criterion preflight'
        ? { ...completed('Draft criterion preflight', 'failure'), steps }
        : job,
    );
    expect(tick()).toBe(true);
    expect(retries()).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toContain(
      'Failed in Draft criterion preflight and Draft criterion coverage.',
    );
  },
);

test.each([
  [
    'Draft criterion coverage failed at Check out the base coverage checker',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft criterion coverage'
          ? {
              ...completed('Draft criterion coverage', 'failure'),
              steps: [
                { name: 'Set up runner', conclusion: 'success' },
                { name: 'Require a draft slot', conclusion: 'success' },
                {
                  name: 'Check out the base coverage checker',
                  conclusion: 'failure',
                },
                { name: 'Check acceptance criteria', conclusion: 'skipped' },
              ],
            }
          : job,
      ),
  ],
  [
    'Draft criterion coverage has no steps',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft criterion coverage'
          ? completed('Draft criterion coverage', 'failure')
          : job,
      ),
  ],
  [
    'Draft criterion coverage was cancelled',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft criterion coverage'
          ? { ...coverageWithoutReports, conclusion: 'cancelled' }
          : job,
      ),
  ],
  [
    'Pre-queue checks stopped at its visual proof',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Pre-queue checks'
          ? preQueueAfterFailedJob(
              'Require visual proof on the pull request head',
            )
          : job,
      ),
  ],
  [
    'Pre-queue checks was refused a draft slot too',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Pre-queue checks'
          ? {
              ...completed('Pre-queue checks', 'failure'),
              steps: [
                { name: 'Set up runner', conclusion: 'success' },
                { name: 'Require a draft slot', conclusion: 'failure' },
                {
                  name: 'Require the checks of this run',
                  conclusion: 'skipped',
                },
              ],
            }
          : job,
      ),
  ],
  [
    'Draft inputs was refused a secret slot too',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft inputs'
          ? {
              ...completed('Draft inputs', 'failure'),
              steps: [
                { name: 'Set up runner', conclusion: 'success' },
                { name: 'Require a secret slot', conclusion: 'failure' },
              ],
            }
          : job,
      ),
  ],
  [
    'Draft checks also failed instead of skipping',
    (jobs: Job[]) =>
      jobs.map((job) =>
        job.name === 'Draft checks' ? draftChecksWithoutInputs() : job,
      ),
  ],
] satisfies [string, (jobs: Job[]) => Job[]][])(
  'reports red without rerunning after a refused Draft criterion preflight when %s',
  (_, mutate) => {
    const { product, retries, notices, tick } = draftSlotRefusal(
      'Draft criterion preflight',
      preQueueAfterFailedJob(),
      'Require a secret slot',
    );
    product.jobs = mutate(product.jobs);
    expect(tick()).toBe(true);
    expect(retries()).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.[1]).toContain('Draft criterion preflight');
  },
);

test('reports red without rerunning when Draft criterion preflight genuinely failed beside a refused Draft inputs', () => {
  const { product, retries, notices, tick } = draftSlotRefusal(
    'Draft inputs',
    preQueueAfterFailedJob(),
    'Require a secret slot',
  );
  product.jobs.splice(1, 0, {
    ...completed('Draft criterion preflight', 'failure'),
    steps: [
      { name: 'Set up runner', conclusion: 'success' },
      { name: 'Require a secret slot', conclusion: 'success' },
      { name: 'Check criterion links and evidence', conclusion: 'failure' },
    ],
  });
  expect(tick()).toBe(true);
  expect(retries()).toEqual([]);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.[1]).toContain('Draft inputs');
  expect(notices[0]?.[1]).toContain('Draft criterion preflight');
});

test('reports red once if GitHub refuses the retry request', () => {
  const { product, retries, notices, tick } = draftSlotRefusal();
  product.retryAccepted = false;
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(retries()).toHaveLength(1);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.[1]).toContain('Draft checks red');
});

test('a draft with no Draft checks run gets one conflict notice when its base moves', () => {
  const { deps, events, notices, tick } = fixture();
  const pull = events[0]!;
  Object.assign(pull, {
    number: 4136,
    head: '86d8e4a6b516c7eee5b60c8efbadc5f4a7a180e7',
    latestHead: '86d8e4a6b516c7eee5b60c8efbadc5f4a7a180e7',
    branch: 'design/issue-3304-20261212-2302',
    hasRun: false,
  });
  events[1]!.open = false;
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);

  pull.mergeable = false;
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [
      productOwner,
      expect.stringContaining(
        `pr-conflict for ${PRODUCT.repo}#4136 at ${pull.head}. GitHub has no Draft checks run for this head because it conflicts with ${PRODUCT.base}. Conflicting files include budgets/bundle.json. Merge ${PRODUCT.base}, resolve the conflicts, and push. If the conflicts touch bundle caps or shard weights, re-measure the affected values before pushing.`,
      ),
    ],
  ]);
  expect(deps.conflictPaths).toHaveBeenCalledExactlyOnceWith(
    deps.run,
    4136,
    currentBaseHead,
    pull.head,
  );
});

test.each(['green', 'in progress', 'red', 'no run'])(
  'a conflicting draft with checks %s gets exactly one notice per head across CI changes',
  (status) => {
    const { events, notices, tick } = fixture();
    events[1]!.open = false;
    const pull = events[0]!;
    pull.mergeable = false;
    pull.hasRun = status !== 'no run';
    if (status === 'in progress') {
      pull.status = 'in_progress';
      pull.conclusion = null;
    }
    const fail = () => {
      pull.hasRun = true;
      pull.status = 'completed';
      pull.conclusion = 'failure';
      pull.jobs = [completed('Draft checks', 'failure')];
    };
    if (status === 'red') fail();
    const conflicts = () =>
      notices.filter(([, line]) => line.startsWith('pr-conflict'));
    const reds = () =>
      notices.filter(([, line]) => line.startsWith('Draft checks red'));
    expect(tick()).toBe(true);
    expect(conflicts()).toEqual([
      [productOwner, expect.stringContaining(pull.head)],
    ]);
    expect(reds()).toHaveLength(status === 'red' ? 1 : 0);
    fail();
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(conflicts()).toHaveLength(1);
    expect(reds()).toEqual([
      [productOwner, expect.stringContaining(pull.head)],
    ]);
    pull.runHead = pull.head = pull.latestHead = nextHead;
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(conflicts()).toHaveLength(2);
    expect(conflicts()[1]).toEqual([
      productOwner,
      expect.stringContaining(nextHead),
    ]);
    expect(reds()).toHaveLength(2);
  },
);

test('a previous red does not suppress a conflict after the base moves', () => {
  const { events, notices, tick } = fixture();
  events[1]!.open = false;
  const pull = events[0]!;
  pull.conclusion = 'failure';
  pull.jobs = [completed('Draft checks', 'failure')];
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [productOwner, expect.stringContaining('Draft checks red')],
  ]);
  pull.mergeable = false;
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [productOwner, expect.stringContaining('Draft checks red')],
    [productOwner, expect.stringContaining('pr-conflict')],
  ]);
});

test('a draft whose owner is gone waits for recovery', () => {
  const { deps, events, notices, tick } = fixture();
  events[1]!.open = false;
  events[0]!.mergeable = false;
  deps.owners.delete(productOwner);
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  expect(deps.conflictPaths).not.toHaveBeenCalled();
});

test('a push during path lookup prevents both conflict and check delivery for the old head', () => {
  const { deps, events, notices, tick } = fixture();
  events[1]!.open = false;
  const pull = events[0]!;
  pull.mergeable = false;
  deps.conflictPaths.mockImplementationOnce(() => {
    pull.latestHead = nextHead;
    return [];
  });
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  pull.latestHead = pull.head;
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [productOwner, expect.stringContaining('pr-conflict')],
  ]);
});

test('a draft gets one conflict notice after its green run, waiting through hold and unknown', () => {
  const { deps, events, notices, tick } = fixture();
  const pull = events[0]!;
  events[1]!.open = false;
  expect(tick()).toBe(true);
  expect(notices[0]?.[1]).toContain('green');
  notices.length = 0;
  pull.mergeable = null;
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  pull.mergeable = false;
  pull.labels = [{ name: 'hold' }];
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  expect(deps.conflictPaths).not.toHaveBeenCalled();
  pull.labels = [];
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [productOwner, expect.stringContaining('pr-conflict')],
  ]);
  expect(deps.conflictPaths).toHaveBeenCalledTimes(1);
});

test('one bounded retry of unknown mergeability can confirm a draft conflict in this pass', () => {
  const { events, tick, run, notices } = fixture();
  const pull = events[0]!;
  events[1]!.open = false;
  pull.status = 'in_progress';
  pull.mergeable = null;
  const reply = run.getMockImplementation()!;
  let reads = 0;
  run.mockImplementation((command, args) => {
    if (args[1] === `repos/${pull.repo}/pulls/${pull.number}` && ++reads === 2)
      pull.mergeable = false;
    return reply(command, args);
  });
  expect(tick()).toBe(true);
  expect(reads).toBe(3); // First read, one retry and the final ownership check.
  expect(notices).toEqual([
    [productOwner, expect.stringContaining('pr-conflict')],
  ]);
});

test('a clean collected pair skips the PR read after green until the live base moves', () => {
  const { events, tick, run, notices, deps } = fixture();
  events[1]!.open = false;
  const pull = events[0]!;
  expect(tick()).toBe(true);
  run.mockClear();
  const fields = { mergeable: 'MERGEABLE', mergeBaseTip: pull.baseTip };
  const collected = () => ({ sha: pull.head, fields });
  expect(prCheckNotices({ ...deps, collected })).toBe(true);
  expect(
    run.mock.calls.filter(([, args]) => args[1]?.includes('/git/ref/heads/')),
  ).toHaveLength(1);
  expect(
    run.mock.calls.some(([, args]) =>
      args[1]?.endsWith(`/pulls/${pull.number}`),
    ),
  ).toBe(false);
  pull.mergeable = false;
  pull.baseTip = '1'.repeat(40);
  expect(prCheckNotices({ ...deps, collected })).toBe(true);
  expect(notices[1]).toEqual([
    productOwner,
    expect.stringContaining('pr-conflict'),
  ]);
});

test('a failed ledger fold falls back to a fresh pull read', () => {
  const { events, notices, deps } = fixture();
  events[1]!.open = false;
  events[0]!.mergeable = false;
  const collected = () => {
    throw new Error('ledger unavailable');
  };
  expect(prCheckNotices({ ...deps, collected })).toBe(true);
  expect(notices).toEqual([
    [productOwner, expect.stringContaining('pr-conflict')],
  ]);
});

test('a product draft on another base never inspects the default checkout', () => {
  const { events, notices, tick, deps } = fixture();
  events[1]!.open = false;
  const pull = events[0]!;
  pull.baseRef = 'release/next';
  pull.mergeable = false;
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [productOwner, expect.stringContaining('Merge release/next')],
  ]);
  expect(deps.conflictPaths).not.toHaveBeenCalled();
});

test.each(['release/../main', 'release/./main', 'release//main'])(
  'a malformed target %s is never used as a ref path',
  (base) => {
    const { events, tick, notices, run } = fixture();
    events[1]!.open = false;
    const pull = events[0]!;
    pull.baseRef = base;
    pull.hasRun = false;
    pull.mergeable = false;
    expect(tick()).toBe(true);
    expect(notices).toEqual([]);
    expect(
      run.mock.calls.some(([, args]) => args[1]?.includes('git/ref/heads')),
    ).toBe(false);
  },
);

test('a factory draft with checks in progress gets a conflict notice', () => {
  const { events, notices, tick, deps } = fixture();
  events[0]!.open = false;
  const pull = events[1]!;
  pull.status = 'in_progress';
  pull.baseRef = FACTORY.base;
  pull.mergeable = false;
  expect(tick()).toBe(true);
  expect(deps.conflictPaths).not.toHaveBeenCalled();
  expect(notices).toEqual([
    [factoryOwner, expect.stringContaining('pr-conflict')],
  ]);
});

test('draft conflict notices retry failed deliveries and follow a new conflicting head', () => {
  const { deps, events, notices, tick } = fixture();
  const pull = events[0]!;
  pull.mergeable = false;
  pull.hasRun = false;
  events[1]!.open = false;

  deps.notify.mockReturnValueOnce(false);
  expect(tick()).toBe(false);
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledTimes(2);
  expect(notices).toHaveLength(1);

  const oldHead = pull.head;
  pull.head = pull.latestHead = nextHead;
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(2);
  expect(notices[1]).toEqual([productOwner, expect.stringContaining(nextHead)]);

  pull.head = pull.latestHead = oldHead;
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(2);
});

test('does not send or remember a draft conflict after its owner changes during path lookup', () => {
  const { deps, events, notices, tick } = fixture();
  const pull = events[0]!;
  pull.mergeable = false;
  pull.hasRun = false;
  events[1]!.open = false;
  deps.conflictPaths.mockImplementationOnce(() => {
    pull.latestOwner = factoryOwner;
    return ['budgets/bundle.json'];
  });

  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  pull.latestOwner = productOwner;
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(1);
});

test('waits for a fresh conflict lookup if the target branch moves during path lookup', () => {
  const { deps, events, notices, tick } = fixture();
  const pull = events[0]!;
  pull.mergeable = false;
  pull.hasRun = false;
  events[1]!.open = false;
  const movedBase = '5'.repeat(40);
  deps.conflictPaths.mockImplementationOnce(() => {
    pull.baseTip = movedBase;
    return ['budgets/bundle.json'];
  });

  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(1);
  expect(deps.conflictPaths).toHaveBeenLastCalledWith(
    deps.run,
    pull.number,
    movedBase,
    pull.head,
  );
});

function missingReviewIncident() {
  const t = fixture();
  const pull = t.events[1]!;
  const head = '2d3eb248d93bc84e3fa88f7e0544b5a3e2ef31d7';
  Object.assign(pull, {
    number: 179,
    marker: false,
    draft: false,
    branch: 'frontend-d/issue-4244',
    title: `Give the watch-hook test a real python3 (${PRODUCT.repo.split('/')[1]}#4244)`,
    head,
    latestHead: head,
    runHead: head,
    runId: 49103071711,
  });
  t.events[0]!.open = false;
  t.sleepers.set(pull.owner, { role: 'frontend-d', issue: '4244' });
  return { ...t, pull };
}

test('replays the closed owner of factory PR 179 once even without an owner marker', () => {
  const { pull, deps, tick } = missingReviewIncident();
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    pull.owner,
    expect.stringContaining(`CI is green on ${pull.head}; request G5 now`),
    true,
  );
});

test('asks for G6 if it is required and a final G5 request already exists', () => {
  const { pull, deps, reviews, tick } = missingReviewIncident();
  pull.files = [{ filename: 'scripts/factory/watch-notify.ts' }];
  reviews.push({
    repo: pull.repo,
    number: pull.number,
    head: pull.head,
    reviewer: 'g5',
    proofPlan: false,
    status: 'active',
  });
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    pull.owner,
    expect.stringContaining(`CI is green on ${pull.head}; request G6 now`),
    true,
  );
});

test('a proof-plan request and an old head do not count as the final review', () => {
  const { pull, deps, reviews, tick } = missingReviewIncident();
  reviews.push(
    {
      repo: pull.repo,
      number: pull.number,
      head: pull.head,
      reviewer: 'g5',
      proofPlan: true,
      status: 'active',
    },
    {
      repo: pull.repo,
      number: pull.number,
      head: nextHead,
      reviewer: 'g5',
      proofPlan: false,
      status: 'active',
    },
  );
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    pull.owner,
    expect.stringContaining('request G5 now'),
    true,
  );
});

test('replays a red Draft checks result on the closed owner of product PR 4219', () => {
  const { events, deps, sleepers, tick } = fixture();
  const pull = events[0]!;
  const head = 'b348dd8fdace7845e7394fe5e7e93f1db8b2c4c0';
  Object.assign(pull, {
    number: 4219,
    marker: false,
    branch: 'realtime/issue-4194-20261213-0817',
    head,
    latestHead: head,
    runHead: head,
    runId: 49106439551,
    conclusion: 'failure',
    jobs: [completed('Draft checks', 'failure')],
  });
  events[1]!.open = false;
  sleepers.set(pull.owner, { role: 'realtime', issue: '4194' });
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    pull.owner,
    `Draft checks red for ${pull.repo}#4219 at ${head}. Failed in Draft checks. https://github.com/${pull.repo}/actions/runs/49106439551`,
    true,
  );
});

test("another project's PR on a branch of a sleeping builder's role and issue wakes nobody here (issue 342)", () => {
  const { events, deps, sleepers, tick } = fixture();
  const pull = events[0]!;
  const head = 'b348dd8fdace7845e7394fe5e7e93f1db8b2c4c0';
  Object.assign(pull, {
    number: 4219,
    marker: false,
    body: '<!-- factory-owner-project: blog -->',
    branch: 'realtime/issue-4194-20261213-0817',
    head,
    latestHead: head,
    runHead: head,
    runId: 49106439551,
    conclusion: 'failure',
    jobs: [completed('Draft checks', 'failure')],
  });
  events[1]!.open = false;
  sleepers.set(pull.owner, { role: 'realtime', issue: '4194' });
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(deps.notify).not.toHaveBeenCalled();
});

test.each([
  ['the main base', PRODUCT.base, true],
  ['a release branch', 'release/25', true],
  ['another branch', 'feature/x', false],
])(
  'a green product pull request into %s wakes its sleeping builder for missing reviews: %s',
  (_case, base, wakes) => {
    // Release flow (issue 505): a cherry-picked fix is reviewed like any other.
    const t = fixture();
    const pull = t.events[0]!;
    Object.assign(pull, { draft: false, baseRef: base });
    t.events[1]!.open = false;
    t.sleepers.set(pull.owner, { role: 'platform', issue: '3812' });
    expect(t.tick()).toBe(true);
    const asked = t.deps.notify.mock.calls.some(([, text]) =>
      String(text).includes('request G5 now'),
    );
    expect(asked).toBe(wakes);
  },
);

test('a previously reported green check can still wake a builder for missing reviews', () => {
  const { pull, deps, tick, sleepers } = missingReviewIncident();
  pull.marker = true;
  sleepers.clear();
  expect(tick()).toBe(true);
  expect(readFileSync(deps.stateFile, 'utf8')).toContain('"result":"green"');
  deps.notify.mockClear();
  sleepers.set(pull.owner, { role: 'frontend-d', issue: '4244' });
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    pull.owner,
    expect.stringContaining('request G5 now'),
    true,
  );
});

test('trusted current verdicts and final requests do not wake the sleeping builder', () => {
  const { pull, deps, reviews, tick } = missingReviewIncident();
  pull.files = [{ filename: 'scripts/factory/watch-notify.ts' }];
  pull.comments = [
    {
      user: { login: FACTORY.reviewerLogin },
      created_at: '2026-12-13T13:00:00Z',
      id: 1,
      body: `### G5 review of #${pull.number} at ${pull.head}\n\n**CHANGES**`,
    },
  ];
  reviews.push({
    repo: pull.repo,
    number: pull.number,
    head: pull.head,
    reviewer: 'g6',
    proofPlan: false,
    status: 'active',
  });
  // The normal result-only notice should still refuse to reload the session.
  deps.notify.mockReturnValue('absent');
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(deps.notify.mock.calls.every(([, , reload]) => reload !== true)).toBe(
    true,
  );
});

test('does not wake a sleeping builder for an unmarked branch of another issue', () => {
  const { pull, deps, sleepers, tick } = missingReviewIncident();
  sleepers.set(pull.owner, { role: 'frontend-d', issue: '424' });
  expect(tick()).toBe(true);
  expect(deps.notify).not.toHaveBeenCalled();
});

test('a red rerun on the same head can wake the owner after the green review notice', () => {
  const { pull, deps, tick } = missingReviewIncident();
  expect(tick()).toBe(true);
  deps.notify.mockClear();
  pull.attempt = 2;
  pull.conclusion = 'failure';
  pull.jobs = [completed('Factory CI result', 'failure')];
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    pull.owner,
    expect.stringContaining(
      `Factory CI red for ${pull.repo}#${pull.number} at ${pull.head}`,
    ),
    true,
  );
});

test('a shared factory PR must name this product before using an unmarked branch', () => {
  const { pull, deps, tick } = missingReviewIncident();
  pull.title = 'Test another project (another-product#4244)';
  expect(tick()).toBe(true);
  expect(deps.notify).not.toHaveBeenCalled();
});

test.each(['failed', 'stale'] as const)(
  'reopens the review reminder when the only request is %s',
  (status) => {
    const { pull, deps, reviews, tick } = missingReviewIncident();
    reviews.push({
      repo: pull.repo,
      number: pull.number,
      head: pull.head,
      reviewer: 'g5',
      proofPlan: false,
      status,
    });
    expect(tick()).toBe(true);
    expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
      pull.owner,
      expect.stringContaining('request G5 now'),
      true,
    );
  },
);

test('an adopting builder can receive a green review reminder on the same head', () => {
  const { pull, deps, sleepers, tick } = missingReviewIncident();
  pull.marker = true;
  expect(tick()).toBe(true);
  deps.notify.mockClear();
  sleepers.delete(pull.owner);
  pull.owner = productOwner;
  pull.latestOwner = productOwner;
  sleepers.set(productOwner, { role: 'frontend-d', issue: '4244' });
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    productOwner,
    expect.stringContaining('request G5 now'),
    true,
  );
});

test('an incomplete file list needs G6 even when every returned file is exempt', () => {
  const { pull, deps, tick } = missingReviewIncident();
  pull.truncatedFileList = true;
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    pull.owner,
    expect.stringContaining('request G5 and G6 now'),
    true,
  );
});

test('a red check without verified sleep eligibility uses live-only delivery', () => {
  const { events, deps, tick } = fixture();
  const pull = events[0]!;
  events[1]!.open = false;
  pull.conclusion = 'failure';
  pull.jobs = [completed('Draft checks', 'failure')];
  deps.notify.mockReturnValue('absent');
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    pull.owner,
    expect.stringContaining('Draft checks red'),
    undefined,
  );
});

// Issue 4869: the builder learns from its notice whether an approval of an
// earlier head carried to this one, and why not, without opening the gate's logs.
const approvedEarlier = 'a'.repeat(40);
const g6Earlier = 'b'.repeat(40);
const carryRun = (
  event: { head: string; number: number },
  summary: string,
  extra: object = {},
) => ({
  id: 7,
  head_sha: event.head,
  external_id: String(event.number),
  status: 'completed',
  conclusion: 'neutral',
  output: {
    summary: `Whether the approvals of earlier heads carry to ${event.head}.\n${summary}`,
  },
  ...extra,
});
const refusedSummary = `- G5 not carried from ${approvedEarlier} [patch apps/web/src/App.tsx]: apps/web/src/App.tsx changes differently at 91ecd11c\n- G6 carried from ${g6Earlier}`;
const refusedNote = ` Review carry: G5 not carried from aaaaaaaa: a file's patch changed (apps/web/src/App.tsx); G6 carried from bbbbbbbb.`;

test('a check notice says why an approval of an earlier head did not carry', () => {
  const { events, notices, tick } = fixture();
  const [product] = events;
  product!.carryRuns = [
    // An older check, and one of another pull request on the same head, say nothing.
    carryRun(product!, `- G5 carried from ${approvedEarlier}`, { id: 6 }),
    carryRun(product!, `- G5 carried from ${g6Earlier}`, {
      id: 8,
      external_id: '1',
    }),
    carryRun(product!, refusedSummary),
  ];
  expect(tick()).toBe(true);
  const [event] = incidents;
  expect(notices[0]).toEqual([
    event!.owner,
    `${event!.label} green for ${event!.repo}#${event!.number} at ${event!.head}.${refusedNote} https://github.com/${event!.repo}/actions/runs/${event!.runId}`,
  ]);
  // A factory pull request has no carry check to read.
  expect(notices[1]).toEqual(greenMessage(incidents[1]!));
});

test.each([
  ['no carry check', []],
  ['an unfinished one', [{ status: 'in_progress' }]],
  ['one naming no decision', [{ output: { summary: 'nothing' } }]],
])('a check notice with %s reads as before', (_name, overrides) => {
  const { events, notices, tick } = fixture();
  events[0]!.carryRuns = overrides.map((extra) =>
    carryRun(events[0]!, refusedSummary, extra),
  );
  expect(tick()).toBe(true);
  expect(notices[0]).toEqual(greenMessage(incidents[0]!));
});

test('a read of the carry check that fails leaves the notice as before', () => {
  const { events, notices, run, tick } = fixture();
  const answer = run.getMockImplementation()!;
  run.mockImplementation((command, args) =>
    args[1]?.includes('/check-runs?')
      ? { stdout: '', stderr: 'boom', code: 1 }
      : answer(command, args),
  );
  events[0]!.carryRuns = [carryRun(events[0]!, refusedSummary)];
  expect(tick()).toBe(true);
  expect(notices[0]).toEqual(greenMessage(incidents[0]!));
});

test('the request to ask for reviews says why an approval did not carry', () => {
  const { events, deps, sleepers, tick } = fixture();
  const [product] = events;
  Object.assign(product!, { draft: false });
  events[1]!.open = false;
  sleepers.set(product!.owner, { role: 'platform', issue: '3812' });
  product!.carryRuns = [carryRun(product!, refusedSummary)];
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledExactlyOnceWith(
    product!.owner,
    expect.stringMatching(
      new RegExp(
        `request G5.* which asks every gate still owed\\.${refusedNote.replace(/[.()]/g, '\\$&')} https://`,
      ),
    ),
    true,
  );
});

test('a check notice leaves out a refusal whose reviewer has approved the head itself', () => {
  const { events, notices, tick } = fixture();
  const [product] = events;
  const comment = (id: number, body: string) => ({
    id,
    body,
    user: { login: PRODUCT.owner },
    created_at: '2026-12-17T10:00:00Z',
  });
  product!.carryRuns = [
    carryRun(
      product!,
      `- G5 not carried from ${approvedEarlier} [patch a.ts]: a.ts changes\n- G6 not carried from ${g6Earlier} [clean-merge]: no proof`,
    ),
  ];
  // G5 approved this head; G6 commented its approval but has no label, which
  // Review gates does not count.
  product!.comments = [
    comment(
      1,
      `### G5 review of #${product!.number} at ${product!.head}\n\n**APPROVE**`,
    ),
    comment(2, `g6-approved ${product!.head}`),
    // A reviewer's verdict from someone else counts for nothing.
    {
      ...comment(
        3,
        `### G5 review of #${product!.number} at ${product!.head}\n\n**CHANGES**`,
      ),
      user: { login: 'someone-else' },
    },
  ];
  expect(tick()).toBe(true);
  const [event] = incidents;
  expect(notices[0]).toEqual([
    event!.owner,
    `${event!.label} green for ${event!.repo}#${event!.number} at ${event!.head}. Review carry: G6 not carried from bbbbbbbb: Git did not prove the head a clean merge of the approved one. https://github.com/${event!.repo}/actions/runs/${event!.runId}`,
  ]);
});

test('a check notice with every refusal approved since says nothing of carry', () => {
  const { events, notices, tick } = fixture();
  const [product] = events;
  product!.carryRuns = [
    carryRun(
      product!,
      `- G5 not carried from ${approvedEarlier} [compare]: no`,
    ),
  ];
  product!.comments = [
    {
      id: 1,
      body: `### G5 review of #${product!.number} at ${product!.head}\n\n**APPROVE**`,
      user: { login: PRODUCT.owner },
      created_at: '2026-12-17T10:00:00Z',
    },
  ];
  expect(tick()).toBe(true);
  expect(notices[0]).toEqual(greenMessage(incidents[0]!));
});

function pendingFleetCancellation(stateFile: string, runId: number) {
  const watchdogFile = join(dirname(stateFile), FLEET_WATCHDOG_STATE);
  writeFileSync(
    watchdogFile,
    JSON.stringify({
      version: 1,
      runs: {
        [String(runId)]: {
          state: 'cancelling',
          attempt: 1,
          cancelledAt: Date.now(),
        },
      },
      nonFleetAttempts: {},
    }),
  );
}

test('a pending fleet cancellation suppresses a required failure during the run', () => {
  const { deps, events, notices, tick } = fixture();
  events[0]!.open = false;
  const factory = events[1]!;
  factory.status = 'in_progress';
  factory.conclusion = null;
  factory.jobs = [completed('Setup on Linux', 'failure')];
  pendingFleetCancellation(deps.stateFile, factory.runId);
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
});

test('defers reporting a cancelled Factory CI run while fleet-watchdog is waiting to re-run it', () => {
  const { deps, events, notices, tick } = fixture();
  const [, factory] = events;
  factory!.conclusion = 'cancelled';
  factory!.workflowBlob = 'different-sha';
  factory!.jobs = [
    completed('Typecheck, lint and tests', 'cancelled'),
    completed('Factory CI result', 'cancelled'),
  ];
  pendingFleetCancellation(deps.stateFile, factory!.runId);
  expect(tick()).toBe(true);
  expect(notices).toEqual([greenMessage(incidents[0]!)]);
});

function sizeFixture() {
  const base = fixture();
  const notifyLead = vi.fn(() => true);
  const product = base.events[0]!;
  // A stable green draft still has a live-target check after issue 659.
  // Keep the clean collector result here so only a due size delivery needs
  // to read the pull request again. A base move must invalidate it.
  const fields = { mergeable: 'MERGEABLE', mergeBaseTip: product.baseTip };
  const deps = {
    ...base.deps,
    notifyLead,
    sizeSetting: { lines: 100 },
    collected: (number: number) =>
      number === product.number ? { sha: product.head, fields } : undefined,
  };
  const cache = (lines: number, patch: Record<string, unknown> = {}) => {
    const entry = {
      result: { tier: 1 },
      size: { lines, tests: 50, largest: ['src/app.ts (90)'] },
    };
    writeFileSync(
      join(dirname(deps.stateFile), 'review-tier-cache.json'),
      JSON.stringify({
        v: 1,
        rule: REVIEW_TIER_RULE,
        policy: JSON.stringify([REVIEW_POLICY.fingerprint, []]),
        prs: Object.fromEntries(
          base.events.map((event) => [
            event.number,
            { ...entry, head: event.head, ...(event === product ? patch : {}) },
          ]),
        ),
      }),
    );
  };
  return { ...base, deps, notifyLead, product, cache };
}

test('large PR notices survive pushes and shrinkage and retry only the missing recipient', () => {
  const { deps, product, notices, tick, notifyLead, cache, output } =
    sizeFixture();
  notifyLead.mockReturnValueOnce(false);
  const check = (lines: number, ok = true) => {
    cache(lines);
    expect(prCheckNotices(deps)).toBe(ok);
  };
  check(99);
  expect(notices).toEqual([
    greenMessage(incidents[0]!),
    greenMessage(incidents[1]!),
  ]);
  notices.length = 0;
  check(100, false);
  expect(output).toContain(
    `pr-check-notices: ${PRODUCT.repo}#3816: size notice to lead failed`,
  );
  expect(notifyLead).toHaveBeenCalledTimes(1);
  check(100);
  check(100);
  expect(notices).toEqual([
    [
      productOwner,
      `${PRODUCT.repo}#3816 has 100 changed lines (limit 100) plus 50 test lines. Largest files: src/app.ts (90). Propose a split or explain in one sentence why it should stay whole.`,
    ],
  ]);
  expect(notifyLead).toHaveBeenCalledTimes(2);
  expect(notifyLead).toHaveBeenCalledWith(
    `${PRODUCT.repo}#3816 has 100 changed lines (limit 100) plus 50 test lines. Largest files: src/app.ts (90).`,
  );
  product.head = product.latestHead = nextHead;
  check(50);
  check(101);
  check(199);
  expect(notifyLead).toHaveBeenCalledTimes(2);
  check(200);
  check(201);
  expect(notifyLead).toHaveBeenCalledTimes(3);
  expect(
    notices.filter(([, text]) => text.includes('Propose a split')),
  ).toHaveLength(2);
  expect(tick()).toBe(true);
  expect(notifyLead).toHaveBeenCalledTimes(3);
});

test('an unconfigured project ignores a fresh large head and a factory PR never uses product sizes', () => {
  const { deps, cache, notifyLead, notices } = sizeFixture();
  cache(300);
  expect(prCheckNotices({ ...deps, sizeSetting: undefined })).toBe(true);
  expect(notices).toEqual(incidents.map(greenMessage));
  expect(notifyLead).not.toHaveBeenCalled();
  expect(prCheckNotices(deps)).toBe(true);
  expect(notices.slice(2).map(([owner]) => owner)).toEqual([productOwner]);
  expect(notifyLead).toHaveBeenCalledTimes(1);
});

test('stale, incomplete or unsafe size facts cannot reach either recipient', () => {
  const { deps, cache, notifyLead, notices, product } = sizeFixture();
  for (const patch of [
    { head: nextHead },
    { result: undefined },
    { size: { lines: 100, tests: -1, largest: [] } },
    { size: { lines: '100', tests: 0, largest: [] } },
    { size: { lines: 100, tests: 0, largest: ['bad\nmessage (1)'] } },
    { size: { lines: 100, tests: 0, largest: null } },
  ]) {
    cache(100, patch);
    expect(prCheckNotices(deps)).toBe(true);
  }
  cache(100);
  product.latestHead = nextHead;
  expect(prCheckNotices(deps)).toBe(true);
  product.latestHead = product.head;
  product.latestOwner = factoryOwner;
  expect(prCheckNotices(deps)).toBe(true);
  expect(notices).toEqual(incidents.map(greenMessage));
  expect(notifyLead).not.toHaveBeenCalled();
});

test.each([false, 'absent'] as const)(
  'builder delivery %s retries only the builder',
  (result) => {
    const { deps, cache, notifyLead, notices, output, run } = sizeFixture();
    cache(100);
    deps.notify.mockReturnValueOnce(result);
    expect(prCheckNotices(deps)).toBe(result === 'absent');
    expect(
      output.some((line) => line.includes('size notice to builder failed')),
    ).toBe(result === false);
    expect(notices).toEqual(incidents.map(greenMessage));
    expect(prCheckNotices(deps)).toBe(true);
    run.mockClear();
    expect(prCheckNotices(deps)).toBe(true);
    expect(
      run.mock.calls.some(([, args]) => args[1]?.endsWith('/pulls/3816')),
    ).toBe(false);
    expect(notifyLead).toHaveBeenCalledTimes(1);
    expect(
      notices.filter(([, line]) => line.includes('Propose a split')),
    ).toHaveLength(1);
  },
);

test('a thrown size send leaves both check deliveries running', () => {
  const { deps, cache, output, notices } = sizeFixture();
  cache(200);
  deps.notify.mockImplementationOnce(() => {
    throw new Error('transport unavailable');
  });
  expect(prCheckNotices(deps)).toBe(false);
  expect(output).toContain(
    `pr-check-notices: ${PRODUCT.repo}#3816: size notice: transport unavailable`,
  );
  expect(notices).toEqual(incidents.map(greenMessage));
});

test('description edits and reruns each get one red across restarts and failed delivery', () => {
  const { events, notices, tick, deps, run } = fixture();
  events[1]!.open = false;
  const pull = events[0]!;
  pull.conclusion = 'failure';
  pull.jobs = [
    { ...completed('Draft checks', 'failure'), id: 321 },
    preQueueAfterFailedJob(),
  ];
  pull.annotations[321] = [
    { annotation_level: 'warning', message: 'ignore' },
    { annotation_level: 'failure', message: 'test failed\n' + 'x'.repeat(500) },
  ];
  expect(tick()).toBe(true);
  expect(notices[0]?.[1]).toContain('Failed in Draft checks.');
  expect(notices[0]?.[1]).toContain('Project CI text: "test failed');
  expect(notices[0]?.[1]).toMatch(/^[ -~]+$/);
  expect(notices[0]![1].length).toBeLessThan(500);
  pull.body = 'Revised description';
  pull.runId += 2;
  pull.olderRuns = [
    { id: pull.runId - 1, conclusion: 'failure', run_attempt: 1 },
  ];
  pull.annotations[321] = 'unreadable';
  deps.notify.mockReturnValueOnce(false);
  expect(tick()).toBe(false);
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(2);
  expect(notices[1]).toEqual([
    productOwner,
    expect.stringContaining(
      'Failed in Draft checks. https://github.com/' +
        pull.repo +
        '/actions/runs/' +
        pull.runId,
    ),
  ]);
  expect(
    run.mock.calls.filter(([, args]) => args[1]?.includes('/annotations')),
  ).toHaveLength(2);
  pull.attempt++;
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(3);
});

test('a green between two reds on one head does not stop the watch', () => {
  const { events, notices, tick } = fixture();
  events[1]!.open = false;
  const pull = events[0]!;
  for (const conclusion of ['failure', 'success', 'failure']) {
    pull.runId++;
    pull.conclusion = conclusion;
    pull.jobs = [completed('Draft checks', conclusion)];
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
  }
  expect(notices.map(([, text]) => text.split(' ')[2])).toEqual([
    'red',
    'green',
    'red',
  ]);
});

test('a legacy red is baselined silently before the next failure', () => {
  const { events, deps, notices, tick } = fixture();
  events[1]!.open = false;
  const pull = events[0]!;
  writeFileSync(
    deps.stateFile,
    JSON.stringify({
      [pull.repo + '#' + pull.number]: {
        head: pull.head,
        owner: pull.owner,
        result: 'red',
      },
    }),
  );
  pull.status = 'queued';
  pull.olderRuns = [
    {
      id: pull.runId - 1,
      conclusion: 'failure',
      run_attempt: 1,
      status: 'completed',
    },
  ];
  pull.olderJobs[pull.runId - 1] = [completed('Draft checks', 'failure')];
  pull.conclusion = 'failure';
  pull.jobs = [completed('Draft checks', 'failure')];
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  pull.status = 'completed';
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(1);
  pull.runId++;
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(2);
});

test('a failed gate is named when it is the only known failure', () => {
  const { events, notices, tick } = fixture();
  events[0]!.open = false;
  const factory = events[1]!;
  factory.conclusion = 'failure';
  factory.jobs = [completed('Factory CI result', 'failure')];
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [factoryOwner, expect.stringContaining('Failed in Factory CI result.')],
  ]);
});

test('a later failure still wakes a closed owner and withholds a credential annotation', () => {
  const { events, deps, sleepers, tick } = fixture();
  events[1]!.open = false;
  const pull = events[0]!;
  pull.conclusion = 'failure';
  pull.jobs = [{ ...completed('Draft checks', 'failure'), id: 321 }];
  pull.annotations[321] = [
    { annotation_level: 'failure', message: 'password=examplefixture' },
  ];
  expect(tick()).toBe(true);
  sleepers.set(productOwner, { role: 'platform', issue: null });
  pull.runId++;
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenCalledTimes(2);
  expect(deps.notify).toHaveBeenLastCalledWith(
    productOwner,
    expect.not.stringContaining('examplefixture'),
    true,
  );
});

// Factory CI run 52264879352: the test job and its result gate failed.
// The first failure annotation on the test job was the runner's exit code.
test('a failed test job supplies the diagnostic instead of its result gate', () => {
  const { events, notices, tick, run } = fixture();
  events[0]!.open = false;
  const factory = events[1]!;
  factory.runId = 52264879352;
  factory.conclusion = 'failure';
  factory.jobs = [
    completed('Setup on Linux'),
    { ...completed('Typecheck, lint and tests', 'failure'), id: 161627375543 },
    { ...completed('Factory CI result', 'failure'), id: 161636465415 },
  ];
  factory.annotations[161627375543] = [
    {
      annotation_level: 'failure',
      message: 'Process completed with exit code 1.',
    },
  ];
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(notices).toEqual([
    [
      factoryOwner,
      expect.stringContaining(
        'Failed in Typecheck, lint and tests. Project CI text: "Process completed with exit code 1."',
      ),
    ],
  ]);
  expect(
    run.mock.calls
      .filter(([, args]) => args[1]?.includes('/annotations'))
      .map(([, args]) => args[1]),
  ).toEqual([
    `repos/${FACTORY.repo}/check-runs/161627375543/annotations?per_page=100`,
  ]);
});

test('a newer slot retry holds the older receipt while queued and reports its own failed attempt', () => {
  const { product, retries, notices, tick, run } = draftSlotRefusal();
  const refused = product.jobs;
  const failed = [{ ...completed('Draft checks', 'failure'), id: 321 }];
  product.jobs = failed;
  expect(tick()).toBe(true);
  const first = product.runId;
  product.olderRuns = [
    { id: first, conclusion: 'failure', run_attempt: 1, status: 'completed' },
  ];
  product.olderJobs[first] = failed;
  product.runId++;
  product.jobs = refused;
  expect(tick()).toBe(true);
  expect(retries()).toHaveLength(1);
  product.attempt = 2;
  product.status = 'queued';
  product.conclusion = null;
  expect(tick()).toBe(true);
  expect(notices).toHaveLength(1);
  expect(
    run.mock.calls.filter(([, args]) => args[1]?.includes('/annotations')),
  ).toHaveLength(1);
  product.status = 'completed';
  product.conclusion = 'failure';
  product.jobs = failed;
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(retries()).toHaveLength(1);
  expect(notices).toEqual(
    [first, product.runId].map((id) => [
      product.owner,
      expect.stringContaining('/actions/runs/' + id),
    ]),
  );
});

test('a delivered green review wake clears the diagnostic of a failed red delivery', () => {
  const { pull, deps, tick } = missingReviewIncident();
  const passed = pull.jobs;
  pull.conclusion = 'failure';
  pull.jobs = [
    { ...completed('Typecheck, lint and tests', 'failure'), id: 321 },
  ];
  pull.annotations[321] = [
    { annotation_level: 'failure', message: 'obsolete diagnostic' },
  ];
  deps.notify.mockReturnValueOnce(false);
  expect(tick()).toBe(false);
  expect(readFileSync(deps.stateFile, 'utf8')).toContain('obsolete diagnostic');
  pull.attempt++;
  pull.conclusion = 'success';
  pull.jobs = passed;
  expect(tick()).toBe(true);
  expect(deps.notify).toHaveBeenLastCalledWith(
    pull.owner,
    expect.stringContaining('CI is green'),
    true,
  );
  expect(readFileSync(deps.stateFile, 'utf8')).not.toContain(
    'obsolete diagnostic',
  );
});

test.each(['cancelled', 'slot'])(
  'a newer waiting head defers a %s retry without spending it',
  (reason) => {
    const { product, run, tick, output } = draftSlotRefusal();
    if (reason === 'cancelled') {
      product.conclusion = 'cancelled';
      product.jobs = [lostRunnerJob('Draft checks')];
    }
    const posts = () =>
      run.mock.calls.filter(([, args]) => args.includes('POST'));
    product.branchResult = 'waiting';
    expect(tick()).toBe(true);
    expect(posts()).toHaveLength(0);
    expect(output.join(' ')).toContain(
      `run ${product.runId} superseded by newer run ${product.runId + 1}`,
    );
    product.branchResult = 'unreadable';
    expect(tick()).toBe(false);
    expect(posts()).toHaveLength(0);
    product.branchResult = reason === 'slot' ? 'fork' : 'skipped';
    expect(tick()).toBe(true);
    expect(posts()).toHaveLength(1);
  },
);
