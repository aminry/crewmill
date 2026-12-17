import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { FACTORY, FACTORY_CI, PRODUCT } from '../project.ts';
import { prCheckNotices } from '../pr-check-notices.ts';
import type { Runner } from '../runner.ts';

const productOwner = '25d08bd5-dfc7-4db9-bef4-32e21018f2ff';
const factoryOwner = '66dc49f8-0475-44df-beb5-28c69567f43d';
const nextHead = '1'.repeat(40);
const baseHead = '2'.repeat(40);
const currentBaseHead = '4'.repeat(40);
const workflowBlob = '3'.repeat(40);

interface Job {
  name: string;
  status: string;
  conclusion: string;
  steps?: { name: string; conclusion: string }[];
}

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
    workflowBlob,
    retryAccepted: true,
    headRepo: item.repo,
    runHead: item.head,
    runHeadRepo: item.repo,
    status: 'completed',
    conclusion: 'success',
    attempt: 1,
    open: true,
    includeOtherRun: false,
    olderRuns: [] as { id: number; conclusion: string; run_attempt: number }[],
    hasRun: true,
    baseTip: currentBaseHead,
    mergeable: true as boolean | null,
    /** The gate App's carry checks on the head (issue 4869). */
    carryRuns: [] as object[],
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
      mergeable: event.mergeable,
      title: event.title,
      body: body(event.owner),
      base: {
        sha: baseHead,
        ref: PRODUCT.base,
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
    if (repoPath === `git/ref/heads/${PRODUCT.base}`)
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
      expect(
        Object.fromEntries(new URLSearchParams(repoPath.split('?')[1])),
      ).toEqual({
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
    if (
      repoPath ===
      `actions/runs/${event.runId}/attempts/${event.attempt}/jobs?per_page=100`
    )
      return answer({ jobs: event.jobs, total_count: event.jobs.length });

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
  product.jobs = [completed('Draft checks', 'cancelled')];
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
    product.jobs = [];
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
  product.jobs = [completed('Draft checks', 'cancelled')];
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
      `Factory CI red for ${FACTORY.repo}#133 at ${factory.head}. Failed in Typecheck, lint and tests and Factory CI result. https://github.com/${FACTORY.repo}/actions/runs/${factory.runId}`,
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

function draftSlotRefusal(refused = 'Draft checks') {
  const fixture_ = fixture();
  const [product, factory] = fixture_.events;
  factory!.open = false;
  product!.conclusion = 'failure';
  product!.jobs = [
    completed('Draft inputs'),
    {
      ...completed(refused, 'failure'),
      steps: [
        { name: 'Set up runner', conclusion: 'success' },
        { name: 'Require a draft slot', conclusion: 'failure' },
        { name: 'Checkout', conclusion: 'skipped' },
      ],
    },
    completed('Draft criterion coverage', 'skipped'),
  ];
  return {
    ...fixture_,
    product: product!,
    retries: () =>
      fixture_.run.mock.calls.filter(([, args]) =>
        args[1]?.endsWith('/rerun-failed-jobs'),
      ),
  };
}

test('retries the sole draft-slot refusal once and reports the retry result', () => {
  const { product, retries, notices, tick } = draftSlotRefusal();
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
});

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

test('draft conflict detection leaves heads with a Draft checks run to the check notifier', () => {
  const { deps, events, notices, tick } = fixture();
  events[0]!.mergeable = false;
  events[0]!.status = 'in_progress';
  events[1]!.open = false;
  expect(tick()).toBe(true);
  expect(notices).toEqual([]);
  expect(deps.conflictPaths).not.toHaveBeenCalled();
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
