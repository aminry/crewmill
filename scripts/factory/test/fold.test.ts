import { describe, expect, test } from 'vitest';
import { emptyState, foldLines } from '../fold.ts';
import { eventProblem } from '../schema.ts';

const AGENT = 'platform:b1b75648';
const RM = 'rm:ce9fc68e';
const LEAD = 'lead:db9944b3';
const GITHUB = 'collector:github';

let second = 0;
function ev(fields: Record<string, unknown>) {
  second += 1;
  const ts = new Date(Date.UTC(2026, 11, 1, 10, 0, second))
    .toISOString()
    .replace('.000', '');
  return JSON.stringify({ v: 1, ts, op: 'set', ...fields });
}

function fold(...lines: string[]) {
  const state = emptyState();
  foldLines(state, lines);
  return state;
}

test.each(['ci-tests', 'dispatcher'])(
  'replays %s and the retired merge command history without accepting new events for the retired role',
  (role) => {
    const historical = ev({
      by: `${role}:3f4324c0`,
      op: 'note',
      subject: `agent:${role}`,
      note: 'standing seat handed over',
    });
    const assignment = ev({ by: GITHUB, subject: 'pr:1378', role });
    const train = ev({
      by: `collector:retired-merge`,
      subject: 'train:125',
      state: 'landed',
      fields: { members: [1378] },
    });
    const state = fold(historical, assignment, train);
    expect(state.problems.malformed).toBe(0);
    expect(state.problems.ignored).toBe(0);
    expect(state.subjects[`agent:${role}`].notes).toBe(1);
    expect(state.subjects['pr:1378'].role).toBe(role);
    expect(state.subjects['train:125']).toMatchObject({
      state: 'landed',
      fields: { members: [1378] },
    });
    expect(eventProblem(JSON.parse(historical))).toContain('not on the roster');
    expect(eventProblem(JSON.parse(assignment))).toContain('not on the roster');
  },
);

describe('field ownership (G5 change 1)', () => {
  test("a collector pass with nothing new leaves an agent's ready alone", () => {
    const state = fold(
      ev({
        by: GITHUB,
        subject: 'pr:1378',
        state: 'review',
        fields: { labels: ['ready'], draft: false },
      }),
      ev({ by: AGENT, subject: 'pr:1378', state: 'ready' }),
      // What the GitHub collector would derive from labels and approvals.
      ev({
        by: GITHUB,
        subject: 'pr:1378',
        state: 'approved',
        fields: { labels: ['ready'], draft: false },
      }),
    );
    expect(state.subjects['pr:1378'].state).toBe('ready');
    expect(state.problems.ignored).toBe(1);
    expect(state.problems.recent.at(-1)).toEqual({
      line: 3,
      reason: 'collector:github may not move a pr to "approved"',
    });
  });

  test('a collector owns landed, closed and in-train', () => {
    const state = fold(
      ev({ by: AGENT, subject: 'pr:1378', state: 'ready' }),
      ev({
        by: GITHUB,
        subject: 'pr:1378',
        state: 'in-train',
        fields: { train: '237' },
      }),
      ev({
        by: GITHUB,
        subject: 'pr:1378',
        state: 'landed',
        fields: { merged: true },
      }),
    );
    expect(state.subjects['pr:1378']).toMatchObject({
      state: 'landed',
      fields: { train: '237', merged: true },
    });
    expect(state.problems.ignored).toBe(0);
  });

  test("an agent cannot set a collector's state or its observed facts", () => {
    const state = fold(
      ev({
        by: AGENT,
        subject: 'pr:1378',
        state: 'landed',
        fields: { g6Head: 'x', mine: 'y' },
      }),
    );
    const subject = state.subjects['pr:1378'];
    expect(subject.state).toBeNull();
    expect(subject.fields).toEqual({ mine: 'y' });
    expect(state.problems.ignored).toBe(2);
  });

  test.each([
    ['owner_marker_problem', 'invalid markers', null],
    ['owner_marker_repair', { to: 'confirmed' }, { to: 'different' }],
  ])('protects the collector-owned PR field %s', (field, observed, changed) => {
    const subject = 'pr:1378';
    const state = fold(
      ev({ by: GITHUB, subject, fields: { [field]: observed } }),
      ev({ by: AGENT, subject, fields: { [field]: changed } }),
    );
    expect(state.subjects[subject].fields[field]).toEqual(observed);
    expect(state.problems.ignored).toBe(1);
    expect(state.problems.recent.at(-1)?.reason).toBe(
      `only a collector writes fields.${field}`,
    );
  });

  test('the plan collector owns task next and done, agents the rest', () => {
    const state = fold(
      ev({
        by: 'collector:plan',
        subject: 'task:2b-E7-02',
        state: 'next',
        fields: { wave: '2b' },
      }),
      ev({ by: AGENT, subject: 'task:2b-E7-02', state: 'claimed' }),
      ev({ by: 'collector:plan', subject: 'task:2b-E7-02', state: 'running' }),
      ev({
        by: 'collector:plan',
        subject: 'task:2b-E7-02',
        state: 'done',
        fields: { done_at: '2026-12-01T12:00:00Z' },
      }),
    );
    expect(state.subjects['task:2b-E7-02'].state).toBe('done');
    expect(state.problems.ignored).toBe(1);
  });
});

describe('since and updated (Design 1)', () => {
  test('since moves only with the state; updated with every event', () => {
    const state = fold(
      ev({ by: AGENT, subject: 'pr:1', state: 'ready' }),
      ev({ by: AGENT, subject: 'pr:1', op: 'note', note: 'still waiting' }),
    );
    const subject = state.subjects['pr:1'];
    expect(subject.since).not.toBe(subject.updated);
    expect(subject.notes).toBe(1);
  });
});

describe('eta precedence (G5 second pass 2)', () => {
  test("a person's ETA stands over an estimate until the state changes", () => {
    const state = fold(
      ev({ by: GITHUB, subject: 'pr:9', eta: '2026-12-01T12:00:00Z' }),
      ev({ by: RM, subject: 'pr:9', eta: '2026-12-01T13:00:00Z' }),
      ev({ by: GITHUB, subject: 'pr:9', eta: '2026-12-01T12:30:00Z' }),
    );
    expect(state.subjects['pr:9']).toMatchObject({
      eta: '2026-12-01T13:00:00Z',
      eta_by: 'rm',
    });

    foldLines(state, [ev({ by: AGENT, subject: 'pr:9', state: 'ready' })]);
    expect(state.subjects['pr:9']).toMatchObject({ eta: null, eta_by: null });
    foldLines(state, [
      ev({ by: GITHUB, subject: 'pr:9', eta: '2026-12-01T14:00:00Z' }),
    ]);
    expect(state.subjects['pr:9']).toMatchObject({
      eta: '2026-12-01T14:00:00Z',
      eta_by: 'collector:github',
    });
  });

  test('the RM clearing its ETA lets the estimate fill in again', () => {
    const state = fold(
      ev({ by: RM, subject: 'train:240', eta: '2026-12-01T13:00:00Z' }),
      ev({ by: RM, subject: 'train:240', eta: null }),
      ev({ by: GITHUB, subject: 'train:240', eta: '2026-12-01T12:10:00Z' }),
    );
    expect(state.subjects['train:240']).toMatchObject({
      eta: '2026-12-01T12:10:00Z',
      eta_by: 'collector:github',
    });
  });
});

describe('blocked and unblocked', () => {
  test('unblock restores the state before, even a collector state', () => {
    const state = fold(
      ev({ by: GITHUB, subject: 'pr:5', state: 'in-train' }),
      ev({ by: AGENT, subject: 'pr:5', state: 'blocked', note: 'train red' }),
    );
    expect(state.subjects['pr:5'].fields.blocked_from).toBe('in-train');
    foldLines(state, [ev({ by: AGENT, subject: 'pr:5', state: 'in-train' })]);
    expect(state.subjects['pr:5'].state).toBe('in-train');
    expect(state.subjects['pr:5'].fields.blocked_from).toBeUndefined();
    expect(state.problems.ignored).toBe(0);
  });
});

describe('asks (Design 5)', () => {
  const ask = (by = AGENT, forWhom = 'lead') =>
    ev({
      by,
      op: 'ask',
      subject: 'ask:r2',
      fields: {
        for: forWhom,
        question: 'Raise R2?',
        answer_kind: 'choice',
        options: [
          { id: '1', label: 'Yes' },
          { id: '2', label: 'No' },
        ],
      },
    });
  const resolve = (by: string, answer: string) =>
    ev({ by, op: 'resolve', subject: 'ask:r2', fields: { answer } });

  test('an ask opens, and is resolved once', () => {
    const state = fold(ask(), resolve(LEAD, '2'), resolve(LEAD, '1'));
    expect(state.subjects['ask:r2']).toMatchObject({
      state: 'resolved',
      title: 'Raise R2?',
      fields: { answer: '2', answered_by: LEAD },
    });
    expect(state.asks_open).toEqual([]);
    expect(state.problems.recent.at(-1)?.reason).toMatch(/not an open ask/);
  });

  test('only the lead answers for the lead and the owner; the RM or lead for the RM', () => {
    expect(fold(ask(), resolve(RM, '1')).subjects['ask:r2'].state).toBe('open');
    expect(
      fold(ask(AGENT, 'owner'), resolve(RM, '1')).subjects['ask:r2'].state,
    ).toBe('open');
    expect(
      fold(ask(AGENT, 'rm'), resolve(RM, '1')).subjects['ask:r2'].state,
    ).toBe('resolved');
    expect(
      fold(ask(AGENT, 'rm'), resolve(AGENT, '1')).subjects['ask:r2'].state,
    ).toBe('open');
  });

  test('an answer must be one of the options, and an ask is never asked twice', () => {
    const state = fold(ask(), resolve(LEAD, '3'), ask());
    expect(state.subjects['ask:r2'].state).toBe('open');
    expect(state.asks_open).toEqual(['ask:r2']);
    expect(state.problems.ignored).toBe(2);
  });
});

describe('withdrawing an ask', () => {
  const ask = (forWhom = 'owner') =>
    ev({
      by: AGENT,
      op: 'ask',
      subject: 'ask:acl',
      fields: {
        for: forWhom,
        question: 'Close the port?',
        answer_kind: 'choice',
        options: [
          { id: 'done', label: 'Done' },
          { id: 'later', label: 'Later' },
        ],
      },
    });
  const withdraw = (by: string, reason = 'the owner decided against it') =>
    ev({ by, op: 'withdraw', subject: 'ask:acl', fields: { reason } });

  test('the lead withdraws an ask overtaken by events: it leaves Needs you, as withdrawn, with who, when and why', () => {
    const state = fold(ask(), withdraw(LEAD));
    expect(state.subjects['ask:acl']).toMatchObject({
      state: 'withdrawn',
      fields: {
        withdrawn_by: LEAD,
        withdrawn_reason: 'the owner decided against it',
      },
    });
    expect(state.subjects['ask:acl'].fields.answer).toBeUndefined();
    expect(state.asks_open).toEqual([]);
    expect(state.problems.ignored).toBe(0);
  });

  test('works for an ask for the owner, the lead or the RM', () => {
    for (const forWhom of ['owner', 'lead', 'rm'])
      expect(
        fold(ask(forWhom), withdraw(LEAD)).subjects['ask:acl'].state,
        forWhom,
      ).toBe('withdrawn');
  });

  test('nobody but the lead withdraws, not even the one who asked', () => {
    for (const by of [AGENT, RM, 'g5:cfd36960', 'collector:github']) {
      const state = fold(ask(), withdraw(by));
      expect(state.subjects['ask:acl'].state, by).toBe('open');
      expect(state.asks_open, by).toEqual(['ask:acl']);
      expect(state.problems.recent.at(-1)?.reason, by).toMatch(
        /may not withdraw/,
      );
    }
  });

  test('only an open ask is withdrawn: not an answered one, and not twice', () => {
    const answered = fold(
      ask(),
      ev({
        by: LEAD,
        op: 'resolve',
        subject: 'ask:acl',
        fields: { answer: 'done' },
      }),
      withdraw(LEAD),
    );
    expect(answered.subjects['ask:acl'].state).toBe('resolved');
    expect(answered.problems.recent.at(-1)?.reason).toMatch(/not an open ask/);
    const twice = fold(ask(), withdraw(LEAD), withdraw(LEAD, 'again'));
    expect(twice.subjects['ask:acl'].fields.withdrawn_reason).toBe(
      'the owner decided against it',
    );
    expect(twice.problems.ignored).toBe(1);
  });

  test('a withdrawn ask is closed for good: it cannot be answered or asked again', () => {
    const state = fold(
      ask(),
      withdraw(LEAD),
      ev({
        by: LEAD,
        op: 'resolve',
        subject: 'ask:acl',
        fields: { answer: 'done' },
      }),
      ask(),
    );
    expect(state.subjects['ask:acl'].state).toBe('withdrawn');
    expect(state.problems.ignored).toBe(2);
  });
});

describe('bad lines', () => {
  test('a torn line and a hand-edited one are skipped and counted with their line numbers', () => {
    const good = ev({ by: AGENT, subject: 'pr:1', state: 'ready' });
    const state = fold(good.slice(0, 20), good, '{"v":1}', '');
    expect(state.subjects['pr:1'].state).toBe('ready');
    expect(state.problems.malformed).toBe(3);
    expect(state.problems.recent.map((problem) => problem.line)).toEqual([
      1, 3, 4,
    ]);
    expect(state.log_lines).toBe(4);
  });
});

describe('computed views', () => {
  test('waves count their tasks (Design 3)', () => {
    const plan = 'collector:plan';
    const state = fold(
      ev({
        by: plan,
        subject: 'task:2b-E7-01',
        state: 'next',
        fields: { wave: '2b' },
        title: 'One',
      }),
      ev({
        by: plan,
        subject: 'task:2b-E7-02',
        state: 'next',
        fields: { wave: '2b' },
        title: 'Two',
      }),
      ev({
        by: plan,
        subject: 'wave:2b',
        fields: { target: '2026-12-10T00:00:00Z' },
        title: 'Wave 2b',
      }),
    );
    expect(state.subjects['wave:2b']).toMatchObject({
      state: 'next',
      fields: { tasks_total: 2, tasks_done: 0, target: '2026-12-10T00:00:00Z' },
    });
    foldLines(state, [
      ev({ by: AGENT, subject: 'task:2b-E7-01', state: 'claimed' }),
    ]);
    expect(state.subjects['wave:2b'].state).toBe('running');
    foldLines(state, [
      ev({ by: plan, subject: 'task:2b-E7-01', state: 'done' }),
      ev({ by: plan, subject: 'task:2b-E7-02', state: 'done' }),
    ]);
    expect(state.subjects['wave:2b']).toMatchObject({
      state: 'done',
      fields: { tasks_done: 2 },
    });
  });

  test('a dropped task is not counted in its wave', () => {
    const plan = 'collector:plan';
    const task = (id: string, state: string) =>
      ev({
        by: plan,
        subject: `task:2a-OPS-${id}`,
        state,
        fields: { wave: '2a' },
        title: id,
      });
    const state = fold(task('01', 'done'), task('02', 'next'));
    // Only an agent drops a task; the plan collector cannot.
    foldLines(state, [
      ev({ by: AGENT, subject: 'task:2a-OPS-02', state: 'dropped' }),
    ]);
    expect(state.subjects['task:2a-OPS-02'].state).toBe('dropped');
    expect(state.subjects['wave:2a']).toMatchObject({
      state: 'done',
      fields: { tasks_total: 1, tasks_done: 1 },
    });
  });

  test('production and staging come from the latest finished deploy (Design 2)', () => {
    const sha = (digit: string) => digit.repeat(40);
    const deploys = 'collector:deploys';
    const state = fold(
      ev({
        by: deploys,
        subject: 'deploy:4i',
        state: 'done',
        sha: sha('a'),
        fields: { env: 'production', finished: '2026-12-01T07:00:00Z' },
      }),
      ev({
        by: deploys,
        subject: 'deploy:5',
        state: 'done',
        sha: sha('b'),
        fields: { env: 'production', finished: '2026-12-01T14:00:00Z' },
      }),
      ev({
        by: deploys,
        subject: 'deploy:6',
        state: 'running',
        sha: sha('c'),
        fields: { env: 'production' },
      }),
      ev({
        by: deploys,
        subject: 'deploy:s1',
        state: 'done',
        sha: sha('d'),
        fields: { env: 'staging', finished: '2026-12-01T13:00:00Z' },
      }),
    );
    expect(state.production).toEqual({
      deploy: 'deploy:5',
      sha: sha('b'),
      at: '2026-12-01T14:00:00Z',
    });
    expect(state.staging?.deploy).toBe('deploy:s1');
  });

  test('collector heartbeats record staleness (Design 9)', () => {
    const state = fold(
      ev({
        by: GITHUB,
        op: 'collect',
        subject: 'collector:github',
        fields: { ok: false, error: 'rate limit at 31%, skipped' },
      }),
    );
    expect(state.collectors.github).toMatchObject({
      ok: false,
      error: 'rate limit at 31%, skipped',
    });
  });
});

describe('dependency wait field authority', () => {
  const issue = 'issue:4058';
  const wait = {
    waiting_on: 'issue:4072',
    waiting_role: 'platform',
    waiting_resume_pr: 'factory-pr:164',
  };
  const clear = {
    waiting_on: null,
    waiting_role: null,
    waiting_resume_pr: null,
  };

  test.each([
    [GITHUB, wait],
    ['collector:dependency-notices', wait],
    [GITHUB, clear],
    [LEAD, wait],
    [LEAD, clear],
    ['backend-a:aaaaaaaa', wait],
    ['backend-a:aaaaaaaa', clear],
    ['platform:aaaaaaaa', wait],
    ['platform:aaaaaaaa', clear],
  ])('rejects a dependency field write by %s (%j)', (by, fields) => {
    const state = fold(
      ev({ by: AGENT, subject: issue, fields: { claimed_by: AGENT } }),
      ev({ by: AGENT, subject: issue, fields: wait }),
      ev({ by, subject: issue, fields }),
    );
    expect(state.subjects[issue].fields).toMatchObject(wait);
    expect(state.problems.ignored).toBeGreaterThan(0);
  });

  test('the watcher may clear an existing issue wait after delivery', () => {
    const state = fold(
      ev({ by: AGENT, subject: issue, fields: { claimed_by: AGENT } }),
      ev({ by: AGENT, subject: issue, fields: wait }),
      ev({ by: 'collector:dependency-notices', subject: issue, fields: clear }),
    );
    expect(state.subjects[issue].fields).toEqual({ claimed_by: AGENT });
    expect(state.problems.ignored).toBe(0);
  });

  test('a wait cannot be written on a PR or name a different role', () => {
    const pr = 'pr:164';
    const state = fold(
      ev({ by: AGENT, subject: issue, fields: { claimed_by: AGENT } }),
      ev({ by: AGENT, subject: issue, fields: { waiting_role: 'backend-a' } }),
      ev({ by: AGENT, subject: pr, fields: { claimed_by: AGENT } }),
      ev({ by: AGENT, subject: pr, fields: wait }),
    );
    expect(state.subjects[issue].fields.waiting_role).toBeUndefined();
    expect(state.subjects[pr].fields.waiting_on).toBeUndefined();
    expect(state.problems.ignored).toBe(4);
  });
});

test('transferring a claim to another role clears its dependency wait', () => {
  const operator = 'backend-a:aaaaaaaa';
  const issue = 'issue:4058';
  const state = fold(
    ev({ by: AGENT, subject: issue, fields: { claimed_by: AGENT } }),
    ev({
      by: AGENT,
      subject: issue,
      fields: {
        waiting_on: 'issue:4072',
        waiting_role: 'platform',
        waiting_resume_pr: 'factory-pr:164',
      },
    }),
    ev({ by: operator, subject: issue, fields: { claimed_by: operator } }),
  );
  expect(state.subjects[issue].fields).toEqual({ claimed_by: operator });
  expect(state.problems.ignored).toBe(0);
});
