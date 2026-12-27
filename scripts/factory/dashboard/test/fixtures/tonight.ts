/**
 * A realistic `state.json` v1 and event log for the dashboard's tests and
 * browser checks: the factory on 2026-12-01 at about 10:55Z, as the mockups
 * showed it, in the exact shape Platform's step 1 writes. The task counts are
 * the real plan's; which tasks are done is made up.
 */
import type { FactoryEvent, FactoryState, Subject } from '../../src/types.ts';

export const NOW = Date.parse('2026-12-01T10:55:00Z');

const subjects: Subject[] = [
  // Needs you: two routine owner asks, one gated, and one for the lead only.
  {
    kind: 'ask',
    id: 'dashboard-push',
    title: 'Turn on phone alerts for new asks?',
    state: 'open',
    since: '2026-12-01T10:50:00Z',
    updated: '2026-12-01T10:50:00Z',
    role: 'lead',
    fields: {
      for: 'owner',
      question:
        'The dashboard can send a notification to your phone when something new needs you. It only ever shows the question.',
      options: [
        { id: 'yes', label: 'Turn them on' },
        { id: 'no', label: 'Not now' },
      ],
      recommend: 'yes',
      answer_kind: 'choice',
      context: 'file:.superpowers/program/factory/dashboard/design.md',
    },
  },
  {
    kind: 'ask',
    id: 'outlook-sign-in',
    title: 'Check the new sign-in email in Outlook',
    state: 'open',
    since: '2026-12-01T08:55:00Z',
    updated: '2026-12-01T08:55:00Z',
    role: 'lead',
    fields: {
      for: 'owner',
      question:
        'Send yourself a sign-in email. The logo, the accent stroke and the fonts should all show.',
      options: [
        { id: 'ok', label: 'Looks right' },
        { id: 'off', label: 'Something’s off' },
      ],
      answer_kind: 'choice',
    },
  },
  {
    kind: 'ask',
    id: 'staging-reset',
    title: 'One more staging allowance reset today?',
    state: 'open',
    since: '2026-12-01T10:44:00Z',
    updated: '2026-12-01T10:44:00Z',
    role: 'platform',
    fields: {
      for: 'owner',
      question:
        'R2 Class A on staging reached its cap again. Today’s 4 automatic resets are used; a 5th lets batch 7’s gate run now.',
      options: [
        { id: 'yes', label: 'Reset once more' },
        { id: 'wait', label: 'Wait for 00:00 UTC' },
      ],
      recommend: 'wait',
      answer_kind: 'choice',
      approval: 'standing-exception',
    },
  },
  {
    kind: 'ask',
    id: 'train-order',
    title: 'Which train goes first?',
    state: 'open',
    since: '2026-12-01T10:40:00Z',
    updated: '2026-12-01T10:40:00Z',
    role: 'rm',
    fields: {
      for: 'lead',
      question: 'Batch 7 or the guarded window?',
      options: [
        { id: '1', label: 'Batch 7' },
        { id: '2', label: 'Guarded window' },
      ],
      answer_kind: 'choice',
    },
  },

  // What is landing: one train in CI, PRs at each stage, two blocked.
  {
    kind: 'train',
    id: '232',
    title: 'Hand Train 232',
    state: 'ci',
    since: '2026-12-01T10:30:44Z',
    updated: '2026-12-01T10:52:00Z',
    eta: '2026-12-01T11:10:00Z',
    eta_by: 'collector:estimate',
    fields: {
      pr: 1401,
      members: [1378, 908, 985, 992, 1092, 993],
      head: 'ca36ebcc0a1b2c3d4e5f60718293a4b5c6d7e8f9',
    },
    notes: 2,
  },
  ...(
    [
      [
        231,
        'UI batch 6',
        '2026-12-01T10:23:13Z',
        'efd055fa4',
        [1360, 1383, 1385, 1384, 1393, 1396, 1361],
      ],
      [
        228,
        'Hand Train 228',
        '2026-12-01T08:48:14Z',
        '209388c61',
        [1348, 1349, 1335, 1351],
      ],
      [
        227,
        'Email images, R2 checks',
        '2026-12-01T08:33:11Z',
        'cea3803e7',
        [1368, 1374, 1373, 1375, 1376, 1377],
      ],
      [
        226,
        'Cost ceiling $41',
        '2026-12-01T07:27:29Z',
        'c2be0f63a',
        [787, 1258, 1333, 1350],
      ],
      [219, 'Hand Train 219', '2026-11-30T09:12:00Z', '83a61161b', [1218]],
    ] as const
  ).map(([n, title, at, sha, members]): Subject => ({
    kind: 'train',
    id: String(n),
    title,
    state: 'landed',
    since: at,
    updated: at,
    sha,
    fields: { members: [...members], head: sha },
  })),
  pr(
    1381,
    'An email-only account’s avatar shows its initial',
    'frontend-b',
    'review',
    '2026-12-01T09:20:00Z',
  ),
  pr(
    1405,
    'Staging’s hourly run moves to the Mac',
    'platform',
    'changes',
    '2026-12-01T10:31:00Z',
  ),
  pr(
    1399,
    'A red production smoke opens an issue',
    'platform',
    'approved',
    '2026-12-01T10:12:00Z',
    { eta: '2026-12-01T12:00:00Z' },
  ),
  pr(
    1398,
    'Sign-in smoke leaves Turnstile be',
    'platform',
    'approved',
    '2026-12-01T10:05:00Z',
    { eta: '2026-12-01T12:00:00Z' },
  ),
  pr(
    1386,
    'Docs: criterion coverage in trains',
    'backend-b',
    'ready',
    '2026-12-01T09:51:00Z',
    { eta: '2026-12-01T12:00:00Z' },
  ),
  pr(
    1390,
    'Batch 7’s exact combined bundle totals',
    'frontend-a',
    'checking',
    '2026-12-01T10:40:00Z',
    { eta: '2026-12-01T12:00:00Z' },
  ),
  pr(
    1397,
    'folder-move capture: choose Move to by keyboard',
    'design',
    'blocked',
    '2026-12-01T10:51:00Z',
    {
      eta: '2026-12-01T12:20:00Z',
      fields: {
        g5Verdict: 'APPROVE',
        reason: 'Repeats wait for the remote queue',
      },
    },
  ),
  pr(
    1357,
    'Editor top bar folds its actions into Tools',
    'frontend-b',
    'blocked',
    '2026-12-01T09:58:00Z',
    {
      fields: { reason: 'Breakpoint short at 1181 px' },
    },
  ),
  ...[1378, 908, 985, 992, 1092, 993].map((n) =>
    pr(
      n,
      `Member ${n} of train 232`,
      'platform',
      'in-train',
      '2026-12-01T10:30:44Z',
      { fields: { train: '232' } },
    ),
  ),

  // Production and staging.
  deploy(
    '4h',
    'c2be0f63a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4',
    '2026-12-01T07:55:00Z',
    '2026-12-01T08:02:00Z',
    '13/13',
    [226, 219],
    [787, 1258, 1333, 1350, 1218],
  ),
  deploy(
    '4j',
    '209388c61aa3d2b8e3f1c0b6f4d5e2a1b3c4d5e6',
    '2026-12-01T09:33:00Z',
    '2026-12-01T09:41:00Z',
    '13/13',
    [228],
    [1348, 1349, 1335, 1351],
  ),
  deploy(
    '4i',
    'cea3803e7b2b1f4f5a6b7c8d9e0f1a2b3c4d5e6f',
    '2026-12-01T08:51:00Z',
    '2026-12-01T08:58:00Z',
    '13/13',
    [227],
    [1368, 1374, 1373, 1375, 1376, 1377],
  ),
  // The collector's pointers to the current deploys, as Platform writes them:
  // not deploys of their own.
  {
    kind: 'deploy',
    id: 'production',
    title: 'Production runs deploy 4j: 209388c6',
    state: 'done',
    since: '2026-12-01T09:41:00Z',
    fields: {
      env: 'production',
      build: '209388c61aa3d2b8e3f1c0b6f4d5e2a1b3c4d5e6',
      deploy: 'deploy:4j',
      finished: '2026-12-01T09:41:00Z',
    },
  },
  {
    kind: 'deploy',
    id: 'staging',
    title: 'Staging runs efd055fa',
    state: 'done',
    since: '2026-12-01T10:31:00Z',
    fields: {
      env: 'staging',
      build: 'efd055fa4c3b2a1908f7e6d5c4b3a29180f7e6d5',
      finished: '2026-12-01T10:31:00Z',
    },
  },
  {
    kind: 'gate',
    id: '46628001',
    title: 'Gate on efd055fa',
    state: 'running',
    since: '2026-12-01T10:31:00Z',
    updated: '2026-12-01T10:31:00Z',
    sha: 'efd055fa4c3b2a1908f7e6d5c4b3a29180f7e6d5',
  },

  // Incidents in the last day, and one older that the views leave out.
  incident(
    'email-assets',
    'Email images and fonts did not load',
    'prod',
    'resolved',
    '2026-12-01T05:40:00Z',
    '2026-12-01T08:51:00Z',
    'The Worker answered /email/* first, so every image 404ed.',
    [1366, 1374],
  ),
  incident(
    'visual-drift',
    'Visual baselines behind main',
    'ci',
    'mitigated',
    '2026-12-01T09:40:00Z',
    null,
    'Admin screens changed without new references; one capture raced its focus.',
    [1396, 1397],
  ),
  incident(
    'ci-host-power',
    'CI host lost power',
    'ci',
    'resolved',
    '2026-12-01T03:46:00Z',
    '2026-12-01T03:48:00Z',
    'Power, for the second time tonight.',
    [],
  ),
  incident(
    'old-dns',
    'Staging DNS lapsed',
    'staging',
    'resolved',
    '2026-11-29T02:00:00Z',
    '2026-11-29T03:00:00Z',
    'A record expired.',
    [1101],
  ),

  // The plan: waves with their counts (the fold computes them), and tasks.
  {
    kind: 'issue',
    id: '41',
    state: 'open',
    title: 'Settings on one page',
    fields: {
      goal: true,
      goal_plan: {
        pull: 7,
        head: 'c'.repeat(40),
        filed: true,
        critical: ['read-model', 'page', 'docs'],
        steps: [
          [
            {
              key: 'read-model',
              title: 'Read the settings through one module',
              role: 'backend',
              size: 'M',
              depends: [],
              state: 'done',
              issue: '42',
              pr: null,
            },
          ],
          [
            {
              key: 'page',
              title: 'Show the settings on one page',
              role: 'frontend',
              size: 'S',
              depends: ['read-model'],
              state: 'running',
              issue: '43',
              pr: '1390',
            },
            {
              key: 'audit',
              title: 'Check the settings history',
              role: 'backend',
              size: 'M',
              depends: ['read-model'],
              state: 'blocked',
              issue: '45',
              pr: null,
            },
          ],
          [
            {
              key: 'docs',
              title: 'Document the settings page',
              role: 'backend',
              size: 'S',
              depends: ['page', 'read-model'],
              state: 'next',
              issue: '44',
              pr: null,
            },
          ],
        ],
      },
    },
  },
  wave(
    '0',
    'Wave 0 · Program infrastructure',
    'done',
    '2026-11-23',
    '2026-11-25',
    16,
    16,
  ),
  wave(
    '2a',
    'Wave 2a · Core and accounts',
    'running',
    '2026-11-25',
    '2026-12-03',
    109,
    97,
  ),
  wave(
    '2b',
    'Wave 2b · Sharing, search, sync',
    'next',
    null,
    '2026-12-12',
    50,
    0,
  ),
  ...tasks('2a', 'E1', 'Plans, billing, entitlements', 25, 25),
  ...tasks('2a', 'E2', 'Collaboration and sharing', 34, 31),
  ...tasks('2a', 'E7', 'Editor capabilities and content', 36, 30),
  ...tasks('2a', 'X1', 'Marketing site and large feature animations', 8, 7),
  ...tasks('2a', 'OPS', 'Wave operations', 6, 4),

  // Agents and slots: present in the state, not shown in phase 1.
  {
    kind: 'agent',
    id: 'design',
    title: 'Design',
    state: 'working',
    since: '2026-12-01T10:00:00Z',
  },
  {
    kind: 'slot',
    id: '1',
    title: 'Slot 1',
    state: 'held',
    since: '2026-12-01T10:40:00Z',
  },
];

function pr(
  n: number,
  title: string,
  role: string,
  state: string,
  since: string,
  extra: Partial<Subject> = {},
): Subject {
  return {
    kind: 'pr',
    id: String(n),
    title,
    role,
    state,
    since,
    updated: since,
    ...extra,
  };
}

function deploy(
  id: string,
  sha: string,
  started: string,
  finished: string,
  smoke: string,
  trains: number[],
  prs: number[],
): Subject {
  return {
    kind: 'deploy',
    id,
    title: `Deploy ${id}: ${sha.slice(0, 8)}`,
    state: 'done',
    since: finished,
    updated: finished,
    sha,
    fields: { env: 'production', sha, started, finished, smoke, trains, prs },
  };
}

function incident(
  slug: string,
  title: string,
  severity: string,
  state: string,
  detected: string,
  resolvedAt: string | null,
  summary: string,
  fix: number[],
): Subject {
  return {
    kind: 'incident',
    id: slug,
    title,
    state,
    since: resolvedAt ?? detected,
    updated: resolvedAt ?? detected,
    fields: {
      severity,
      summary,
      detected,
      ...(resolvedAt ? { resolved_at: resolvedAt } : {}),
      fix: fix.map((n) => `pr:acme/shop#${n}`),
    },
  };
}

function wave(
  id: string,
  title: string,
  state: string,
  started: string | null,
  target: string,
  total: number,
  done: number,
): Subject {
  return {
    kind: 'wave',
    id,
    title,
    state,
    since: started ? `${started}T00:00:00Z` : undefined,
    fields: {
      ...(started ? { started } : {}),
      target,
      tasks_total: total,
      tasks_done: done,
    },
  };
}

function tasks(
  wave: string,
  epic: string,
  epicTitle: string,
  total: number,
  done: number,
): Subject[] {
  return Array.from({ length: total }, (_, i) => ({
    kind: 'task',
    id: `${wave}-${epic}-${String(i + 1).padStart(2, '0')}`,
    title: `${epicTitle} task ${i + 1}`,
    state: i < done ? 'done' : i === done ? 'running' : 'next',
    fields: { wave, epic, epic_title: epicTitle },
  }));
}

export const events: FactoryEvent[] = [
  {
    v: 1,
    ts: '2026-12-01T10:23:13Z',
    by: 'collector:github',
    op: 'set',
    subject: 'train:231',
    state: 'landed',
    title: 'UI batch 6',
  },
  {
    v: 1,
    ts: '2026-12-01T10:30:44Z',
    by: 'collector:github',
    op: 'set',
    subject: 'train:232',
    state: 'open',
    title: 'Hand Train 232',
  },
  {
    v: 1,
    ts: '2026-12-01T10:31:00Z',
    by: 'collector:actions',
    op: 'set',
    subject: 'gate:46628001',
    state: 'running',
    title: 'Gate on efd055fa',
  },
  {
    v: 1,
    ts: '2026-12-01T10:40:00Z',
    by: 'frontend-a:79600f7f',
    op: 'set',
    subject: 'pr:1390',
    state: 'checking',
  },
  {
    v: 1,
    ts: '2026-12-01T10:44:00Z',
    by: 'collector:counters',
    op: 'ask',
    subject: 'ask:staging-reset',
    title: 'One more staging allowance reset today?',
  },
  {
    v: 1,
    ts: '2026-12-01T10:50:00Z',
    by: 'lead:db9944b3',
    op: 'ask',
    subject: 'ask:dashboard-push',
    title: 'Turn on phone alerts for new asks?',
  },
  {
    v: 1,
    ts: '2026-12-01T10:51:00Z',
    by: 'design:ed4538f3',
    op: 'set',
    subject: 'pr:1397',
    state: 'blocked',
    note: 'Repeats wait for the remote queue',
  },
  {
    v: 1,
    ts: '2026-12-01T10:52:00Z',
    by: 'collector:github',
    op: 'note',
    subject: 'train:232',
    note: 'CI shard 3 of 4 passed',
  },
  {
    v: 1,
    ts: '2026-12-01T10:53:58Z',
    by: 'collector:paseo',
    op: 'collect',
    subject: 'collector:paseo',
  },
];

/** PRs the fixture keeps as GitHub drafts. */
export const DRAFTS = ['pr:1381', 'pr:1405', 'pr:1390'];

/** The events as `events.jsonl` text, and the state pointing at its end. */
export function tonight(): { state: FactoryState; log: string } {
  const log = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  const state: FactoryState = {
    v: 1,
    generated_at: '2026-12-01T10:54:30Z',
    log_offset: Buffer.byteLength(log),
    log_id: 'inode:1183240',
    production: {
      deploy: 'deploy:4j',
      sha: '209388c61aa3d2b8e3f1c0b6f4d5e2a1b3c4d5e6',
      at: '2026-12-01T09:41:00Z',
    },
    staging: {
      deploy: 'gate:46628001',
      sha: 'efd055fa4c3b2a1908f7e6d5c4b3a29180f7e6d5',
      at: '2026-12-01T10:31:00Z',
    },
    collectors: {
      github: { ts: '2026-12-01T10:54:10Z', ok: true },
      actions: { ts: '2026-12-01T10:54:12Z', ok: true },
      paseo: { ts: '2026-12-01T10:53:58Z', ok: true },
      plan: { ts: '2026-12-01T10:54:00Z', ok: true },
    },
    // A copy each time, so a test or variant can change it freely.
    subjects: Object.fromEntries(
      structuredClone(subjects).map((subject) => [
        `${subject.kind}:${subject.id}`,
        subject,
      ]),
    ),
    asks_open: [
      'ask:dashboard-push',
      'ask:outlook-sign-in',
      'ask:staging-reset',
      'ask:train-order',
    ],
  };
  // This team keeps PRs draft until their train: a few here are drafts.
  for (const key of DRAFTS) {
    const subject = state.subjects![key]!;
    subject.fields = { ...subject.fields, draft: true };
  }
  return { state, log };
}
