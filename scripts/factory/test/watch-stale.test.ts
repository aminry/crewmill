// A collector that skipped its runs (the quota floor, 2026-12-08) leaves state
// that may be hours old: a queue draft that merged and closed still reads "ci",
// and the watch called it stalled (ci-tests, q3054 at 18:3xZ and q3059 at 18:45Z).
import { expect, test } from 'vitest';
import { emptyState, foldLines } from '../fold.ts';
import { watchLines } from '../resets/watch.ts';

const NOW = new Date('2026-12-08T19:00:00Z');
const ago = (minutes: number) =>
  `${new Date(NOW.getTime() - minutes * 60_000).toISOString().slice(0, 19)}Z`;

const draft = (n: number, state: string, since: string) =>
  JSON.stringify({
    v: 1,
    ts: since,
    by: 'collector:github',
    op: 'set',
    subject: `train:q${n}`,
    state,
    fields: { checking: [n], members: [n] },
  });
const beat = (ts: string, ok: boolean, name = 'github') =>
  JSON.stringify({
    v: 1,
    ts,
    by: `collector:${name}`,
    op: 'collect',
    subject: `collector:${name}`,
    fields: ok ? { ok } : { ok, error: 'gh REST has 954 of 5000 left' },
  });

const stateOf = (...lines: string[]) => {
  const state = emptyState();
  foldLines(state, lines);
  return state;
};
const watch = (...lines: string[]) => watchLines(stateOf(...lines), NOW);

const stalled = draft(3054, 'ci', ago(120));
const unmerged = draft(3055, 'green', ago(40));
const ALARMS = [
  'ACTION train-stalled train:q3054 pending 120',
  'ACTION train-green-unmerged train:q3055 green 40',
];

test('with a working collector, a stalled and an unmerged draft are alarms', () => {
  expect(watch(stalled, unmerged, beat(ago(1), true))).toEqual(ALARMS);
});

test('a collector that is failing makes them a note with the time it began', () => {
  const lines = watch(
    stalled,
    unmerged,
    beat(ago(50), true),
    beat(ago(25), false),
    beat(ago(20), false),
    beat(ago(1), false),
  );
  expect(lines).toEqual(['NOTE state-stale collector:github since 1835Z']);
});

test('a collector that works again brings the alarms back', () => {
  expect(
    watch(stalled, unmerged, beat(ago(35), false), beat(ago(1), true)),
  ).toEqual(ALARMS);
});

test('another collector failing does not hide them', () => {
  expect(watch(stalled, unmerged, beat(ago(1), false, 'actions'))).toEqual(
    ALARMS,
  );
});

test('a failure for 30 minutes is an alarm of its own, and the note stays', () => {
  expect(watch(stalled, beat(ago(29), false), beat(ago(1), false))).toEqual([
    'NOTE state-stale collector:github since 1831Z',
  ]);
  expect(watch(stalled, beat(ago(31), false), beat(ago(1), false))).toEqual([
    'NOTE state-stale collector:github since 1829Z',
    'ACTION collector-failing collector:github failing 31',
  ]);
});

test('a first failure starts the count, and a collector never seen says nothing', () => {
  expect(watch(stalled, beat(ago(1), false))).toEqual([
    'NOTE state-stale collector:github since 1859Z',
  ]);
  expect(watch(stalled)).toEqual([
    'ACTION train-stalled train:q3054 pending 120',
  ]);
});

test('what state does not hold about trains and pull requests is not held back', () => {
  const smoke = JSON.stringify({
    v: 1,
    ts: ago(30),
    by: 'collector:actions',
    op: 'set',
    subject: 'smoke:production',
    state: 'failed',
    fields: {},
  });
  expect(watch(smoke, beat(ago(5), false))).toContain(
    'ACTION smoke-red smoke:production failed 30',
  );
});

test('a ready pull request waiting for a slot is held back too', () => {
  // States the scheduler sets, so state is built directly.
  const withPr = (
    state: string,
    fields: Record<string, unknown>,
    ok: boolean,
  ) => {
    const built = stateOf(beat(ago(1), ok));
    built.subjects['pr:2001'] = {
      kind: 'pr',
      state,
      since: ago(60),
      fields,
    } as never;
    built.subjects['slot:1'] = {
      kind: 'slot',
      state: 'free',
      since: ago(60),
      fields: {},
    } as never;
    return watchLines(built, NOW);
  };
  expect(withPr('ready', {}, true)).toEqual([
    'ACTION pr-waiting pr:2001 ready 60',
  ]);
  expect(withPr('blocked', { blockedBy: 'slots' }, true)).toEqual([
    'ACTION pr-blocked pr:2001 blocked 60',
  ]);
  for (const [state, fields] of [
    ['ready', {}],
    ['blocked', { blockedBy: 'slots' }],
  ] as const)
    expect(withPr(state, fields, false)).toEqual([
      'NOTE state-stale collector:github since 1859Z',
    ]);
});

test('the failing alarm begins at exactly 30 minutes', () => {
  const at = (minutes: number) =>
    watch(beat(ago(minutes), false), beat(ago(1), false));
  expect(at(29)).toEqual(['NOTE state-stale collector:github since 1831Z']);
  expect(at(30)).toContain(
    'ACTION collector-failing collector:github failing 30',
  );
});

// A state.json written before `since` existed folds from its snapshot with no
// `since` on the collector (G5 on factory#19): the watch must still run.
test('a snapshot from before `since` neither throws nor hides the incidents', () => {
  const smoke = JSON.stringify({
    v: 1,
    ts: ago(30),
    by: 'collector:actions',
    op: 'set',
    subject: 'smoke:production',
    state: 'failed',
    fields: {},
  });
  for (const since of [undefined, '', 'not a time']) {
    const old = stateOf(stalled, smoke, beat(ago(1), false));
    old.collectors.github = {
      ts: ago(1),
      ok: false,
      error: 'gh REST has 954 of 5000 left',
      since,
    } as never;
    expect(watchLines(old, NOW)).toEqual([
      'ACTION smoke-red smoke:production failed 30',
      'NOTE state-stale collector:github since 1859Z',
    ]);
  }
  // The next heartbeat of the same ok keeps the time it had, or starts from its own.
  const old = stateOf(beat(ago(40), false));
  delete old.collectors.github!.since;
  foldLines(old, [beat(ago(1), false)]);
  expect(old.collectors.github!.since).toBe(ago(40));
});

test('review waiting starts on the ready head, ends on a verdict and waits through stale collector data', () => {
  const head = 'a'.repeat(40);
  const oldHead = 'b'.repeat(40);
  const state = stateOf(beat(ago(1), true));
  const ready = (fields: Record<string, unknown>) => {
    state.subjects['pr:2001'] = {
      kind: 'pr',
      state: 'review',
      sha: head,
      since: ago(160),
      fields: { draft: false, reviewReadyAt: ago(121), ...fields },
    } as never;
    return watchLines(state, NOW);
  };
  expect(ready({ reviewReadyAt: ago(120) })).toEqual([]);
  expect(ready({ draft: true })).toEqual([]);
  expect(ready({ g5Head: oldHead, g5Verdict: 'APPROVE' })).toEqual([
    `ACTION review-waiting pr:2001 g5:${head} 121`,
  ]);
  expect(ready({ g5Head: head, g5Verdict: 'CHANGES' })).toEqual([]);
  expect(
    ready({ g5Head: head, g5Verdict: 'APPROVE', labels: ['needs-g6'] }),
  ).toEqual([`ACTION review-waiting pr:2001 g6:${head} 121`]);
  expect(
    ready({
      g5Head: head,
      g5Verdict: 'APPROVE',
      labels: ['needs-g6', 'g6-approved'],
      g6Head: head,
    }),
  ).toEqual([]);
  expect(ready({ labels: ['hold'] })).toEqual([]);
  foldLines(state, [beat(ago(0), false)]);
  expect(ready({})).toEqual(['NOTE state-stale collector:github since 1900Z']);
});

test('G6 is requested as soon as G5 approves a head that needs it, by label or by path, queued or not (issue 4152)', () => {
  const head = 'a'.repeat(40);
  const state = stateOf(beat(ago(1), true));
  const pull = (
    status: string,
    fields: Record<string, unknown>,
    since = ago(10),
  ) => {
    state.subjects['pr:2002'] = {
      kind: 'pr',
      state: status,
      sha: head,
      since,
      fields: { draft: false, g5Head: head, g5Verdict: 'APPROVE', ...fields },
    } as never;
    return watchLines(state, NOW);
  };
  const g6 = `ACTION review-waiting pr:2002 g6:${head} 10`;
  // A path trigger alone, minutes after the approval: no two-hour wait.
  expect(
    pull('review', { reviewGuarded: true, reviewReadyAt: ago(10) }),
  ).toEqual([g6]);
  // The label alone does the same.
  expect(
    pull('review', { labels: ['needs-g6'], reviewReadyAt: ago(10) }),
  ).toEqual([g6]);
  // A queued pull request has no review timer, and was skipped before.
  expect(pull('queued', { reviewGuarded: true, labels: ['queued'] })).toEqual([
    g6,
  ]);
  // Paths unread, or read and clear: nothing to ask for.
  expect(pull('queued', { reviewGuarded: null })).toEqual([]);
  expect(pull('queued', { reviewGuarded: false })).toEqual([]);
  // G6 already approved this head, a hold and a landed state.
  expect(
    pull('queued', {
      reviewGuarded: true,
      g6Head: head,
      labels: ['g6-approved'],
    }),
  ).toEqual([]);
  // G6 already answered CHANGES on this head: the builder's turn, no new request.
  expect(
    pull('review', {
      reviewGuarded: true,
      headReviews: [
        { head, reviewer: 'G6', word: 'CHANGES', at: ago(5), id: 9 },
      ],
    }),
  ).toEqual([]);
  expect(pull('queued', { reviewGuarded: true, labels: ['hold'] })).toEqual([]);
  // A draft G5 approved waits for auto-queue, which needs the gate green:
  // G6 is asked for now too, or it deadlocks.
  expect(
    pull('draft', { reviewGuarded: true, draft: true, reviewReadyAt: null }),
  ).toEqual([g6]);
  expect(pull('landed', { reviewGuarded: true })).toEqual([]);
  // G5 has not approved this head yet: the G5 request comes first.
  expect(
    pull('review', {
      reviewGuarded: true,
      g5Head: 'b'.repeat(40),
      reviewReadyAt: ago(10),
    }),
  ).toEqual([]);
  // Once overdue, G5 and G6 are both asked for, as before.
  expect(
    pull('review', {
      reviewGuarded: true,
      g5Head: undefined,
      g5Verdict: undefined,
      reviewReadyAt: ago(121),
    }),
  ).toEqual([
    `ACTION review-waiting pr:2002 g5:${head} 121`,
    `ACTION review-waiting pr:2002 g6:${head} 121`,
  ]);
});
