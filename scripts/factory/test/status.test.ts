import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { emptyState, type FactoryState, type SubjectState } from '../fold.ts';
import {
  MAX_LINES,
  pullKind,
  pullTrouble,
  readFactoryMerge,
  statusLines,
  type StatusInput,
} from '../status.ts';
import { OPERATIONS_SUBJECT } from '../project-operations.ts';
import { capacityLines } from '../router.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { readWorkspaceSweepWaiting } from '../workspace-sweep.ts';

// `crewmill status`: the owner's desk answers "how are things going" from
// live local state (Shop#3501). The subjects are shaped as the fold
// held them on 2026-12-10.

const NOW = new Date('2026-12-10T08:30:00Z');

test('status summarizes a rolling week of tasks and ranks the three highest costs', () => {
  const base = {
    slot: 'backend-a',
    provider: 'codex',
    model: 'gpt-6.2-sol',
    at: NOW.toISOString(),
  };
  const lines = statusLines(
    input({
      taskCosts: [
        {
          ...base,
          issue: '100',
          cost: 16,
          elapsedMs: 3_600_000,
          unpricedRequests: 1,
        },
        { ...base, issue: '101', cost: 9, elapsedMs: 7_200_000 },
        { ...base, issue: '102', cost: 11, elapsedMs: 10_800_000 },
        { ...base, issue: '103', cost: 4, at: '2026-12-03T08:30:00Z' },
        { ...base, issue: '104', cost: null, elapsedMs: 14_400_000 },
        { ...base, issue: '105', cost: 99, at: '2026-12-03T08:29:59Z' },
        { ...base, issue: '106', cost: 99, at: '2026-12-10T08:30:01Z' },
      ],
    }),
  );
  expect(lines).toContain(
    'Tasks (last 7 days): 5 finished, median cost $10.00 (4 priced), median elapsed 2h 30m (4 timed)',
  );
  expect(lines).toContain(
    '  Highest cost: #100 backend-a $16.00 partial est. (1h 0m), #102 backend-a $11.00 est. (3h 0m), #101 backend-a $9.00 est. (2h 0m)',
  );
});

test('status lists open bugs and flakes without a configured builder label', () => {
  const state = emptyState();
  state.subjects = Object.fromEntries([
    subject('issue:33', 'open', {}, { bug: true, task_role: 'frontend' }),
    subject('issue:31', 'open', {}, { flaky: true, task_role: 'alpha-site' }),
    subject('issue:32', 'closed', {}, { flaky: true }),
    subject('issue:30', 'open', {}, { bug: true }),
    subject('issue:34', 'open', {}, { wave: '2b' }),
  ]);
  expect(statusLines(input({ state }))).toContain(
    'Open bugs and flakes without a builder label: #30, #31',
  );
  expect(statusLines(input({ state: emptyState() }))).toContain(
    'Open bugs and flakes without a builder label: none',
  );
});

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
});

test('status lists an issue whose pull request no session owns as claimable, train-priority first (issue 4400)', () => {
  const state = emptyState();
  const open = (id: string, fields: Record<string, unknown> = {}) =>
    subject(
      `issue:${id}`,
      'open',
      { title: `Task ${id}` },
      {
        task_role: 'backend',
        ...fields,
      },
    );
  state.subjects = Object.fromEntries([
    open('4321', { train_priority: true }),
    open('4400'),
    open('4500'),
    subject(
      'pr:4334',
      'draft',
      {},
      {
        refs: ['issue:4321'],
        branch: 'backend-b/issue-4321-x',
        owner: null,
        owner_role: 'backend-b',
      },
    ),
    subject(
      'pr:4501',
      'review',
      {},
      {
        refs: ['issue:4500'],
        branch: 'platform/issue-4500-x',
        owner: null,
      },
    ),
    subject(
      'pr:4401',
      'draft',
      {},
      {
        refs: ['issue:4400'],
        branch: 'backend-a/issue-4400-x',
        owner: 'c67ae972-1111-2222-3333-444444444444',
      },
    ),
  ]);
  const lines = statusLines(input({ state }));
  const at = lines.indexOf('Unowned PR, claimable: 2');
  expect(at).toBeGreaterThan(-1);
  expect(lines[at + 1]).toContain('#4321: PR #4334');
  expect(lines[at + 1]).toContain('offered first');
  expect(lines[at + 2]).toContain('#4500: PR #4501');
  // An issue that waits for a prerequisite is not claimable yet.
  state.subjects['issue:4500']!.fields.waiting_for_issues = ['4000'];
  expect(statusLines(input({ state }))).toContain('Unowned PR, claimable: 1');
  // An owned pull request keeps its issue out of the list.
  expect(lines.join('\n')).not.toContain('#4400: PR');
  expect(statusLines(input({ state: emptyState() }))).toContain(
    'Unowned PR, claimable: none',
  );
});

function subject(
  key: string,
  state: string | null,
  extra: Partial<SubjectState> = {},
  fields: Record<string, unknown> = {},
): [string, SubjectState] {
  const [kind, id] = key.split(':') as [SubjectState['kind'], string];
  return [
    key,
    {
      kind,
      id: id!,
      title: null,
      state,
      since: '2026-12-10T07:00:00Z',
      updated: '2026-12-10T07:00:00Z',
      sha: null,
      role: null,
      eta: null,
      eta_by: null,
      fields,
      links: [],
      notes: 0,
      ...extra,
    },
  ];
}

const HEAD = 'a'.repeat(40);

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

function world(): FactoryState {
  const state = emptyState();
  state.generated_at = '2026-12-10T08:29:00Z';
  state.main = {
    sha: '839c18e2855673b0',
    at: null,
    train: null,
    unreleased: null,
  };
  state.collectors = {
    github: { ts: '2026-12-10T08:29:00Z', ok: true, error: null },
    paseo: { ts: '2026-12-10T08:00:00Z', ok: true, error: null },
  };
  state.subjects = Object.fromEntries([
    subject(
      'issue:3069',
      'open',
      { title: 'Skip the late scheduled nightly' },
      {
        claimed_by: 'platform:1a2b3c4d',
        claim_until: '2026-12-10T10:00:00Z',
      },
    ),
    subject(
      'issue:1119',
      'open',
      { title: 'An expired claim' },
      {
        claimed_by: 'backend-b:86e357b4',
        claim_until: '2026-12-02T06:32:08Z',
      },
    ),
    subject(
      'pr:3500',
      'draft',
      { sha: HEAD, since: '2026-12-10T07:40:00Z' },
      {
        draft: false,
        labels: ['g6-approved', 'hold', 'no-task'],
        owner_role: 'platform',
        refs: ['issue:3069'],
        g5Head: HEAD,
        g5Verdict: 'APPROVE',
        ci: 'failure',
      },
    ),
    subject(
      'pr:3482',
      'draft',
      { sha: HEAD },
      { draft: true, owner_role: 'platform' },
    ),
    subject(
      'pr:3510',
      'review',
      { sha: HEAD },
      {
        draft: false,
        owner_role: 'backend-a',
        g5Head: 'b'.repeat(40),
        g5Verdict: 'APPROVE',
      },
    ),
    subject(
      'pr:3511',
      'review',
      { sha: HEAD },
      {
        draft: false,
        labels: ['queued'],
        owner_role: 'design',
        train: 'q3512',
      },
    ),
    subject(
      'train:q3512',
      'red',
      {},
      { checking: [3511], failed_jobs: 'checks-web' },
    ),
    subject(
      'train:pr-3474',
      'landed',
      {},
      { landed_at: '2026-12-10T06:58:02Z' },
    ),
    subject('pr:3474', 'landed', {}, { owner_role: 'backend-b' }),
    subject(
      'train:pr-3100',
      'landed',
      {},
      { landed_at: '2026-12-08T06:58:02Z' },
    ),
    subject(
      'incident:visual-shard4-oom',
      'mitigated',
      { title: 'Visual shard 4 OOM' },
      { severity: 'ci', summary: 'Visual shard 4 ran out of memory' },
    ),
    subject(
      'incident:old',
      'resolved',
      {},
      { severity: 'ci', summary: 'gone' },
    ),
    subject(
      'ask:r2-allocation',
      'open',
      { title: 'How much R2 for previews?', since: '2026-12-10T06:30:00Z' },
      { for: 'owner' },
    ),
    subject('agent:lead', 'working'),
    subject('agent:platform', 'idle'),
    subject('agent:g5', 'gone'),
  ]);
  state.asks_open = ['ask:r2-allocation'];
  return state;
}

const input = (extra: Partial<StatusInput> = {}): StatusInput => ({
  state: world(),
  now: NOW,
  watch: ['ACTION builder-starved agent:frontend-a idle 20 177'],
  capacity: [
    'accounts:',
    '  claude: free',
    // `crewmill capacity` prints each account's projection under it (usage-projection.ts).
    '    weekly 37% used, pace line 46% (even pace 31%), burn unknown over 6 h and 1.2%/h over 24 h, projected 120% at reset (over 90%) | 18 open factory sessions (running or idle) | cost per session-hour unknown',
    '    one more session at reset: unknown for every role',
    '  codex: limited until 2026-12-10T10:00:00Z (seen x, session y)',
    '    weekly unknown (no weekly reading) | open factory sessions unknown | cost per session-hour unknown',
    'roles:',
    // Each role's line says where it would start and why (router.ts).
    '  reviewer would start on antigravity/gemini-4-neon: antigravity-gemini projects 30% at reset vs claude 139% (over target) (most headroom)',
    "  backend-a would start on codex/gpt-6.2-sol: codex has no weekly reading vs claude unknown (limited until 2026-12-10T10:00:00Z) (no reading: the role's own order)",
    "  backend-b would start on codex/gpt-6.2-sol: codex has no weekly reading vs claude unknown (limited until 2026-12-10T10:00:00Z) (no reading: the role's own order)",
    '  backend-c would wait: no account has room: codex has no weekly reading (limited until 2026-12-10T10:00:00Z)',
  ],
  cost: {
    day: '2026-12-10',
    rows: [
      { role: 'lead', dollars: 29.01, estimated: 0, landed: 0 },
      { role: 'platform', dollars: 3.5, estimated: 0, landed: 4 },
      { role: 'unknown', dollars: 0, estimated: 0, landed: 3 },
    ],
    total: 32.51,
    landed: 7,
    snapshots: 8,
    tokens: {
      recorded: false,
      byRole: {},
      byProvider: {},
      sessions: {},
      estimated: {},
      estimatedByProvider: {},
      bySession: {},
      unreadable: {},
    },
    sessions: [],
    estimated: 0,
  },
  costAt: '2026-12-10T07:55:00Z',
  factoryMerge: {
    last: '2026-12-10T08:25:00Z',
    said: { 80: '#80 at aaaaaaaa: not merged, G5 has not reviewed aaaaaaaa' },
  },
  ...extra,
});

test('status reports a stuck desk and its replacement', () => {
  const state = world();
  const desk = subject('agent:lead', 'waiting')[1];
  const incident = {
    session: '12345678',
    account: 'antigravity-claude',
    until: '2026-12-10T13:30:00.000Z',
    observedAt: NOW.toISOString(),
  };
  state.subjects['agent:lead'] = desk;
  const input: StatusInput = {
    state,
    now: NOW,
    watch: [],
    capacity: [],
    cost: null,
    costAt: null,
    factoryMerge: null,
  };
  desk.fields.desk_limit = incident;
  expect(statusLines(input)).toContain(
    'Desk: stopped at the antigravity-claude usage limit until 2026-12-10T13:30:00.000Z.',
  );
  desk.fields.desk_limit = {
    ...incident,
    movedTo: 'claude',
    movedAt: NOW.toISOString(),
  };
  expect(statusLines(input)).toContain(
    'Desk: switched from antigravity-claude to claude at 2026-12-10T08:30:00.000Z after a usage limit.',
  );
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
  test('reports the closed session holding a claim and when it closed', () => {
    const report = input();
    const agent = report.state.subjects['agent:platform']!;
    agent.state = 'gone';
    Object.assign(agent.fields, {
      agent: '1a2b3c4d-1234-4321-abcd-123456789012',
      status: 'closed',
      closed_since: '2026-12-10T08:12:00Z',
    });
    expect(statusLines(report).join('\n')).toContain(
      'platform:1a2b3c4d (closed, holding #3069 since 08:12Z)',
    );
    agent.fields.agent = 'aabbccdd-1234-4321-abcd-123456789012';
    expect(statusLines(report).join('\n')).not.toContain(
      'closed, holding #3069',
    );
  });

  test('lists closed sessions Paseo still lists past the grace, and the claim each holds (issue 4967)', () => {
    const report = input();
    const held = '1a2b3c4d-1234-4321-abcd-123456789012';
    const left = 'b1c94814-1234-4321-abcd-123456789012';
    const fresh = 'e3105919-1234-4321-abcd-123456789012';
    report.state.subjects['agent:platform']!.fields.closed_sessions = [
      { id: held, since: '2026-12-10T08:12:00Z' },
    ];
    const [key, second] = subject(
      'agent:platform-f-2',
      null,
      {},
      {
        closed_sessions: [
          { id: left, since: '2026-12-10T06:32:00Z' },
          // Inside the 15-minute grace: not listed yet.
          { id: fresh, since: '2026-12-10T08:16:00Z' },
        ],
      },
    );
    report.state.subjects[key] = second;
    const lines = statusLines(report);
    const at = lines.indexOf(
      'Closed sessions still unarchived after 15 minutes: 2',
    );
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1, at + 3)).toEqual([
      '  platform-f-2 b1c94814 closed 2 h ago (since 2026-12-10T06:32Z), holding no claim',
      '  platform 1a2b3c4d closed 18 min ago (since 2026-12-10T08:12Z), holding #3069',
    ]);
    expect(lines.join('\n')).not.toContain('e3105919');
    // A role known only by its closed sessions adds no state to Sessions.
    expect(lines.find((line) => line.startsWith('Sessions: '))).not.toContain(
      'platform-f-2',
    );
    second.fields.closed_sessions = null;
    report.state.subjects['agent:platform']!.fields.closed_sessions = null;
    expect(statusLines(report).join('\n')).not.toContain(
      'Closed sessions still unarchived',
    );
  });

  test("keeps a waiting builder's expired claim on the In progress line while its session and pull request are live (issue 4254)", () => {
    const report = input();
    const id = '86e357b4-1234-4321-abcd-123456789012';
    const [agentKey, agent] = subject(
      'agent:backend-b',
      'idle',
      {},
      { agent: id },
    );
    const [prKey, pull] = subject(
      'pr:3600',
      'draft',
      { sha: HEAD },
      {
        draft: true,
        refs: [],
        closes: [1119],
        owner: id,
        owner_role: 'backend-b',
        foreign_head: false,
      },
    );
    report.state.subjects[agentKey] = agent;
    report.state.subjects[prKey] = pull;
    const text = statusLines(report).join('\n');
    expect(text).toContain('In progress: 2 claimed');
    expect(text).toContain(
      'issue 1119 backend-b:86e357b4: An expired claim -> #3600 draft',
    );
    // The session closes: the claim frees the issue at its time.
    agent.state = 'gone';
    expect(statusLines(report).join('\n')).toContain('In progress: 1 claimed');
    agent.state = 'idle';
    // A pull request of another role names the issue: it holds nothing.
    pull.fields.owner = 'cccccccc-1234-4321-abcd-123456789012';
    pull.fields.owner_role = 'platform';
    expect(statusLines(report).join('\n')).toContain('In progress: 1 claimed');
  });

  test('answers each question in one short report', () => {
    const lines = statusLines(input());
    const text = lines.join('\n');
    expect(lines.length).toBeLessThanOrEqual(MAX_LINES);
    expect(lines[0]).toBe(
      'Factory status at 2026-12-10T08:30Z: main 839c18e2, log folded 1 min ago; stale: paseo 30 min ago',
    );
    // Tasks in progress: live claims only, with their pull requests.
    expect(text).toContain('In progress: 1 claimed');
    expect(text).toContain(
      'issue 3069 platform:1a2b3c4d: Skip the late scheduled nightly -> #3500 approved',
    );
    expect(text).not.toContain('issue 1119');
    // Pull requests by where they stand, and the queue.
    expect(text).toContain(
      'Product pull requests open: 4 (1 review, 0 changes, 1 approved, 1 queued, 1 draft); queue drafts: 1',
    );
    expect(text).toContain('waiting for review: #3510 backend-a');
    expect(text).toContain('in the merge queue: #3511 design');
    // Landed in the last day only.
    expect(text).toContain(
      'Landed on main in the last 24 h: 1 (backend-b 1); latest #3474 at 06:58Z',
    );
    // Blocked or red.
    expect(text).toContain('#3500 platform: hold');
    expect(text).toContain('#3511 design: queue draft q3512 red (checks-web)');
    // This repository's pull requests, from the merge job.
    expect(text).toContain(
      'Factory repo pull requests: 1 open (merge job 5 min ago)',
    );
    expect(text).toContain('#80 at aaaaaaaa: not merged, G5 has not reviewed');
    // Incidents, asks and the watch.
    expect(text).toContain('Incidents: 1; open asks: 1; watch: 1 line(s)');
    expect(text).toContain('INCIDENT visual-shard4-oom mitigated (ci)');
    expect(text).not.toContain('incident old');
    expect(text).toContain('ask r2-allocation for owner 2 h ago');
    expect(text).toContain('ACTION builder-starved agent:frontend-a');
    // Sessions, capacity and cost.
    expect(text).toContain(
      'Sessions: working 1 (lead); idle 1 (platform); gone 1 (g5)',
    );
    expect(text).toContain(
      'Capacity: claude free, codex limited until 2026-12-10T10:00:00Z (seen x, session y)',
    );
    expect(text).toContain('codex/gpt-6.2-sol: backend-a, backend-b');
    expect(text).toContain('antigravity/gemini-4-neon: reviewer');
    expect(text).toContain('waiting for an account with room: backend-c');
    expect(text).toContain(
      'Cost today (UTC) so far: $32.51 by 07:55Z (8 snapshots); top: lead $29.01, platform $3.50; landed 7',
    );
  });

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
  });

  test('adds the list-price estimate for Codex and Antigravity to the cost', () => {
    const text = statusLines(
      input({
        cost: {
          day: '2026-12-10',
          rows: [
            { role: 'lead', dollars: 29.01, estimated: 0, landed: 0 },
            { role: 'platform', dollars: 3.5, estimated: 40, landed: 4 },
          ],
          sessions: [],
          total: 32.51,
          estimated: 40,
          landed: 4,
          snapshots: 8,
          tokens: {
            recorded: true,
            byRole: {},
            byProvider: {},
            sessions: {},
            estimated: {},
            estimatedByProvider: {},
            bySession: {},
            unreadable: {},
          },
        },
      }),
    ).join('\n');
    expect(text).toContain(
      'Cost today (UTC) so far: $72.51 ($32.51 Paseo, $40.00 list-price estimate for Codex and Antigravity) by 07:55Z (8 snapshots); top: platform $43.50, lead $29.01; landed 4',
    );
  });

  test('says plainly what it has not got', () => {
    const state = emptyState();
    const text = statusLines(
      input({
        state,
        watch: [],
        capacity: [],
        cost: null,
        costAt: null,
        factoryMerge: null,
      }),
    ).join('\n');
    expect(text).toContain('main ?, log folded never');
    expect(text).toContain('Blocked or red: none');
    expect(text).toContain(
      'Merge queue in the last 6 h: 0 landed, CI run counts unavailable',
    );
    expect(text).toContain(
      'Factory repo pull requests: the merge job has not run',
    );
    expect(text).toContain('Incidents: none; open asks: none; watch: clear');
    expect(text).toContain('Capacity: unknown');
    expect(text).toContain('Cost today (UTC): no snapshot yet today');
  });

  test('stays under the line limit however much there is', () => {
    const state = world();
    for (let n = 0; n < 200; n++) {
      const [key, one] = subject(
        `issue:${5000 + n}`,
        'open',
        { title: `Task ${n}` },
        { claimed_by: `platform:${n}`, claim_until: '2026-12-10T10:00:00Z' },
      );
      state.subjects[key] = one;
      const [prKey, pr] = subject(
        `pr:${6000 + n}`,
        'review',
        {},
        { draft: false, labels: ['hold'] },
      );
      state.subjects[prKey] = pr;
    }
    const lines = statusLines(
      input({
        state,
        watch: Array.from(
          { length: 50 },
          (_, n) => `ACTION x agent:${n} idle 1 1`,
        ),
      }),
    );
    expect(lines.length).toBeLessThanOrEqual(MAX_LINES);
    expect(lines.join('\n')).toContain('... and 192 more');
  });

  test('shortens its longest lists in their own place instead of cutting the end (issue 4842)', () => {
    const state = world();
    const add = (entries: [string, SubjectState][]) =>
      Object.assign(state.subjects, Object.fromEntries(entries));
    add(
      Array.from({ length: 20 }, (_, n) =>
        subject(
          `issue:${5000 + n}`,
          'open',
          { title: `Task ${n}` },
          {
            claimed_by: `platform:${n}`,
            claim_until: '2026-12-10T10:00:00Z',
          },
        ),
      ),
    );
    add(
      Array.from({ length: 7 }, (_, n) =>
        subject(`issue:${5100 + n}`, 'open', {}, { desk_handoff: 'waiting' }),
      ),
    );
    const said = Object.fromEntries(
      Array.from({ length: 8 }, (_, n) => [n, `#${n} at aaaaaaaa: not merged`]),
    );
    const watch = Array.from({ length: 9 }, (_, n) => `ACTION x agent:${n}`);
    const lines = statusLines(
      input({
        state,
        watch,
        factoryMerge: { last: '2026-12-10T08:25:00Z', said },
      }),
    );
    expect(lines).toHaveLength(MAX_LINES);
    expect(lines.at(-1)).toMatch(/^Cost today \(UTC\) so far: \$32\.51 /);
    // Every list still under its header, with what it left out counted there.
    const section = (header: string) => {
      const start = lines.findIndex((line) => line.startsWith(header));
      expect(start, header).toBeGreaterThanOrEqual(0);
      const rest = lines.slice(start + 1);
      const end = rest.findIndex((line) => !line.startsWith('  '));
      return rest.slice(0, end);
    };
    for (const [header, total] of [
      ['In progress: 21 claimed', 21],
      ['Desk holds: 7', 7],
      ['Factory repo pull requests: 8 open', 8],
      ['Incidents: 1; open asks: 1; watch: 9 line(s)', 11],
    ] as const) {
      const shown = section(header);
      const more = /^ {2}\.\.\. and (\d+) more$/.exec(shown.at(-1)!);
      expect(
        more ? shown.length - 1 + Number(more[1]) : shown.length,
        header,
      ).toBe(total);
    }
    // The longest list is the one that gave up lines.
    expect(section('In progress: 21 claimed').at(-1)).toMatch(/and \d+ more$/);
    expect(section('In progress: 21 claimed').length).toBeLessThan(10);
    // A short list gives up nothing while a longer one can.
    expect(section('Blocked or red: 2')).toHaveLength(2);
  });

  test('shows every section when all of them are full at once (issue 4842)', () => {
    const state = world();
    const add = (entries: [string, SubjectState][]) =>
      Object.assign(state.subjects, Object.fromEntries(entries));
    const many = (make: (n: number) => [string, SubjectState]) =>
      add(Array.from({ length: 30 }, (_, n) => make(n)));
    const sha = { sha: HEAD };
    const approved = { draft: false, g5Head: HEAD, g5Verdict: 'APPROVE' };
    add([
      subject(
        OPERATIONS_SUBJECT,
        'open',
        {},
        { reason: 'more seats', operator: 'lead', changed: ['builderSeats'] },
      ),
    ]);
    state.subjects['agent:lead']!.fields.desk_limit = {
      session: '12345678',
      account: 'claude',
      until: '2026-12-10T13:30:00.000Z',
      observedAt: NOW.toISOString(),
    };
    many((n) =>
      subject(`issue:${100 + n}`, 'open', {}, { task_role: 'nobody' }),
    );
    many((n) =>
      subject(
        `issue:${200 + n}`,
        'open',
        {},
        { claimed_by: `platform:${n}`, claim_until: '2026-12-10T10:00:00Z' },
      ),
    );
    many((n) =>
      subject(`issue:${300 + n}`, 'open', {}, { task_role: 'backend' }),
    );
    many((n) =>
      subject(
        `pr:${1300 + n}`,
        'draft',
        {},
        {
          draft: true,
          refs: [`issue:${300 + n}`],
          branch: 'backend-b/x',
          owner: null,
        },
      ),
    );
    many((n) =>
      subject(
        `pr:${1400 + n}`,
        'draft',
        {},
        {
          draft: true,
          branch: 'backend-a/y',
          owner_marker_problem: 'invalid markers',
        },
      ),
    );
    many((n) =>
      subject(`pr:${1500 + n}`, 'review', sha, {
        ...approved,
        labels: ['hold'],
        headReviews: [
          {
            head: HEAD,
            reviewer: 'G5',
            word: 'APPROVE',
            at: '2026-12-10T08:00:00Z',
            id: n + 1,
          },
        ],
      }),
    );
    many((n) =>
      subject(`pr:${1600 + n}`, 'review', sha, {
        ...approved,
        g5Head: 'b'.repeat(40),
        reviewCarry: { head: HEAD, g5: 'b'.repeat(40) },
      }),
    );
    many((n) =>
      subject(`pr:${1700 + n}`, 'draft', sha, {
        ...approved,
        draft: true,
        reviewGuarded: true,
      }),
    );
    add([
      subject(
        'issue:400',
        'open',
        {},
        { bundle: true, bundle_total: 30, bundle_closed: 0 },
      ),
    ]);
    many((n) => subject(`issue:${500 + n}`, 'open', {}, { issue_parent: 400 }));
    many((n) =>
      subject(`issue:${600 + n}`, 'open', {}, { desk_handoff: 'waiting' }),
    );
    many((n) =>
      subject(
        `ask:late-${n}`,
        'open',
        { title: 'Late', since: '2026-12-01T00:00:00Z' },
        { for: 'owner' },
      ),
    );
    state.asks_open = Array.from({ length: 30 }, (_, n) => `ask:late-${n}`);
    const lines = statusLines(
      input({
        state,
        factoryReleaseBlock: {
          installed: HEAD,
          target: 'b'.repeat(40),
          conclusion: 'failure',
        },
        reviewSessions: 'G5 3 active, 4 queued; G6 3 active, 2 queued',
        reviewQueue: [
          '  G5 queue: 1. shop#1 (4 min)',
          '  G6 queue: 1. shop#2 (4 min)',
          '  Next review pass within a minute',
        ],
        taskCosts: [
          {
            issue: '1',
            slot: 'backend-a',
            provider: 'claude',
            model: 'm',
            cost: 1,
            elapsedMs: 1,
            at: NOW.toISOString(),
          },
        ],
        mainSafety: 'Full CI on main: run 1 running',
        watch: Array.from({ length: 30 }, (_, n) => `ACTION x agent:${n}`),
        capacity: [
          'accounts:',
          '  claude: free',
          'roles:',
          ...Array.from(
            { length: 30 },
            (_, n) => `  role-${n} would start on model-${n}: why`,
          ),
        ],
        factoryMerge: {
          said: Object.fromEntries(
            Array.from({ length: 30 }, (_, n) => [n, `#${n} not merged`]),
          ),
        },
      }),
    );
    expect(lines.length).toBeLessThanOrEqual(MAX_LINES);
    for (const header of [
      'Factory status at',
      'Builder sessions:',
      'Operating settings updated',
      'Factory app stays at',
      'Desk: ',
      'Review sessions:',
      '  G5 queue:',
      '  G6 queue:',
      '  Next review pass',
      'Tasks (last 7 days)',
      'Open bugs and flakes',
      'No seat can start:',
      'Builder PRs without an owner marker:',
      'Builder PRs with invalid owner markers:',
      'Unowned PR, claimable:',
      'In progress:',
      'Product pull requests open:',
      '  waiting for review:',
      '  approved, not queued:',
      '  in the merge queue:',
      '  drafts waiting for review:',
      '  queue drafts:',
      'Landed on main',
      '  Merge queue in the last 6 h:',
      'Full CI on main:',
      'Blocked or red:',
      'Factory repo pull requests:',
      'Bundles:',
      'Desk holds:',
      'Overdue owner decisions:',
      'Incidents:',
      'Sessions:',
      'Capacity:',
      'Cost today (UTC) so far:',
    ])
      expect(
        lines.some((line) => line.startsWith(header)),
        header,
      ).toBe(true);
    // A list with no header above it says what it left out.
    for (const what of [
      'review verdicts',
      'carried approvals',
      'model entries',
    ])
      expect(lines.join('\n')).toMatch(new RegExp(`\\d+( more)? ${what}`));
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
    });
  });
});

// The status reads the lines `crewmill capacity` prints, so it is checked on
// the router's own output, not a copy of its format.
test("the capacity line groups the router's own output by entry", () => {
  const sol = {
    provider: 'codex',
    model: 'gpt-6.2-sol',
    thinking: 'high',
    mode: 'auto-review',
  };
  const opus = {
    provider: 'claude',
    model: 'claude-opus-5-5',
    thinking: 'high',
    mode: 'auto',
  };
  const limit = {
    until: '2026-12-10T10:00:00.000Z',
    seen: NOW.toISOString(),
    session: 'deadbeef',
  };
  const capacity = capacityLines(
    { 'backend-a': [opus, sol], 'backend-b': [opus, sol], design: [opus] },
    { claude: limit },
    NOW,
    [
      {
        account: 'codex',
        window: '5-hour',
        usedPct: 90,
        resetsAt: '2026-12-10T12:00:00.000Z',
        observedAt: NOW.toISOString(),
      },
    ],
  );
  const text = statusLines(input({ capacity })).join('\n');
  expect(text).toContain(
    'waiting for an account with room: backend-a, backend-b',
  );
  expect(text).toContain('claude/claude-opus-5-5: design');
});

describe('finished workspaces the sweep left waiting (issue 4904)', () => {
  test('shows the count and the top three reasons, the quick lane included, from the sweep state', () => {
    const root = testTempDir('status-sweep-');
    expect(readWorkspaceSweepWaiting(root)).toBeNull();
    expect(
      statusLines(input({ state: world(), workspaceSweep: null })),
    ).toContain('Finished workspaces waiting: no workspace sweep report yet');

    writeFileSync(
      join(root, 'workspace-sweep.json'),
      JSON.stringify({
        armed: true,
        waiting: {
          at: '2026-12-10T08:14:00.000Z',
          workspaces: {
            wks_a: 'changed in the last 48 h',
            wks_b: 'changed in the last 48 h',
            wks_c: 'changed in the last 48 h',
            wks_d: 'listed for the next quick pass',
            wks_e: 'listed for the next quick pass',
            wks_f: 'worktree is locked',
            wks_g: 'a process left running in it has it open',
            wks_h: 7,
          },
        },
      }),
    );
    const waiting = readWorkspaceSweepWaiting(root);
    expect(waiting).toEqual({
      at: '2026-12-10T08:14:00.000Z',
      count: 7,
      reasons: [
        ['changed in the last 48 h', 3],
        ['listed for the next quick pass', 2],
        ['a process left running in it has it open', 1],
        ['worktree is locked', 1],
      ],
    });
    expect(
      statusLines(input({ state: world(), workspaceSweep: waiting })),
    ).toContain(
      'Finished workspaces waiting: 7 at 08:14Z (changed in the last 48 h 3, listed for the next quick pass 2, a process left running in it has it open 1, 1 other reason)',
    );
    // No line at all when the caller has no sweep to read.
    expect(statusLines(input({ state: world() })).join('\n')).not.toContain(
      'Finished workspaces waiting',
    );
  });
});
