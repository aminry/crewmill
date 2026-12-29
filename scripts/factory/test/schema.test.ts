import { describe, expect, test } from 'vitest';
import { applyEvent, emptyState } from '../fold.ts';
import {
  COLLECTOR_FIELDS,
  eventProblem,
  isQueueOutageIncident,
  MAX_TEXT,
  mayWriteQueueOutageIncident,
  parseSubject,
  parseWriter,
  QUEUE_OUTAGE_COLLECTOR,
  stamp,
  stateAllowed,
  textProblem,
} from '../schema.ts';

const base = {
  v: 1,
  ts: '2026-12-01T10:41:07Z',
  by: 'platform:b1b75648',
  op: 'set',
  subject: 'pr:1378',
};

// Built at run time so this file never holds a token-shaped literal itself.
const fakeGitHubToken = [
  'ghp',
  '_',
  'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
].join('');

describe('the secret check covers every text field (G5 second pass)', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['note', { note: `token ${fakeGitHubToken}` }],
    ['title', { title: fakeGitHubToken }],
    ['links', { links: [`url:https://example.com/?t=${fakeGitHubToken}`] }],
    ['a string in fields', { fields: { summary: fakeGitHubToken } }],
    ['a nested string in fields', { fields: { a: { b: [fakeGitHubToken] } } }],
    ['a key in fields', { fields: { [fakeGitHubToken]: 1 } }],
  ];
  test.each(cases)('refuses a GitHub token in %s', (_, extra) => {
    expect(eventProblem({ ...base, ...extra })).toMatch(/GitHub token/);
  });

  test.each([
    ['a Stripe key', ['sk', '_live_', '4eC39HqLyjWDarjtT1zdp7dc'].join('')],
    ['a private key', '-----BEGIN OPENSSH PRIVATE KEY-----'],
    ['a bearer credential', 'Authorization: Bearer abcdefghijklmnop1234'],
    [
      'a Cloudflare API token',
      ['Abc123', 'defGHI456jklMNO789pqrSTU012vwx', 'YZ_-'].join(''),
    ],
    [
      'a Cloudflare global API key',
      ['0123456789', 'abcdef'].join('').repeat(2) + '01234',
    ],
    ['a JSON Web Token', ['eyJhbGciOiJI', '.eyJzdWIiOiIx', '.sig'].join('')],
  ])('refuses %s', (name, text) => {
    expect(textProblem('note', text)).toContain(name);
  });

  test('refuses a credential passed as a flag with a space (G6, #1413)', () => {
    expect(
      textProblem('command', 'node x.mjs --token abcdefgh12345678'),
    ).toContain('a credential flag');
    expect(
      textProblem('command', 'pnpm pr:check --lane tests-program'),
    ).toBeUndefined();
  });

  test('passes ordinary notes, full commit IDs and Paseo agent IDs', () => {
    for (const text of [
      'G5+G6 on exact head; block on 209388c6',
      '9857426d907f3f2aafe400652d27e2b66dc32fa0',
      'agent ce9fc68e-2a15-4e02-bd88-5ed31d6b6563 asked',
      'feat/do-duration-guard-trigger, run 46639541700',
    ])
      expect(textProblem('note', text)).toBeUndefined();
  });

  test('limits every string to the maximum length', () => {
    expect(textProblem('note', 'x'.repeat(MAX_TEXT))).toBeUndefined();
    expect(textProblem('note', 'x'.repeat(MAX_TEXT + 1))).toMatch(/file/);
    expect(
      eventProblem({ ...base, fields: { summary: 'x'.repeat(MAX_TEXT + 1) } }),
    ).toMatch(/fields.summary is 501 characters/);
  });
});

describe('writers', () => {
  test('agents, collectors and the seed', () => {
    expect(parseWriter('platform:b1b75648')).toEqual({
      type: 'agent',
      role: 'platform',
    });
    expect(parseWriter('collector:github')).toEqual({
      type: 'collector',
      name: 'github',
    });
    expect(parseWriter('seed')).toEqual({ type: 'seed' });
  });

  test('accepts owner:<device> only on ask resolve with valid passkey fields (G6 High 2)', () => {
    expect(parseWriter('owner:iphone')).toEqual({
      type: 'owner',
      device: 'iphone',
    });
    expect(parseWriter('owner:BAD_DEVICE')).toMatch(/not valid/);
    // Without fields.passkey, an owner resolve is refused.
    expect(
      eventProblem({
        ...base,
        op: 'resolve',
        subject: 'ask:x',
        by: 'owner:iphone',
        fields: { answer: '1' },
      }),
    ).toMatch(/passkey/);
    // Owner may never write non-resolve ops (e.g. set/note/ask).
    expect(
      eventProblem({
        ...base,
        op: 'set',
        subject: 'pr:12',
        by: 'owner:iphone',
        state: 'ready',
      }),
    ).toMatch(/passkey/);
    // Agents may never attach fields.passkey.
    expect(
      eventProblem({
        ...base,
        op: 'resolve',
        subject: 'ask:x',
        by: 'lead:12345678',
        fields: { answer: '1', passkey: {} },
      }),
    ).toMatch(/only an owner resolve/);
  });

  test('a withdraw is for an ask, and needs a reason', () => {
    const withdraw = {
      ...base,
      op: 'withdraw',
      subject: 'ask:acl',
      fields: { reason: 'overtaken by events' },
    };
    expect(eventProblem(withdraw)).toBeUndefined();
    expect(eventProblem({ ...withdraw, fields: {} })).toMatch(/fields\.reason/);
    expect(eventProblem({ ...withdraw, fields: { reason: '  ' } })).toMatch(
      /fields\.reason/,
    );
    expect(eventProblem({ ...withdraw, subject: 'pr:5' })).toMatch(
      /only for ask subjects/,
    );
    // An ask's state moves only through its own ops, never by `set`.
    expect(
      eventProblem({ ...base, subject: 'ask:acl', state: 'withdrawn' }),
    ).toMatch(/only through/);
  });

  test('refuses an unknown role, a malformed agent ID or a missing by', () => {
    expect(parseWriter('intern:b1b75648')).toMatch(/roster/);
    expect(parseWriter('platform:B1B7')).toMatch(/8 hex/);
    expect(parseWriter(undefined)).toMatch(/missing/);
  });
});

describe('events', () => {
  test('accepts the design note example', () => {
    expect(
      eventProblem({
        ...base,
        state: 'ready',
        role: 'platform',
        sha: '9857426d907f3f2aafe400652d27e2b66dc32fa0',
        title: 'Share the account R2 Class A million 540,000 / 460,000',
        note: 'G5+G6 on exact head; block on 209388c6',
        fields: { guarded: true, window: 'guarded-2' },
        links: [
          'pr:acme/shop#1378',
          'run:46620611560',
          'file:.superpowers/program/factory/x.md',
        ],
      }),
    ).toBeUndefined();
  });

  test.each([
    [{ ts: '2026-12-01T10:41:07.123Z' }, /UTC time/],
    [{ v: 2 }, /version/],
    [{ op: 'delete' }, /op/],
    [{ subject: 'pr:abc' }, /never have/],
    [{ subject: 'build:1' }, /kind/],
    [{ state: 'merged' }, /not a pr state/],
    [{ sha: '9857426d' }, /40-digit/],
    [{ links: ['https://example.com'] }, /link/],
    [{ extra: 1 }, /unknown property/],
    [{ subject: 'wave:2a', state: 'done' }, /computed/],
    [{ subject: 'ask:x', state: 'open' }, /only through/],
    [
      { op: 'note', subject: 'ask:x', fields: { approval: null } },
      /may not change fields/,
    ],
    [
      { op: 'note', subject: 'ask:x', title: 'Rewritten' },
      /may not change fields/,
    ],
    [{ op: 'note', subject: 'ask:x', role: 'lead' }, /may not change fields/],
    [
      { op: 'note', subject: 'ask:x', sha: 'a'.repeat(40) },
      /may not change fields/,
    ],
    [
      { op: 'note', subject: 'ask:x', eta: '2026-12-10T06:00:00Z' },
      /may not change fields/,
    ],
    [{ op: 'collect', subject: 'collector:github' }, /only a collector/],
  ])('refuses %j', (extra, reason) => {
    expect(eventProblem({ ...base, ...extra })).toMatch(reason);
  });

  test('allows a plain note with links on an ask without fields or title', () => {
    expect(
      eventProblem({
        v: 1,
        ts: '2026-12-01T10:41:07Z',
        by: 'platform:401efc3d',
        op: 'note',
        subject: 'ask:x',
        note: 'Added context link.',
        links: ['issue:2603'],
      }),
    ).toBeUndefined();
  });

  test('asks carry the fields the dashboard renders (Design 5)', () => {
    const ask = {
      ...base,
      op: 'ask',
      subject: 'ask:r2-ceiling',
      fields: {
        for: 'lead',
        question: 'Raise the staging R2 Class A allocation?',
        answer_kind: 'choice',
        options: [
          { id: '1', label: 'Raise to 600,000' },
          { id: '2', label: 'Keep' },
        ],
        recommend: '1',
        context: 'file:.superpowers/program/x.md',
      },
    };
    expect(eventProblem(ask)).toBeUndefined();
    expect(
      eventProblem({ ...ask, fields: { ...ask.fields, recommend: '3' } }),
    ).toMatch(/recommended/);
    expect(
      eventProblem({
        ...ask,
        fields: { ...ask.fields, options: [{ id: '1', label: 'a' }] },
      }),
    ).toMatch(/two options/);
    expect(
      eventProblem({ ...ask, fields: { ...ask.fields, for: 'g5' } }),
    ).toMatch(/for/);
    expect(
      eventProblem({
        ...ask,
        fields: { ...ask.fields, context: 'https://x.example' },
      }),
    ).toMatch(/file:/);
    expect(
      eventProblem({
        ...ask,
        fields: {
          ...ask.fields,
          summary: 'Plain summary of the allocation trade-off.',
          recommend_why: 'Avoids blocking batch 7.',
          context:
            'url:https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
        },
        links: [
          'issue:3621',
          'issue:3621#issuecomment-7869187002',
          'comment:7869187002',
        ],
      }),
    ).toBeUndefined();
    expect(
      eventProblem({
        ...ask,
        fields: { ...ask.fields, summary: '   ' },
      }),
    ).toMatch(/summary/);
    expect(
      eventProblem({
        ...ask,
        fields: {
          for: 'owner',
          question: 'Q?',
          answer_kind: 'choice',
          options: [
            { id: '1', label: 'A' },
            { id: '2', label: 'B' },
          ],
          recommend_why: 'No recommendation set',
        },
      }),
    ).toMatch(/recommend_why/);
  });
});

test('subjects', () => {
  expect(parseSubject('task:2b-E7-02')).toEqual({
    kind: 'task',
    id: '2b-E7-02',
  });
  expect(parseSubject('deploy:4j')).toEqual({ kind: 'deploy', id: '4j' });
  expect(parseSubject('pr')).toMatch(/kind/);
});

test('who may set which state (section 10.1)', () => {
  const agent = { type: 'agent', role: 'platform' } as const;
  const collector = { type: 'collector', name: 'github' } as const;
  expect(stateAllowed(agent, 'pr', 'ready', 'review')).toBe(true);
  expect(stateAllowed(agent, 'pr', 'landed', 'ready')).toBe(false);
  expect(stateAllowed(collector, 'pr', 'landed', 'ready')).toBe(true);
  expect(stateAllowed(collector, 'pr', 'approved', 'ready')).toBe(false);
  expect(stateAllowed(collector, 'pr', 'draft', null)).toBe(true);
  expect(stateAllowed(collector, 'pr', 'review', 'ready')).toBe(false);
  expect(stateAllowed(collector, 'pr', 'review', 'landed')).toBe(false);
  expect(stateAllowed(collector, 'pr', 'review', 'closed')).toBe(true);
  expect(
    stateAllowed(
      { type: 'collector', name: 'history' },
      'pr',
      'review',
      'closed',
    ),
  ).toBe(false);
  expect(stateAllowed(collector, 'task', 'done', 'running')).toBe(true);
  expect(stateAllowed(collector, 'task', 'claimed', 'next')).toBe(false);
  expect(stateAllowed(agent, 'task', 'claimed', 'next')).toBe(true);
  expect(stateAllowed(agent, 'gate', 'passed', 'running')).toBe(false);
});

test('agents cannot write collector-owned fields such as deferred_label (factory#24 G5 N1)', () => {
  expect(COLLECTOR_FIELDS.has('deferred_label')).toBe(true);
  const state = emptyState();
  expect(
    applyEvent(state, {
      v: 1,
      ts: '2026-12-01T10:00:00Z',
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:1281',
      state: 'open',
      fields: { deferred_label: 'after-2b' },
    }),
  ).toEqual([]);
  const problems = applyEvent(state, {
    v: 1,
    ts: '2026-12-01T10:01:00Z',
    by: 'platform:401efc3d',
    op: 'set',
    subject: 'issue:1281',
    fields: { deferred_label: null },
  });
  expect(problems.join('\n')).toMatch(/deferred_label/);
  expect(state.subjects['issue:1281']?.fields.deferred_label).toBe('after-2b');
});

test('an agent cannot forge an ended dependency, which frees its dependent at a start (issue 253)', () => {
  expect(COLLECTOR_FIELDS.has('dependency_ends')).toBe(true);
  expect(COLLECTOR_FIELDS.has('dependencies_seen_ended')).toBe(true);
  const state = emptyState();
  const problems = applyEvent(state, {
    v: 1,
    ts: '2026-12-01T10:01:00Z',
    by: 'platform:401efc3d',
    op: 'set',
    subject: 'issue:20',
    state: 'open',
    fields: {
      dependency_ends: [{ issue: '12', by: 'landed', pr: '41' }],
      dependencies_seen_ended: ['12'],
    },
  });
  expect(problems.join('\n')).toMatch(/dependency_ends/);
  expect(problems.join('\n')).toMatch(/dependencies_seen_ended/);
  expect(state.subjects['issue:20']?.fields.dependency_ends).toBeUndefined();
  expect(
    state.subjects['issue:20']?.fields.dependencies_seen_ended,
  ).toBeUndefined();
});

test("an agent cannot forge or clear the collector's activity mark (issue 4254, G6)", () => {
  expect(COLLECTOR_FIELDS.has('active_at')).toBe(true);
  const state = emptyState();
  const event = {
    v: 1 as const,
    ts: '2026-12-01T10:00:00Z',
    op: 'set' as const,
    subject: 'agent:backend-a',
  };
  expect(
    applyEvent(state, {
      ...event,
      by: 'collector:paseo',
      state: 'idle',
      fields: { active_at: '2026-12-01T10:00:00.000Z' },
    }),
  ).toEqual([]);
  for (const value of ['2099-01-01T00:00:00Z', null]) {
    const problems = applyEvent(state, {
      ...event,
      by: 'platform:401efc3d',
      fields: { active_at: value },
    });
    expect(problems.join('\n')).toMatch(/active_at/);
  }
  expect(state.subjects['agent:backend-a']?.fields.active_at).toBe(
    '2026-12-01T10:00:00.000Z',
  );
});

test('only a collector can date the check facts on a pull request', () => {
  expect(COLLECTOR_FIELDS.has('checksReadAt')).toBe(true);
  const state = emptyState();
  const event = { ...base, v: 1 as const, op: 'set' as const };
  const checksReadAt = Date.parse(event.ts);
  expect(
    applyEvent(state, {
      ...event,
      by: 'collector:github',
      fields: { checksReadAt },
    }),
  ).toEqual([]);
  for (const value of [checksReadAt + 120_000, checksReadAt - 1, null]) {
    const ignored = applyEvent(state, {
      ...event,
      fields: { checksReadAt: value },
    });
    expect(ignored.join(' ')).toContain('checksReadAt');
    expect(state.subjects[event.subject]!.fields.checksReadAt).toBe(
      checksReadAt,
    );
  }
});

test('only a collector can write or clear the dashboard session listing', () => {
  expect(COLLECTOR_FIELDS.has('session_details')).toBe(true);
  const state = emptyState();
  const event = {
    v: 1 as const,
    ts: '2026-12-01T10:00:00Z',
    op: 'set' as const,
    subject: 'agent:backend-a',
  };
  const details = [
    { id: '12345678-1111-4222-8333-444444444444', status: 'idle' },
  ];
  expect(
    applyEvent(state, {
      ...event,
      by: 'collector:paseo',
      state: 'idle',
      fields: { session_details: details },
    }),
  ).toEqual([]);
  for (const value of [[{ ...details[0], status: 'error' }], null]) {
    expect(
      applyEvent(state, {
        ...event,
        by: 'platform:401efc3d',
        fields: { session_details: value },
      }),
    ).toContain('only a collector writes fields.session_details');
  }
  expect(state.subjects['agent:backend-a']?.fields.session_details).toEqual(
    details,
  );
});

test('only a collector can write or clear exact-head review facts', () => {
  const state = emptyState();
  const head = 'a'.repeat(40);
  const verdict = {
    head,
    reviewer: 'G5',
    word: 'CHANGES',
    at: '2026-12-01T10:00:00.000Z',
    id: 123,
  };
  const event = {
    v: 1 as const,
    ts: '2026-12-01T10:00:00Z',
    op: 'set' as const,
    subject: 'pr:4007',
  };
  expect(
    applyEvent(state, {
      ...event,
      by: 'collector:github',
      fields: { headReviews: [verdict] },
    }),
  ).toEqual([]);
  for (const headReviews of [[{ ...verdict, word: 'APPROVE' }], [], null]) {
    const problems = applyEvent(state, {
      ...event,
      ts: '2026-12-01T10:01:00Z',
      by: 'platform:401efc3d',
      fields: { headReviews },
    });
    expect(problems.join('\n')).toMatch(/headReviews/);
    expect(state.subjects['pr:4007']?.fields.headReviews).toEqual([verdict]);
  }
});

test('stamps the clock to the second, in UTC', () => {
  expect(stamp(new Date('2026-12-01T10:41:07.987Z'))).toBe(
    '2026-12-01T10:41:07Z',
  );
});

describe('queue-gate outage incident authority', () => {
  const lead = { type: 'agent', role: 'lead' } as const;
  const builder = { type: 'agent', role: 'platform' } as const;
  const rm = { type: 'agent', role: 'rm' } as const;
  const g5 = { type: 'agent', role: 'g5' } as const;
  const g6 = { type: 'agent', role: 'g6' } as const;
  const budgetCollector = {
    type: 'collector',
    name: QUEUE_OUTAGE_COLLECTOR,
  } as const;
  const githubCollector = { type: 'collector', name: 'github' } as const;
  const seed = { type: 'seed' } as const;
  const owner = { type: 'owner', device: 'macbook' } as const;

  test('identifies only queue-gate outage incident subjects', () => {
    expect(isQueueOutageIncident('incident:actions-budget-quota')).toBe(true);
    expect(
      isQueueOutageIncident('incident:actions-budget-quota-20261217'),
    ).toBe(true);
    expect(isQueueOutageIncident('incident:remote-test-line')).toBe(true);
    expect(isQueueOutageIncident('incident:remote-test-line-20261217')).toBe(
      true,
    );
    expect(isQueueOutageIncident('incident:actions-budget-quotas')).toBe(false);
    expect(isQueueOutageIncident('incident:remote-test-lines')).toBe(false);
    expect(isQueueOutageIncident('incident:unrelated-ci-attribution')).toBe(
      false,
    );
    expect(isQueueOutageIncident('pr:123')).toBe(false);
  });

  test('restricts outage incident writes and states to lead and collector:actions-budget', () => {
    for (const id of [
      'actions-budget-quota',
      'actions-budget-quota-20261217',
      'remote-test-line',
      'remote-test-line-20261217',
    ]) {
      expect(mayWriteQueueOutageIncident(lead, id)).toBe(true);
      for (const state of ['open', 'mitigated', 'resolved'])
        expect(stateAllowed(lead, 'incident', state, null, id)).toBe(true);
      for (const denied of [
        builder,
        rm,
        g5,
        g6,
        githubCollector,
        seed,
        owner,
      ]) {
        expect(mayWriteQueueOutageIncident(denied, id)).toBe(false);
        for (const state of ['open', 'mitigated', 'resolved'])
          expect(stateAllowed(denied, 'incident', state, null, id)).toBe(false);
      }
    }

    // collector:actions-budget only owns actions-budget-quota* open/resolved.
    expect(
      mayWriteQueueOutageIncident(
        budgetCollector,
        'actions-budget-quota-20261217',
      ),
    ).toBe(true);
    expect(
      stateAllowed(
        budgetCollector,
        'incident',
        'open',
        null,
        'actions-budget-quota-20261217',
      ),
    ).toBe(true);
    expect(
      stateAllowed(
        budgetCollector,
        'incident',
        'resolved',
        'open',
        'actions-budget-quota-20261217',
      ),
    ).toBe(true);
    expect(
      stateAllowed(
        budgetCollector,
        'incident',
        'mitigated',
        'open',
        'actions-budget-quota-20261217',
      ),
    ).toBe(false);
    expect(
      mayWriteQueueOutageIncident(budgetCollector, 'remote-test-line-20261217'),
    ).toBe(false);
    expect(
      stateAllowed(
        budgetCollector,
        'incident',
        'open',
        null,
        'remote-test-line-20261217',
      ),
    ).toBe(false);

    // Non-outage incidents remain writable by roster agents and not collectors.
    expect(stateAllowed(builder, 'incident', 'open', null, 'prod-smoke')).toBe(
      true,
    );
    expect(
      stateAllowed(budgetCollector, 'incident', 'open', null, 'prod-smoke'),
    ).toBe(false);
  });
});
