import { taskSnapshot } from '../dashboard/src/tasks.ts';
import type { FactoryState as DashboardState } from '../dashboard/src/types.ts';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { emptyState, foldLines } from '../fold.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT_REPO } from '../project.ts';
import type { ReviewRequest } from '../review-request.ts';
import {
  claimsFromLog,
  renderTaskCosts,
  taskCostReport,
  taskCosts,
  type Claim,
} from '../task-cost-report.ts';
import { COST_KEEP, type TaskCost } from '../task-runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const HOUR = 3_600_000;
const at = (hoursBefore: number, now = NOW) =>
  new Date(now.getTime() - hoursBefore * HOUR).toISOString();

const SESSION = {
  a1: '11111111-1111-4111-8111-111111111111',
  a2: '22222222-2222-4222-8222-222222222222',
  b1: '33333333-3333-4333-8333-333333333333',
  c1: '44444444-4444-4444-8444-444444444444',
  d1: '55555555-5555-4555-8555-555555555555',
  old: '66666666-6666-4666-8666-666666666666',
};
const id8 = (id: string) => id.replace(/-/g, '').slice(0, 8);

const finished = (
  issue: string | null,
  cost: number | null,
  hoursBefore: number,
  extra: Partial<TaskCost> = {},
  now = NOW,
): TaskCost => ({
  slot: 'backend-a',
  issue,
  provider: 'claude',
  model: 'claude-opus-5-5',
  cost,
  at: at(hoursBefore, now),
  ...extra,
});

let reviewSeq = 0;
const review = (
  number: number,
  reviewer: 'g5' | 'g6',
  round: number,
  dollars: number | null,
  hoursBefore: number,
  extra: Partial<ReviewRequest> = {},
  now = NOW,
): ReviewRequest => {
  reviewSeq += 1;
  const n = String(reviewSeq).padStart(12, '0');
  return {
    id: `aaaaaaaa-aaaa-4aaa-8aaa-${n}`,
    repo: PRODUCT_REPO,
    number,
    reviewer,
    proofPlan: false,
    head: 'a'.repeat(40),
    requestedAt: at(hoursBefore, now),
    status: 'finished',
    attempts: 1,
    agent: `bbbbbbbb-bbbb-4bbb-8bbb-${n}`,
    startedAt: at(hoursBefore - 0.1, now),
    finishedAt: at(hoursBefore - 0.5, now),
    round,
    ...(dollars === null
      ? {}
      : {
          cost: {
            amount: dollars,
            model: 'claude-opus-5-5',
            at: at(hoursBefore - 0.5, now),
            created: at(hoursBefore - 0.1, now),
          },
        }),
    ...extra,
  };
};

const pullEvent = (
  number: number,
  fields: Record<string, unknown>,
  landedHoursBefore: number | null,
  now = NOW,
) =>
  JSON.stringify({
    v: 1,
    ts: at(landedHoursBefore ?? 30, now).replace(/\.\d{3}Z$/, 'Z'),
    by: 'collector:github',
    op: 'set',
    subject: `pr:${number}`,
    // The collector sets no state on an open pull request.
    ...(landedHoursBefore === null ? {} : { state: 'landed' }),
    fields: {
      ...fields,
      ...(landedHoursBefore === null
        ? {}
        : {
            landed_at: at(landedHoursBefore, now).replace(/\.\d{3}Z$/, 'Z'),
          }),
    },
  });

const claimEvent = (issue: string, session: string, hoursBefore: number) => {
  const ts = at(hoursBefore).replace(/\.\d{3}Z$/, 'Z');
  return JSON.stringify({
    v: 1,
    ts,
    by: `backend-a:${id8(session)}`,
    op: 'set',
    subject: `issue:${issue}`,
    fields: {
      claimed_by: `backend-a:${id8(session)}`,
      claimed_at: ts,
      claim_until: at(hoursBefore - 4).replace(/\.\d{3}Z$/, 'Z'),
    },
  });
};

const stateWith = (...lines: string[]) => {
  const state = emptyState();
  foldLines(state, lines);
  return state;
};

/**
 * Task 101: two builder sessions (resumed), pull request 11 its first owns,
 * reviewed in two G5 rounds (the second an extra one) and two G6 rounds.
 * Task 102: a session with no cost, a review session with no cost, no claim.
 * Task 103: still claimed by a live session. Task 104: finished before the window.
 */
function fixture() {
  const book = {
    finished: {
      [SESSION.a1]: finished('101', 4, 30, { slot: 'backend-a' }),
      [SESSION.a2]: finished('101', 2, 6, { slot: 'backend-b' }),
      [SESSION.b1]: finished('102', null, 10),
      [SESSION.c1]: finished('103', 3, 5),
      [SESSION.old]: finished('104', 50, 24 * 9),
    },
  };
  const reviews = [
    review(11, 'g5', 1, 1, 20),
    review(11, 'g6', 1, 2, 20),
    review(11, 'g5', 2, 0.5, 12, { extraRound: true }),
    review(11, 'g6', 2, 0.25, 12),
    review(12, 'g5', 1, 0.75, 11),
    review(12, 'g6', 1, null, 11),
    // A request no session took has no cost to miss.
    review(12, 'g5', 2, null, 10.5, {
      agent: undefined,
      status: 'failed',
      unstarted: 'start-failed',
    }),
  ];
  const state = stateWith(
    pullEvent(11, { owner: SESSION.a1, closes: [101] }, 5),
    // Pull request 12 names no owner session; it closes issue 102.
    pullEvent(12, { closes: [102] }, 9),
    // Pull request 13 is owned by task 101's session though it closes 102:
    // the owner marker wins and it is counted once.
    pullEvent(13, { owner: id8(SESSION.a2), closes: [102] }, null),
    claimEvent('101', SESSION.a1, 31),
    claimEvent('101', SESSION.a2, 7),
    claimEvent('103', SESSION.c1, 6),
    claimEvent('103', SESSION.d1, 1),
  );
  const claims: Claim[] = [
    { issue: '101', by: `backend-a:${id8(SESSION.a1)}`, at: at(31) },
    { issue: '101', by: `backend-b:${id8(SESSION.a2)}`, at: at(7) },
    // Another session's claim of 102 is not its task's.
    { issue: '102', by: `backend-a:${id8(SESSION.d1)}`, at: at(12) },
  ];
  return { book, reviews, state, claims };
}

describe('crewmill cost tasks', () => {
  test('task costs still have their own pull requests and reviews after archival', () => {
    const before = fixture();
    const state = {
      ...before.state,
      boundary: { slug: 'example/after', id: 2, cut: NOW.toISOString() },
      subjects: {},
      archives: [
        { cut: NOW.toISOString(), line: 90, subjects: before.state.subjects },
      ],
    };
    expect(taskCosts({ ...before, state, now: NOW, days: 7 }).tasks).toEqual(
      taskCosts({ ...before, now: NOW, days: 7 }).tasks,
    );
  });
  test('current cards exclude archived and other-repository spend for the same numbers', () => {
    const sample = fixture();
    const repo = 'sample/current';
    const result = taskCosts({
      ...sample,
      now: NOW,
      days: 7,
      repository: repo,
      currentOnly: true,
      reviews: [
        review(11, 'g5', 1, 20, 20, { repo: 'sample/other' }),
        review(11, 'g5', 1, 3, 20, { repo }),
      ],
      state: {
        ...sample.state,
        archives: [{ cut: at(48), line: 1, subjects: sample.state.subjects }],
      },
      book: {
        finished: {
          ...sample.book.finished,
          [SESSION.old]: finished('101', 99, 50),
        },
      },
    });
    expect(result.tasks.find((t) => t.issue === '101')).toMatchObject({
      total: 9,
      firstRounds: 3,
    });
    expect(result.tasks.some((t) => t.total >= 99)).toBe(false);
    const subjects: NonNullable<DashboardState['subjects']> = {};
    for (const id of ['101', '102'])
      subjects['issue:' + id] = {
        kind: 'issue',
        id,
        state: 'closed',
        fields: { backlog: true },
      };
    subjects['pr:11'] = {
      kind: 'pr',
      id: '11',
      fields: { fixedIssues: [101, 102] },
    };
    const cards = taskSnapshot(
      { v: 1, subjects },
      'current',
      repo,
      NOW.getTime(),
      [],
      result.tasks,
    );
    expect(cards.rows.find((row) => row.n === 101)).toMatchObject({
      sharedPr: 11,
      spend: { total: 9, incomplete: false },
    });
    expect(cards.rows.find((row) => row.n === 102)).toMatchObject({
      sharedPr: 11,
      spend: { total: 0, incomplete: true },
    });
  });
  test('the split adds up to the task total, and rounds beyond the first are counted apart', () => {
    const result = taskCosts({ ...fixture(), now: NOW, days: 7 });
    const task = result.tasks.find((one) => one.issue === '101')!;
    expect(task.sessions).toEqual([SESSION.a1, SESSION.a2]);
    expect(task.pulls).toEqual([11, 13]);
    expect(task.builder).toBe(6);
    expect(task.firstRounds).toBe(3);
    expect(task.laterRounds).toBe(0.75);
    expect(task.total).toBe(9.75);
    expect(task.builder + task.firstRounds + task.laterRounds).toBe(task.total);
    const reviewDollars = task.reviews.reduce((sum, e) => sum + e.dollars, 0);
    expect(task.firstRounds + task.laterRounds).toBe(reviewDollars);
    expect(
      task.reviews.map(({ gate, round, extra, dollars }) => ({
        gate,
        round,
        extra,
        dollars,
      })),
    ).toEqual([
      { gate: 'G5', round: 1, extra: false, dollars: 1 },
      { gate: 'G5', round: 2, extra: true, dollars: 0.5 },
      { gate: 'G6', round: 1, extra: false, dollars: 2 },
      { gate: 'G6', round: 2, extra: false, dollars: 0.25 },
    ]);
    expect(task.claimedAt).toBe(at(31));
    expect(task.claimToLandingMs).toBe(26 * HOUR);
    // Requested to answered: 20h to 19.5h and 12h to 11.5h before now.
    expect(task.reviewWaitMs).toBe(HOUR);
    expect(task.missing).toEqual([]);
  });

  test('a task with a missing record is shown with what is known and marked incomplete', () => {
    const result = taskCosts({ ...fixture(), now: NOW, days: 7 });
    const task = result.tasks.find((one) => one.issue === '102')!;
    expect(task.pulls).toEqual([12]);
    expect(task.builder).toBe(0);
    expect(task.total).toBe(0.75);
    expect(task.claimedAt).toBeNull();
    expect(task.missing).toEqual([
      `builder session ${id8(SESSION.b1)} has no cost recorded`,
      'G6 round 1 on #12 has a session with no cost recorded',
      'no claim by its sessions in the event log',
    ]);
    const text = renderTaskCosts(result);
    expect(text).toContain(
      `| #102 | ${at(10).slice(0, 16).replace('T', ' ')} | 1 (backend-a) | $0.00 | #12: G5 r1 $0.75, G6 r1 unknown | $0.75 | $0.75 | unknown | builder session ${id8(SESSION.b1)} has no cost recorded; G6 round 1 on #12 has a session with no cost recorded; no claim by its sessions in the event log |`,
    );
  });

  test('the window, a live claim and the summary: total, later-round share, median and top tasks', () => {
    const result = taskCosts({ ...fixture(), now: NOW, days: 7 });
    expect(result.tasks.map((task) => task.issue)).toEqual(['101', '102']);
    expect(result.inProgress).toEqual(['103']);
    const text = renderTaskCosts(result);
    expect(text).toContain('# Task cost, the 7 days to 2026-12-20 12:00 UTC');
    expect(text).toContain(
      '2 finished tasks cost $10.50 known: $6.00 in builder sessions and $4.50 in review, of which $0.75 in review rounds beyond the first (7.1% of all cost, 16.7% of review cost).',
    );
    expect(text).toContain(
      'The median task cost $9.75 (of 1 complete task); 1 task is incomplete and shown with what is known.',
    );
    expect(text).toContain('Left out, still claimed by a live session: #103.');
    expect(text).toContain(
      '| #101 | $9.75 | $6.00 | $3.00 | $0.75 | 26h 0m | 1h 0m | yes |',
    );
    expect(text).toContain(
      '#11: G5 r1 $1.00, G5 r2 $0.50 (extra), G6 r1 $2.00, G6 r2 $0.25',
    );
    expect(text).toContain('| 2 (backend-a, backend-b) |');
  });

  test('superseded sessions of one round add up, and a missing round number comes from the order', () => {
    const { state, claims } = fixture();
    const result = taskCosts({
      book: { finished: { [SESSION.a1]: finished('101', 1, 4) } },
      reviews: [
        review(11, 'g5', 1, 0.5, 20),
        review(11, 'g5', 1, 0.25, 19),
        review(11, 'g6', 0, 1, 18, { round: undefined }),
        review(11, 'g6', 0, 2, 15, { round: undefined }),
      ],
      state,
      claims,
      now: NOW,
      days: 1,
    });
    const task = result.tasks[0]!;
    expect(
      task.reviews.map((e) => [e.gate, e.round, e.sessions, e.dollars]),
    ).toEqual([
      ['G5', 1, 2, 0.75],
      ['G6', 1, 1, 1],
      ['G6', 2, 1, 2],
    ]);
    expect(task.laterRounds).toBe(2);
    expect(renderTaskCosts(result)).toContain('G5 r1 $0.75 (2 sessions)');
  });

  test('a pull request that landed before a reopened task started is not its by the issue alone', () => {
    const result = taskCosts({
      book: {
        finished: {
          [SESSION.a1]: finished('105', 1, 2, { elapsedMs: 3 * HOUR }),
        },
      },
      reviews: [review(20, 'g6', 1, 5, 50), review(21, 'g6', 1, 0.5, 1.5)],
      state: stateWith(
        // An earlier attempt at the issue, landed two days ago.
        pullEvent(20, { closes: [105] }, 48),
        pullEvent(21, { closes: [105] }, 1),
      ),
      claims: [],
      now: NOW,
      days: 1,
    });
    const task = result.tasks[0]!;
    expect(task.pulls).toEqual([21]);
    expect(task.total).toBe(1.5);
    expect(task.landedAt).toBe(at(1).replace(/\.\d{3}Z$/, 'Z'));
    // Its only claim in the log is after its landing: the first one is from
    // before the log, so the claim is not known.
    const late = taskCosts({
      book: { finished: { [SESSION.a1]: finished('105', 1, 0.5) } },
      reviews: [],
      state: stateWith(pullEvent(21, { owner: SESSION.a1, closes: [105] }, 1)),
      claims: [
        { issue: '105', by: `backend-a:${id8(SESSION.a1)}`, at: at(0.75) },
      ],
      now: NOW,
      days: 1,
    }).tasks[0]!;
    expect(late.claimToLandingMs).toBeNull();
    expect(late.missing).toEqual([
      'no claim by its sessions before its landing in the event log',
    ]);
  });

  /** `count` other finished sessions, the oldest `oldestHours` before now: a record that has pruned. */
  const fullRecord = (count: number, oldestHours: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, '0')}`,
        finished(String(900 + i), 1, oldestHours - i * 0.01),
      ]),
    );

  test('a window that starts before the oldest session the record keeps says it is not fully covered', () => {
    const run = (count: number, days: number) =>
      renderTaskCosts(
        taskCosts({
          book: { finished: fullRecord(count, 24 * 10) },
          reviews: [],
          state: emptyState(),
          claims: [],
          now: NOW,
          days,
        }),
      );
    const partly = `Not fully covered: the cost record keeps the newest ${COST_KEEP} finished sessions and those of the last 7 days, and its oldest is from 2026-12-10 12:00 UTC, so tasks that finished from 2026-11-20 12:00 UTC until then may be missing from this report and its totals.`;
    expect(run(COST_KEEP, 30)).toContain(partly);
    // A window inside what the record holds is covered.
    expect(run(COST_KEEP, 7)).not.toContain('Not fully covered');
    // Under COST_KEEP sessions the record has pruned none.
    expect(run(COST_KEEP - 1, 30)).not.toContain('Not fully covered');
  });

  test('a task whose earlier session the record has pruned is marked incomplete', () => {
    const pruned = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const claimOf = (session: string, hours: number): Claim => ({
      issue: '106',
      by: `backend-a:${id8(session)}`,
      at: at(hours),
    });
    const run = (state = emptyState(), claims = [claimOf(pruned, 24 * 12)]) =>
      taskCosts({
        book: {
          finished: {
            ...fullRecord(COST_KEEP, 24 * 10),
            [SESSION.a2]: finished('106', 2, 1, { elapsedMs: 2 * HOUR }),
          },
        },
        reviews: [],
        state,
        claims: [...claims, claimOf(SESSION.a2, 3)],
        now: NOW,
        days: 7,
      }).tasks.find((task) => task.issue === '106')!;
    const task = run();
    expect(task.builder).toBe(2);
    expect(task.missing).toEqual([
      `an earlier claim by session ${id8(pruned)} at ${at(24 * 12)
        .slice(0, 16)
        .replace(
          'T',
          ' ',
        )} has no builder cost: the cost record keeps only the newest ${COST_KEEP} finished sessions and those of the last 7 days`,
    ]);
    // A claim from before a pull request of the issue landed is an earlier attempt's.
    expect(
      run(stateWith(pullEvent(30, { closes: [106] }, 24 * 11))).missing,
    ).toEqual([]);
    // A claim after the record's oldest session is no pruned session's.
    expect(run(emptyState(), [claimOf(pruned, 24 * 6)]).missing).toEqual([]);
  });

  test('a partial review retains known dollars and excludes its task from the median', () => {
    const data = fixture();
    const row = data.reviews[0]!;
    row.cost = { ...row.cost!, estimated: true, unpricedRequests: 1 };
    const result = taskCosts({ ...data, now: NOW, days: 7 });
    const task = result.tasks.find((one) => one.issue === '101')!;
    expect(task.total).toBe(9.75);
    expect(task.missing).toEqual(['G5 round 1 on #11 has 1 unpriced request']);
    expect(renderTaskCosts(result)).toContain('there is no median task');
  });

  test('unpriced requests mark a task incomplete, and a short owner marker two tasks share assigns nothing', () => {
    const twinA = 'abcdef01-1111-4111-8111-111111111111';
    const twinB = 'abcdef01-2222-4222-8222-222222222222';
    const result = taskCosts({
      book: {
        finished: {
          [twinA]: finished('107', 3, 2, {
            provider: 'codex',
            unpricedRequests: 4,
          }),
          [twinB]: finished('108', 1, 2),
        },
      },
      reviews: [review(40, 'g6', 1, 9, 3)],
      state: stateWith(pullEvent(40, { owner: 'abcdef01' }, 1)),
      claims: [],
      now: NOW,
      days: 1,
    });
    const a = result.tasks.find((task) => task.issue === '107')!;
    const b = result.tasks.find((task) => task.issue === '108')!;
    expect(a.builder).toBe(3);
    expect(a.missing).toContain(
      `builder session ${id8(twinA)} has 4 unpriced requests`,
    );
    expect(a.pulls).toEqual([]);
    expect(b.pulls).toEqual([]);
    expect(a.total + b.total).toBe(4);
  });

  test('claims are read from the log lines that set one', () => {
    expect(
      claimsFromLog(
        [
          claimEvent('101', SESSION.a1, 31),
          JSON.stringify({
            v: 1,
            ts: at(1),
            by: 'collector:recycle',
            op: 'set',
            subject: 'issue:101',
            fields: { claimed_by: null, claimed_at: null },
          }),
          'not json "claimed_at"',
          pullEvent(11, {}, 5),
        ].map((text) => ({ text })),
      ),
    ).toEqual([
      {
        issue: '101',
        by: `backend-a:${id8(SESSION.a1)}`,
        at: at(31).replace(/\.\d{3}Z$/, 'Z'),
      },
    ]);
  });

  test('with no finished task it says so', () => {
    const text = renderTaskCosts(
      taskCosts({
        book: { finished: {} },
        reviews: [],
        state: emptyState(),
        claims: [],
        now: NOW,
        days: 3,
      }),
    );
    expect(text).toContain('No task finished since 2026-12-17 12:00 UTC.');
  });
});

describe('crewmill cost tasks from an installation home', () => {
  /** The records a factory home keeps, written relative to `now`. */
  function home(now: Date) {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('task-cost-') });
    const iso = (hours: number) => at(hours, now).replace(/\.\d{3}Z$/, 'Z');
    writeFileSync(
      join(paths.root, 'task-costs.json'),
      JSON.stringify({
        finished: {
          [SESSION.a1]: finished('101', 4, 2, { elapsedMs: 3 * HOUR }, now),
        },
        told: {},
      }),
    );
    writeFileSync(
      join(paths.root, 'review-sessions.json'),
      JSON.stringify([review(11, 'g5', 1, 1.5, 2.5, {}, now)]),
    );
    // A retired review in the archive counts too.
    writeFileSync(
      join(paths.root, 'review-sessions-archive.jsonl'),
      `${JSON.stringify({
        ...review(11, 'g5', 2, 0.5, 2.2, {}, now),
        archivedAt: iso(2),
      })}\n`,
    );
    writeFileSync(
      paths.log,
      [
        JSON.stringify({
          v: 1,
          ts: iso(4),
          by: `backend-a:${id8(SESSION.a1)}`,
          op: 'set',
          subject: 'issue:101',
          fields: {
            claimed_by: `backend-a:${id8(SESSION.a1)}`,
            claimed_at: iso(4),
            claim_until: iso(0),
          },
        }),
        pullEvent(11, { owner: SESSION.a1, closes: [101] }, 1.5, now),
      ].join('\n') + '\n',
    );
    return paths;
  }

  test('reads the cost record, the review store and archive, and the log', () => {
    const now = new Date();
    const paths = home(now);
    const state = stateWith(
      pullEvent(11, { owner: SESSION.a1, closes: [101] }, 1.5, now),
    );
    const text = taskCostReport(paths, state, now, 7);
    expect(text).toContain(
      '1 finished task cost $6.00 known: $4.00 in builder sessions and $2.00 in review, of which $0.50 in review rounds beyond the first (8.3% of all cost, 25.0% of review cost).',
    );
    expect(text).toContain('| #101 | $6.00 | $4.00 | $1.50 | $0.50 | 2h 30m |');
  });

  test('a cost record that does not read is said, not reported as a quiet window', () => {
    const now = new Date();
    const paths = home(now);
    for (const body of [
      '{not json',
      JSON.stringify({ finished: { x: 1 }, told: {} }),
    ]) {
      writeFileSync(join(paths.root, 'task-costs.json'), body);
      const text = taskCostReport(paths, emptyState(), now, 7);
      expect(text).toContain(
        'Not read: task-costs.json is not a cost record: it is read as empty, and the next write replaces it, so no builder session is known and the tasks below (if any) are not all there is.',
      );
      expect(text).toContain('No task finished since ');
    }
    // A record that reads says nothing of the kind.
    expect(taskCostReport(home(now), emptyState(), now, 7)).not.toContain(
      'Not read:',
    );
  });

  test('the command prints the report, and refuses a bad window', () => {
    const now = new Date();
    const paths = home(now);
    const entry = fileURLToPath(new URL('../factory.ts', import.meta.url));
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ['--experimental-strip-types', entry, 'cost', 'tasks', ...args],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: testTempDir('task-cost-fakehome-'),
            FACTORY_HOME: paths.root,
          },
        },
      );
    const files = () =>
      Object.fromEntries(
        readdirSync(paths.root).map((name) => [
          name,
          readFileSync(join(paths.root, name), 'utf8'),
        ]),
      );
    const before = files();
    const printed = run('--days', '2');
    expect(printed.stderr).toBe('');
    expect(printed.status).toBe(0);
    expect(printed.stdout).toContain('# Task cost, the 2 days to ');
    expect(printed.stdout).toContain(
      '#11: G5 r1 $1.50, G5 r2 $0.50 | $2.00 | $6.00 | 2h 30m |  |',
    );
    for (const bad of [['--days'], ['--days', '0'], ['--days', '91'], ['7']]) {
      const refused = run(...bad);
      expect(refused.status, bad.join(' ')).toBe(2);
      expect(refused.stdout).toBe('');
      expect(refused.stderr).toContain('Usage: crewmill cost tasks [--days N]');
    }
    // It reads the records and writes nothing: the home is as it was.
    expect(files()).toEqual(before);
  });
});
