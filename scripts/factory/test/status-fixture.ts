import { emptyState, type FactoryState, type SubjectState } from '../fold.ts';
import { type StatusInput } from '../status.ts';

// `crewmill status`: the owner's desk answers "how are things going" from
// live local state (Shop#3501). The subjects are shaped as the fold
// held them on 2026-12-10.

export const NOW = new Date('2026-12-10T08:30:00Z');

export function subject(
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

export const HEAD = 'a'.repeat(40);

export function world(): FactoryState {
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
        // A builder claimed it, so it carries a builder role label.
        task_role: 'backend',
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

export const input = (extra: Partial<StatusInput> = {}): StatusInput => ({
  state: world(),
  now: NOW,
  watch: ['ACTION builder-starved agent:frontend-a idle 20 177'],
  capacity: [
    'accounts:',
    '  claude: free',
    // `crewmill capacity` prints each account's projection under it (usage-projection.ts).
    '    weekly 37% used, pace line 46% (even pace 31%), burn unknown over 6 h and 1.2%/h over 24 h, projected 120% at reset (over 90%) | 18 open working sessions (running or idle, standing seats not counted) | cost per session-hour unknown',
    '    one more session at reset: unknown for every role',
    '  codex: limited until 2026-12-10T10:00:00Z (seen x, session y)',
    '    weekly unknown (no weekly reading) | open working sessions unknown | cost per session-hour unknown',
    'roles:',
    // Each role's line says where it would start and why (router.ts).
    '  reviewer would start on antigravity/gemini-4-neon: antigravity-gemini projects 30% at reset vs claude 139% (over target) (most headroom)',
    "  backend-a would start on codex/gpt-6.2-sol: codex has no weekly reading vs claude unknown (limited until 2026-12-10T10:00:00Z) (no reading: the role's own order)",
    "  backend-b would start on codex/gpt-6.2-sol: codex has no weekly reading vs claude unknown (limited until 2026-12-10T10:00:00Z) (no reading: the role's own order)",
    '  backend-c would wait: no account has room: codex has no weekly reading (limited until 2026-12-10T10:00:00Z), next reset 2026-12-10T10:00:00Z',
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
