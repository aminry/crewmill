import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { emptyState } from '../fold.ts';
import { FACTORY, G6_APPROVAL, PRODUCT } from '../project.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import type { ProjectFile, ReviewPolicy } from '../project-types.ts';
import {
  mergeJobReason,
  pullKind,
  pullTrouble,
  readFactoryMerge,
  statusLines,
  type StatusInput,
  unmarkedFactoryLines,
} from '../status.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { HEAD, subject, world, input } from './status-fixture.ts';
import { onGitHubQueue } from './github-queue-fixture.ts';

vi.mock('../project.ts', async (original) =>
  (await import('./github-queue-fixture.ts')).withLandingQueue(
    await original(),
  ),
);

test('status lists open builder pull requests with no owner marker (issue 4337)', () => {
  const state = emptyState();
  state.subjects = Object.fromEntries([
    subject(
      'pr:4284',
      'draft',
      {},
      { branch: 'platform/issue-4059-20261213', owner: null },
    ),
    subject('pr:4192', 'ready', {}, { branch: 'backend-b/issue-4177' }),
    subject(
      'pr:4200',
      'draft',
      {},
      { branch: 'backend-a/x', owner: 'c67ae972-1111-2222-3333-444444444444' },
    ),
    subject('pr:4201', 'landed', {}, { branch: 'backend-a/y', owner: null }),
    subject(
      'pr:4202',
      'draft',
      {},
      { branch: 'backend-a/z', owner: null, foreign_head: true },
    ),
    subject(
      'pr:4203',
      'open',
      {},
      { branch: 'mergify/merge-queue/abc', owner: null },
    ),
    subject('pr:4204', 'draft', {}, { branch: 'someone/else', owner: null }),
  ]);
  const lines = statusLines(input({ state }));
  expect(lines).toContain('Builder PRs without an owner marker: 2');
  expect(lines).toContain(
    '  #4192: backend-b/issue-4177 (adopt it: crewmill-task adopt pr:4192 --for <session>)',
  );
  expect(lines).toContain(
    '  #4284: platform/issue-4059-20261213 (adopt it: crewmill-task adopt pr:4284 --for <session>)',
  );
  expect(statusLines(input({ state: emptyState() }))).toContain(
    'Builder PRs without an owner marker: none',
  );

  // The factory repository's, from the merge job's last list (issue 4939):
  // counted with the product's and listed after them, builder branches only.
  const withFactory = statusLines(
    input({
      state,
      factoryMerge: {
        said: {},
        unowned: {
          262: 'backend-a/issue-4990',
          257: 'backend-a/issue-4986-20261217-1214',
          261: 'lead/notes',
          '-1': 'backend-a/negative',
          '07': 'backend-a/padded',
        },
      },
    }),
  );
  const at = withFactory.indexOf('Builder PRs without an owner marker: 4');
  expect(withFactory.slice(at, at + 5)).toEqual([
    'Builder PRs without an owner marker: 4',
    '  #4192: backend-b/issue-4177 (adopt it: crewmill-task adopt pr:4192 --for <session>)',
    '  #4284: platform/issue-4059-20261213 (adopt it: crewmill-task adopt pr:4284 --for <session>)',
    "  Factory repo #257: backend-a/issue-4986-20261217-1214 (as of the merge job's last pass; adopt it: crewmill-task adopt factory-pr:257 --for <session>)",
    "  Factory repo #262: backend-a/issue-4990 (as of the merge job's last pass; adopt it: crewmill-task adopt factory-pr:262 --for <session>)",
  ]);
  expect(withFactory[at + 5]).not.toMatch(/adopt/);

  // A project that is the factory repository itself collects them as its own
  // pull requests, so they are not listed a second time (G6 on #275).
  const unowned = { 257: 'backend-a/issue-4986-20261217-1214' };
  expect(
    unmarkedFactoryLines(unowned, { factory: 'org/one', product: 'org/two' }),
  ).toHaveLength(1);
  expect(
    unmarkedFactoryLines(unowned, { factory: 'org/one', product: 'Org/One' }),
  ).toEqual([]);
});

test('reports exact-head changes on a draft and clears them after a push', () => {
  const state = emptyState();
  const [key, pull] = subject(
    'pr:4007',
    'draft',
    { sha: HEAD },
    {
      draft: true,
      g5Head: HEAD,
      g5Verdict: 'CHANGES',
      headReviews: [
        {
          head: HEAD,
          reviewer: 'G5',
          word: 'CHANGES',
          at: '2026-12-12T11:19:48Z',
          id: 7650630293,
        },
      ],
    },
  );
  state.subjects[key] = pull;
  expect(statusLines(input({ state })).join('\n')).toContain(
    '#4007 changes requested by G5 11:19 UTC',
  );
  expect(pullKind(pull)).toBe('changes');
  pull.sha = 'b'.repeat(40);
  expect(statusLines(input({ state })).join('\n')).not.toContain(
    'changes requested',
  );
  expect(pullKind(pull)).toBe('draft');
});

test('ignores malformed historical review metadata when rendering status', () => {
  const state = emptyState();
  const [key, pull] = subject(
    'pr:4007',
    'draft',
    { sha: HEAD },
    {
      draft: true,
      headReviews: [
        null,
        { head: HEAD, reviewer: 'G5', word: 'CHANGES' },
        {
          head: HEAD,
          reviewer: 'G6',
          word: 'CHANGES',
          at: 'bad time',
          id: 123,
        },
      ],
    },
  );
  state.subjects[key] = pull;
  expect(statusLines(input({ state })).join('\n')).not.toContain(
    'changes requested',
  );
  expect(pullKind(pull)).toBe('draft');
});

test('status names the source of carried G5 and G6 approvals on the current head', () => {
  const state = emptyState();
  const g5 = 'b'.repeat(40);
  const g6 = 'c'.repeat(40);
  const [key, pull] = subject(
    'pr:3510',
    'review',
    { sha: HEAD },
    {
      draft: false,
      labels: ['g6-approved'],
      g5Head: g5,
      g5Verdict: 'APPROVE',
      g6Head: g6,
      reviewCarry: { head: HEAD, g5, g6 },
    },
  );
  state.subjects[key] = pull;
  expect(pullKind(pull)).toBe('approved');
  expect(statusLines(input({ state }))).toContain(
    '  #3510 G5 carried from bbbbbbbb, G6 carried from cccccccc',
  );

  pull.fields.labels = [];
  expect(statusLines(input({ state }))).toContain(
    '  #3510 G5 carried from bbbbbbbb',
  );

  pull.sha = 'd'.repeat(40);
  expect(pullKind(pull)).toBe('review');
  expect(statusLines(input({ state })).join('\n')).not.toContain(
    'carried from',
  );
});

describe('crewmill status', () => {
  test('the queue draft that checks a PR decides whether its CI is red', () => {
    const state = emptyState();
    const queued = { labels: ['queued'], ci: 'failure' };
    state.subjects = Object.fromEntries([
      subject('pr:1', 'in-train', {}, { ...queued, train: 'q8' }),
      subject('pr:2', 'in-train', {}, { ...queued, train: 'q8' }),
      subject('pr:3', 'in-train', {}, { ...queued, train: 'q8' }),
      subject('pr:4', 'review', {}, { labels: ['dequeued'], ci: 'failure' }),
      subject(
        'pr:5',
        'review',
        {},
        { labels: ['dequeued', 'queued'], ci: 'failure' },
      ),
      subject('pr:6', 'review', {}, { labels: ['hold', 'blocked'] }),
      subject('pr:7', 'review', {}, { ci: 'failure' }),
      subject('train:q7', 'ci', {}, { members: [1], checking: [1] }),
      subject(
        'train:q8',
        'red',
        {},
        {
          members: [1, 2, 3],
          checking: [2, 3],
          failed_jobs: 'checks-web',
        },
      ),
    ]);
    const lines = statusLines(input({ state }));
    expect(lines).toContain('Blocked or red: 4');
    expect(lines.join('\n')).toContain('#1 2 h ago (q7 running)');
    delete state.subjects['pr:1'];
    delete state.subjects['pr:2'];
    delete state.subjects['pr:3'];
    expect(statusLines(input({ state })).join('\n')).toContain(
      '#5 2 h ago (waiting for a queue draft)',
    );
    expect(lines).toContain(
      '  #2: queue draft q8 red (checks-web), waiting for bisection',
    );
    expect(lines).toContain(
      '  #3: queue draft q8 red (checks-web), waiting for bisection',
    );
    expect(lines).toContain('  #4: dequeued');
    expect(lines).toContain('  #6: blocked, hold');
    expect(lines.join('\n')).not.toContain('CI red');
  });

  test('a replacement queue draft takes over from the failed draft', () => {
    const state = emptyState();
    state.subjects = Object.fromEntries([
      subject('pr:1', 'in-train', {}, { train: 'q8', labels: ['dequeued'] }),
      subject('train:q8', 'red', {}, { checking: [1] }),
      subject('train:q9', 'open', {}, { checking: [1] }),
    ]);
    const lines = statusLines(input({ state }));
    expect(lines.join('\n')).toContain(
      'in the merge queue: #1 2 h ago (q9 waiting for CI)',
    );
    expect(lines).toContain('Blocked or red: none');
  });

  test('counts only landings and CI outcomes within the last six hours', () => {
    const state = world();
    const rows = [
      subject(
        'train:pr-3101',
        'landed',
        {},
        { landed_at: '2026-12-10T02:29:59Z' },
      ),
      subject(
        'train:pr-3102',
        'landed',
        {},
        { landed_at: '2026-12-10T02:30:00Z' },
      ),
      subject('train:123', 'landed', {}, { landed_at: '2026-12-10T05:00:00Z' }),
    ];
    Object.assign(state.subjects, Object.fromEntries(rows));
    const queueRuns: NonNullable<StatusInput['queueRuns']> = {
      version: 2,
      at: '2026-12-10T08:25:00Z',
      complete: true,
      runs: [
        { at: '2026-12-10T02:29:59Z', result: 'failed' as const },
        { at: '2026-12-10T02:30:00Z', result: 'failed' as const },
        { at: '2026-12-10T08:00:00Z', result: 'cancelled' as const },
        { at: '2026-12-10T08:30:01Z', result: 'cancelled' as const },
      ],
    };
    expect(statusLines(input({ state, queueRuns }))).toContain(
      '  Merge queue in the last 6 h: 2 landed, 1 root failure, 1 cancelled, 0 unknown (CI data 5 min ago)',
    );
    queueRuns.complete = false;
    queueRuns.runs.push({ at: '2026-12-10T08:00:00Z', result: 'unknown' });
    expect(statusLines(input({ state, queueRuns }))).toContain(
      '  Merge queue in the last 6 h: 2 landed, at least 1 root failure, at least 1 cancelled, 1 unknown (CI data 5 min ago)',
    );
    // A batch draft checked several pull requests (the product issue 5104).
    queueRuns.complete = true;
    queueRuns.runs = [
      { at: '2026-12-10T03:00:00Z', result: 'failed', checked: 3 },
      { at: '2026-12-10T03:20:00Z', result: 'failed', checked: 2 },
      { at: '2026-12-10T04:00:00Z', result: 'failed', checked: 1 },
    ];
    expect(statusLines(input({ state, queueRuns }))).toContain(
      '  Merge queue in the last 6 h: 2 landed, 3 root failures (2 of batch drafts), 0 cancelled, 0 unknown (CI data 5 min ago)',
    );
  });

  test('where a pull request stands goes by its head, not an older verdict', () => {
    const [, pull] = subject(
      'pr:1',
      'review',
      { sha: HEAD },
      { draft: false, g5Head: HEAD, g5Verdict: 'CHANGES' },
    );
    expect(pullKind(pull)).toBe('changes');
    pull.fields.g5Head = 'b'.repeat(40);
    expect(pullKind(pull)).toBe('review');
    pull.fields.draft = true;
    expect(pullKind(pull)).toBe('draft');
    expect(pullTrouble(pull)).toBeNull();
    pull.state = 'blocked';
    pull.fields.reason = 'pr:check failed';
    expect(pullTrouble(pull)).toBe('blocked (pr:check failed)');
  });

  test('names the missing reviewer instead of "approved" and keeps the other queue blockers (issue 4152)', () => {
    const state = emptyState();
    const head = 'c'.repeat(40);
    const [key, pull] = subject(
      'pr:4127',
      'ready',
      { sha: head },
      {
        draft: false,
        g5Head: head,
        g5Verdict: 'APPROVE',
        // The product's path rule, read by the collector: no label names G6.
        reviewGuarded: true,
        queueBlockers: ['gate'],
        labels: [],
      },
    );
    state.subjects[key] = pull;
    const report = () => statusLines(input({ state })).join('\n');
    // Not "approved": it cannot be queued yet.
    expect(pullKind(pull)).toBe('review');
    expect(report()).toContain('waiting for review: #4127');
    expect(report()).toContain('(waiting for G6)');
    expect(report()).not.toContain('approved, not queued: #4127');
    expect(report()).not.toContain('missing passing review gate');
    // Another blocker stays visible beside the missing reviewer.
    pull.fields.queueBlockers = ['gate', 'conflict'];
    expect(report()).toContain('(waiting for G6, conflict with ');
    // Queued by label: still named.
    pull.fields.labels = ['queued'];
    pull.fields.queueBlockers = ['gate'];
    expect(pullKind(pull)).toBe('queued');
    expect(report()).toContain('in the merge queue: #4127');
    expect(report()).toContain('(waiting for G6)');
    // A queued pull request with no G5 verdict on its head names G5.
    pull.fields.g5Head = 'd'.repeat(40);
    pull.fields.reviewGuarded = false;
    expect(report()).toContain('(waiting for G5)');
    pull.fields.g5Head = head;
    pull.fields.reviewGuarded = true;
    pull.fields.g6Head = head;
    pull.fields.labels = ['queued', 'g6-approved'];
    expect(report()).not.toContain('waiting for G6');
    // Nothing owed: a genuinely approved pull request is still "approved".
    pull.fields.labels = ['g6-approved'];
    pull.fields.queueBlockers = [];
    expect(pullKind(pull)).toBe('approved');
    pull.fields.g6Head = undefined;
    pull.fields.reviewGuarded = false;
    expect(pullKind(pull)).toBe('approved');
    expect(report()).toContain('approved, not queued: #4127');
  });

  test('under a check request a review head shows what its checks wait on, and without one as before', () => {
    const state = emptyState();
    const head = 'c'.repeat(40);
    const [key, pull] = subject(
      'pr:4128',
      'ready',
      { sha: head },
      {
        draft: false,
        foreign_head: false,
        queueBlockers: ['gate'],
        labels: [],
      },
    );
    state.subjects[key] = pull;
    const checkRequest = {
      kind: 'label' as const,
      label: 'run-heavy',
      checks: ['Heavy suite'],
      alsoRequired: ['Draft checks'],
    };
    const report = (request: typeof checkRequest | null = checkRequest) =>
      statusLines(input({ state, checkRequest: request })).join('\n');
    expect(report(null)).toContain('waiting for review: #4128');
    expect(report(null)).not.toContain('checks');
    expect(report()).toContain('#4128 2 h ago (checks not requested)');
    pull.fields.checks_requested_head = head;
    pull.fields.checks_requested_at = '2026-12-01T00:00:00.000Z';
    pull.fields.requestedChecks = 'unknown';
    expect(report()).toContain('(requested checks unknown)');
    pull.fields.requestedChecks = 'failure';
    expect(report()).toContain('(requested checks failed)');
    pull.fields.requestedChecks = 'pending';
    expect(report()).toContain('(requested checks not passed)');
    // A required check the request left unrun is a stall: blocked or red.
    pull.fields.checksReadAt = Date.parse('2026-12-01T00:10:00Z');
    pull.fields.requiredChecksMissing = ['Draft checks'];
    expect(report()).toMatch(/#4128.*: required checks missing on head/);
    pull.fields.requiredChecksMissing = undefined;
    pull.fields.requestedChecks = 'success';
    expect(report()).toContain('waiting for review: #4128 2 h ago');
    expect(report()).not.toContain('checks');
  });

  test("reads the merge job's state, and nothing when it has not run", () => {
    const root = testTempDir('shop-status-');
    mkdirSync(root, { recursive: true });
    expect(readFactoryMerge(root)).toBeNull();
    writeFileSync(
      join(root, 'factory-merge.json'),
      JSON.stringify({
        last: '2026-12-10T08:25:00Z',
        said: { 80: 'x', 81: 5 },
        reviews: {},
      }),
    );
    expect(readFactoryMerge(root)).toEqual({
      last: '2026-12-10T08:25:00Z',
      said: { 80: 'x' },
      unowned: {},
    });
    writeFileSync(
      join(root, 'factory-merge.json'),
      JSON.stringify({ said: {}, unowned: { 80: 'backend-a/x', 81: null } }),
    );
    expect(readFactoryMerge(root)).toEqual({
      said: {},
      unowned: { 80: 'backend-a/x' },
    });
  });
});

test('shows the queue gate status line when provided and omits it otherwise', () => {
  const line =
    'Queue gate: 1 waiting on gate fault (#18 16 min); 2 waiting on capacity (#12 45 min, #15 12 min)';
  expect(statusLines(input({ queueGate: line }))).toContain(line);
  expect(statusLines(input()).join('\n')).not.toContain('Queue gate:');
});

test('reports empty-gate, G6-only, unread, and two-gate PRs accurately under explicit review.policy', () => {
  const policyOf = (policy: ReviewPolicy) =>
    compiledReviewPolicy({
      g6Approval: G6_APPROVAL,
      roles: {
        g5: {
          label: 'reviewer',
          header: '### G5 review of #{number} at {head}',
        },
        g6: {
          label: 'security',
          header: 'g6-{verdict} {head}',
          verdicts: {
            APPROVE: 'approved',
            CHANGES: 'changes',
            WITHDRAWN: 'withdrawn',
          },
        },
      },
      exempt: [{ source: '^docs/', flags: '' }],
      scriptReadMarkdown: ['AGENTS.md', 'CLAUDE.md'],
      policy,
    } satisfies ProjectFile['review']);

  const freeze = policyOf({
    maxRounds: 2,
    default: ['g6'],
    classes: [
      {
        name: 'settings',
        paths: [{ source: '^\\.factory/[^/]+\\.ya?ml$', flags: '' }],
        gates: [],
      },
      { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
      {
        name: 'code',
        paths: [{ source: '^scripts/', flags: '' }],
        gates: ['g6'],
      },
    ],
  });

  const head = 'e'.repeat(40);
  const state = emptyState();
  const [, emptyGate] = subject(
    'pr:601',
    'review',
    { sha: head },
    {
      draft: false,
      reviewGates: [],
      reviewGuarded: false,
      labels: [],
      queueBlockers: [],
    },
  );
  const [, codePending] = subject(
    'pr:602',
    'review',
    { sha: head },
    {
      draft: false,
      reviewGates: ['g6'],
      reviewGuarded: true,
      labels: [],
      queueBlockers: ['gate'],
    },
  );
  const [, codeApproved] = subject(
    'pr:603',
    'review',
    { sha: head },
    {
      draft: false,
      reviewGates: ['g6'],
      reviewGuarded: true,
      g6Head: head,
      labels: [G6_APPROVAL],
      queueBlockers: [],
    },
  );
  const [, codeQueued] = subject(
    'pr:604',
    'queued',
    { sha: head },
    {
      draft: false,
      reviewGates: ['g6'],
      reviewGuarded: true,
      labels: ['queued'],
      queueBlockers: ['gate'],
    },
  );
  const [, unread] = subject(
    'pr:605',
    'review',
    { sha: head },
    {
      draft: false,
      reviewGates: null,
      reviewGuarded: null,
      labels: [],
    },
  );
  const [, labelledDocs] = subject(
    'pr:606',
    'review',
    { sha: head },
    {
      draft: false,
      reviewGates: [],
      reviewGuarded: false,
      labels: [PRODUCT.labels.needsG6],
    },
  );
  for (const one of [
    emptyGate,
    codePending,
    codeApproved,
    codeQueued,
    unread,
    labelledDocs,
  ])
    state.subjects[`pr:${one.id}`] = one;

  expect(pullKind(emptyGate, undefined, freeze)).toBe('approved');
  expect(pullKind(codePending, undefined, freeze)).toBe('review');
  expect(pullKind(codeApproved, undefined, freeze)).toBe('approved');
  expect(pullKind(codeQueued, undefined, freeze)).toBe('queued');
  // Unread paths fail closed until paths are read or G6 approves, including
  // pre-cutover subjects carrying reviewGuarded: false without reviewGates and
  // subjects with malformed reviewGates.
  expect(pullKind(unread, undefined, freeze)).toBe('review');
  const [, cutoverLegacy] = subject(
    'pr:607',
    'review',
    { sha: head },
    {
      draft: false,
      reviewGates: null,
      reviewGuarded: false,
      labels: [],
    },
  );
  const [, malformedGates] = subject(
    'pr:608',
    'review',
    { sha: head },
    {
      draft: false,
      reviewGates: ['bad'],
      reviewGuarded: false,
      labels: [],
    },
  );
  expect(pullKind(cutoverLegacy, undefined, freeze)).toBe('review');
  expect(pullKind(malformedGates, undefined, freeze)).toBe('review');
  // Label override keeps an empty-gate path in review waiting for G6.
  expect(pullKind(labelledDocs, undefined, freeze)).toBe('review');

  const lines = statusLines(input({ state, reviewPolicy: freeze })).join('\n');
  expect(lines).toContain('approved, not queued: #601');
  expect(lines).toContain('#603');
  expect(lines).toContain('#602');
  expect(lines).toContain('(waiting for G6)');
  expect(lines).toContain('in the merge queue: #604');
  // Under default: ['g6'], a queued PR with a gate blocker never reports waiting for G5.
  expect(lines).not.toContain('waiting for G5');

  // G6 CHANGES on a G6-only PR still reports changes.
  codePending.fields.headReviews = [
    {
      head,
      reviewer: 'G6',
      word: 'CHANGES',
      at: '2026-12-10T04:50:00Z',
      id: 12,
    },
  ];
  expect(pullKind(codePending, undefined, freeze)).toBe('changes');
});

test("an approved head not queued gives the merge job's own reason where it lands the product's pull requests (issue 316)", () => {
  const state = emptyState();
  const [key, pull] = subject(
    'pr:4131',
    'ready',
    { sha: HEAD },
    {
      draft: false,
      g5Head: HEAD,
      g5Verdict: 'APPROVE',
      // The collector reads only GitHub's checks: no Review gates pass yet.
      queueBlockers: ['gate'],
      labels: [],
    },
  );
  state.subjects[key] = pull;
  const said = (line: string, repo = PRODUCT.repo) => ({
    repo,
    said: { 4131: line },
  });
  const approved = (factoryMerge: StatusInput['factoryMerge']) =>
    statusLines(input({ state, factoryMerge })).find((line) =>
      line.startsWith('  approved, not queued:'),
    );
  expect(pullKind(pull)).toBe('approved');
  expect(approved(null)).toMatch(/#4131 .*\(missing passing review gate\)$/);
  expect(
    approved(
      said(
        '#4131 at aaaaaaaa: not merged, the contract runs are queued on aaaaaaaa, 3 heads ahead',
      ),
    ),
  ).toMatch(
    /#4131 .*\(the contract runs are queued on aaaaaaaa, 3 heads ahead\)$/,
  );
  expect(
    approved(
      said('#4131 at aaaaaaaa: not queued, merging main would conflict'),
    ),
  ).toMatch(/#4131 .*\(merging main would conflict\)$/);
  // A long one is clipped like the merge job's own list.
  expect(
    approved(said(`#4131 at aaaaaaaa: not merged, ${'x'.repeat(200)}`)),
  ).toMatch(/\(x{117}\.\.\.\)$/);
  // A line about an earlier head, or about another repository's pull request
  // of that number, does not speak for this one.
  expect(
    approved(
      said(
        '#4131 at bbbbbbbb: not merged, Factory CI result is failure on bbbbbbbb',
      ),
    ),
  ).toMatch(/\(missing passing review gate\)$/);
  expect(
    approved(
      said('#4131 at aaaaaaaa: not merged, it has the hold label', 'org/other'),
    ),
  ).toMatch(/\(missing passing review gate\)$/);
  // A merge job file from before it named its repository speaks of the
  // factory's, which is not this product's here.
  expect(
    approved({
      said: { 4131: '#4131 at aaaaaaaa: not merged, it has the hold label' },
    }),
  ).toMatch(/\(missing passing review gate\)$/);
  // Where the product is the factory's repository, that older file speaks
  // for it.
  expect(
    mergeJobReason(
      {
        said: { 4131: '#4131 at aaaaaaaa: not merged, it has the hold label' },
      },
      '4131',
      HEAD,
      FACTORY.repo,
    ),
  ).toBe('it has the hold label');
  // Only a refusal is a reason: a line that queued or merged the head speaks
  // of a pull request the collector has not yet seen leave this list.
  for (const line of [
    '#4131 at aaaaaaaa: queued (G5 approved, Factory CI result green)',
    '#4131 at aaaaaaaa: merged (G5 approved, Factory CI result green)',
  ])
    expect(approved(said(line))).toMatch(/\(missing passing review gate\)$/);
  // GitHub refusing a direct merge is a refusal too (G6 on #343).
  expect(
    approved(
      said(
        '#4131 at aaaaaaaa: merge refused by GitHub: Head branch was modified',
      ),
    ),
  ).toMatch(/\(merge refused by GitHub: Head branch was modified\)$/);
  expect(
    approved(said('#4131 at aaaaaaaa: not judged, could not read pulls/4131')),
  ).toMatch(/\(not judged, could not read pulls\/4131\)$/);

  // Pending fold-ins hold the head whatever else passes, so they stay named
  // beside the merge job's reason, which it reads before them (G6 on #343).
  pull.fields.headReviews = [
    {
      head: HEAD,
      reviewer: 'G5',
      word: 'APPROVE',
      at: '2026-12-12T11:19:48Z',
      id: 7650630295,
      foldIns: 2,
    },
  ];
  expect(pullKind(pull)).toBe('approved');
  expect(
    approved(
      said(
        '#4131 at aaaaaaaa: not merged, the contract runs are queued on aaaaaaaa, next in line',
      ),
    ),
  ).toMatch(
    /\(approved, fold-ins pending: 2 from G5; the contract runs are queued on aaaaaaaa, next in line\)$/,
  );
  // Once the merge job reaches them, it names the same, once.
  expect(
    approved(
      said(
        '#4131 at aaaaaaaa: not merged, approved, fold-ins pending: 2 from G5',
      ),
    ),
  ).toMatch(/\(approved, fold-ins pending: 2 from G5\)$/);
  // A pass older than the collector's read names another count: the
  // collector's alone.
  expect(
    approved(
      said(
        '#4131 at aaaaaaaa: not merged, approved, fold-ins pending: 1 from G5',
      ),
    ),
  ).toMatch(/\(approved, fold-ins pending: 2 from G5\)$/);
});

test('an approval that lists fold-in items reads as approved, fold-ins pending until the lead releases the head', () => {
  const state = emptyState();
  const [key, pull] = subject(
    'pr:4130',
    'ready',
    { sha: HEAD },
    {
      draft: false,
      g5Head: HEAD,
      g5Verdict: 'APPROVE',
      queueBlockers: [],
      labels: [],
      headReviews: [
        {
          head: HEAD,
          reviewer: 'G5',
          word: 'APPROVE',
          at: '2026-12-12T11:19:48Z',
          id: 7650630294,
          foldIns: 2,
        },
      ],
    },
  );
  state.subjects[key] = pull;
  const report = () => statusLines(input({ state })).join('\n');
  expect(pullKind(pull)).toBe('approved');
  expect(report()).toMatch(
    /approved, not queued: #4130 .*\(approved, fold-ins pending: 2 from G5\)/,
  );
  expect(report()).toContain(
    '#4130 G5 APPROVE, fold-ins pending (2) 11:19 UTC',
  );
  (
    pull.fields.headReviews as { foldInsDeferred?: true }[]
  )[0]!.foldInsDeferred = true;
  expect(report()).not.toContain('fold-ins pending');
  expect(report()).toContain('#4130 G5 APPROVE 11:19 UTC');
});

describe("on GitHub's merge queue, which shows in no label or draft (issue 166)", () => {
  onGitHubQueue();

  test("a pull request in the collector's read of the queue stands in the merge queue, and says where", () => {
    const state = emptyState();
    const [key, pull] = subject(
      'pr:4127',
      'ready',
      { sha: HEAD },
      {
        draft: false,
        g5Head: HEAD,
        g5Verdict: 'APPROVE',
        labels: [],
        queueEntry: 'queued',
      },
    );
    state.subjects[key] = pull;
    const report = () => statusLines(input({ state })).join('\n');
    expect(pullKind(pull)).toBe('queued');
    expect(report()).toContain(
      'in the merge queue: #4127 2 h ago (waiting its turn)',
    );
    pull.fields.queueEntry = 'checking';
    expect(pullKind(pull)).toBe('queued');
    expect(report()).toContain(
      'in the merge queue: #4127 2 h ago (tested or merging)',
    );
    expect(pullTrouble(pull)).toBeNull();
    // A queued pull request a reviewer has not approved still names them.
    pull.fields.reviewGuarded = true;
    expect(report()).toContain(
      'in the merge queue: #4127 2 h ago (waiting for G6)',
    );
    pull.fields.reviewGuarded = false;
    // Out of the queue, or no read of it recorded: where its reviews put it.
    for (const entry of ['none', undefined]) {
      pull.fields.queueEntry = entry;
      expect(pullKind(pull)).toBe('approved');
      expect(report()).not.toContain('in the merge queue: #4127');
    }
    // A label says nothing of GitHub's queue.
    pull.fields.labels = ['queued'];
    expect(pullKind(pull)).toBe('approved');
  });
});
