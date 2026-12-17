import { expect, test } from 'vitest';
import {
  departures,
  firstEvent,
  measure,
  readyTimes,
  summarize,
  trainRuns,
  type TrainPull,
} from '../../train/cycle.ts';

const MIN = 60_000;
const at = (minutes: number) => new Date(minutes * MIN).toISOString();
const pull = (
  number: number,
  title: string,
  opened: number,
  ended: number | null,
  merged = true,
): TrainPull => ({
  number,
  title,
  headRefName: `train/${number - 1000}`,
  createdAt: at(opened),
  mergedAt: merged && ended !== null ? at(ended) : null,
  closedAt: ended === null ? null : at(ended),
});

const pulls: TrainPull[] = [
  pull(1001, 'Train 1: #10, #11', 0, 20),
  // Closed without landing: #12 was ejected, so it rides the next train.
  pull(1002, 'Hand Train 2: #12, #13', 25, 40, false),
  pull(1003, 'Hand Train 3: #13', 100, 120),
  // Not trains: a fix about trains, and a train still open.
  { ...pull(500, 'fix(train): rerun once', 0, 5), headRefName: 'fix/train' },
  pull(1004, 'Train 4: #14', 130, null),
];

test('train pull requests are the merged or closed train/<n> branches, by bot or by hand', () => {
  const runs = trainRuns(pulls);
  expect(
    runs.map(({ train, hand, members, landedAt }) => [
      train,
      hand,
      members,
      landedAt === null ? null : landedAt / MIN,
    ]),
  ).toEqual([
    [1, false, [10, 11], 20],
    [2, true, [12, 13], null],
    [3, true, [13], 120],
  ]);
});

test('ready comes from labels and from crewmill-task ready events, ignoring other lines', () => {
  const log = [
    JSON.stringify({ op: 'set', state: 'ready', subject: 'pr:10', ts: at(5) }),
    JSON.stringify({
      op: 'set',
      state: 'checked',
      subject: 'pr:10',
      ts: at(6),
    }),
    JSON.stringify({
      op: 'set',
      state: 'ready',
      subject: 'task:2a-OPS-06',
      ts: at(7),
    }),
    '{"op":"set","state":"ready","subject":"pr:11"', // a partial line
    JSON.stringify({ op: 'set', state: 'ready', subject: 'pr:13', ts: at(90) }),
  ].join('\n');
  const ready = readyTimes(new Map([[10, [2 * MIN]]]), log);
  expect(ready.get(10)).toEqual([2 * MIN, 5 * MIN]);
  expect(ready.get(11)).toBeUndefined();
  expect(ready.get(13)).toEqual([90 * MIN]);
  expect(firstEvent(log)).toBe(5 * MIN);
  expect(firstEvent('')).toBeNull();
});

test('ready to main splits into the wait for a train and the train, and leaves out members never made ready', () => {
  const runs = trainRuns(pulls);
  const ready = new Map([
    [10, [4 * MIN]],
    [12, [30 * MIN]],
    // Ready twice: the last one before the landing counts.
    [13, [20 * MIN, 85 * MIN]],
  ]);
  const { members, unobserved } = measure(runs, ready, 0, 200 * MIN);
  expect(
    members.map((m) => [
      m.pull,
      m.train,
      m.minutes,
      m.waitMinutes,
      m.trainMinutes,
    ]),
  ).toEqual([
    [10, 1, 16, 0, 16],
    [13, 3, 35, 15, 20],
  ]);
  // #11 has no ready event; #12 was ready but its train closed, so it has not landed.
  expect(unobserved).toEqual([11]);
  // A landing outside the window is not counted.
  expect(
    measure(runs, ready, 50 * MIN, 200 * MIN).members.map((m) => m.pull),
  ).toEqual([13]);
  // A member made ready after its train opened waits zero, not a negative time.
  expect(
    measure(runs, new Map([[13, [110 * MIN]]]), 0, 200 * MIN).members[0]!
      .waitMinutes,
  ).toBe(0);
});

test('an idle stretch counts only when a pull request that landed later was already ready', () => {
  const runs = trainRuns(pulls);
  const ready = new Map([
    [10, [4 * MIN]],
    // #13 was ready at minute 45, while no train was open (train 2 closed at 40).
    [13, [45 * MIN]],
  ]);
  const { intervals, idleWithBacklog } = departures(runs, ready, 0, 200 * MIN);
  expect(intervals).toEqual([25, 75]);
  expect(idleWithBacklog).toEqual([
    { from: 45 * MIN, to: 100 * MIN, minutes: 55, waiting: 1 },
  ]);
  // Ready only after the train opened: nothing was waiting during the idle stretch.
  expect(
    departures(runs, new Map([[13, [101 * MIN]]]), 0, 200 * MIN)
      .idleWithBacklog,
  ).toEqual([]);
  // The stretch from train 1 ending (20) to train 2 opening (25) has no waiting member either.
  expect(idleWithBacklog.some(({ from }) => from === 20 * MIN)).toBe(false);
});

test('the summary reports the percentiles against the target and warns when ready events start late', () => {
  const runs = trainRuns(pulls);
  const ready = new Map([
    [10, [4 * MIN]],
    [13, [45 * MIN]],
  ]);
  const result = measure(runs, ready, 0, 200 * MIN);
  const text = summarize(runs, result, departures(runs, ready, 0, 200 * MIN), {
    from: 0,
    to: 200 * MIN,
    readyFrom: 0,
  });
  expect(text).toContain(
    '3 trains opened (2 by hand), 2 landed, 1 closed without landing.',
  );
  expect(text).toContain(
    '2 landed members have a ready event, 1 have none and are left out.',
  );
  expect(text).toContain(
    'Ready to main (last ready before the landing): p50 16 min, p90 75 min, max 75 min (target: p90 60 or less).',
  );
  expect(text).toContain(
    'Idle with a ready pull request waiting (no train open): 1 stretch, p50 55 min',
  );
  expect(text).not.toContain('Ready events on record start');
  expect(
    summarize(runs, result, departures(runs, ready, 0, 200 * MIN), {
      from: 0,
      to: 200 * MIN,
      readyFrom: 3 * MIN,
    }),
  ).toContain('Ready events on record start 1970-01-01T00:03:00.000Z');
});

test('only train/<n> branches are trains, whatever order gh lists them in', () => {
  const lookalikes: TrainPull[] = [
    { ...pull(2001, 'Train 9: #1', 0, 5), headRefName: 'x/train/9' },
    { ...pull(2002, 'Train 9: #1', 0, 5), headRefName: 'train/9-fix' },
  ];
  const newestFirst = [...pulls, ...lookalikes].reverse();
  expect(trainRuns(newestFirst)).toEqual(trainRuns(pulls));
  expect(trainRuns(newestFirst).map((run) => run.train)).toEqual([1, 2, 3]);
});

test('only crewmill-task ready events count as ready, not other operations on a pull request', () => {
  const log = [
    JSON.stringify({
      op: 'collect',
      state: 'ready',
      subject: 'pr:10',
      ts: at(5),
    }),
    JSON.stringify({ op: 'set', state: 'ready', subject: 'pr:11', ts: at(6) }),
  ].join('\n');
  const ready = readyTimes(new Map(), log);
  expect(ready.get(10)).toBeUndefined();
  expect(ready.get(11)).toEqual([6 * MIN]);
});

test('with trains open at once, no stretch is idle while either is open, and it starts at the later end', () => {
  const overlapping = trainRuns([
    pull(1101, 'Hand Train 1: #20', 0, 50),
    pull(1102, 'Hand Train 2: #21', 10, 30),
    pull(1103, 'Hand Train 3: #22, #23', 80, 100),
  ]);
  const ready = new Map([
    // Ready before train 2 opened, landing in it: not waiting while train 1 is open.
    [21, [5 * MIN]],
    // Ready at 40, while train 1 was still open until 50.
    [22, [40 * MIN]],
    [23, [60 * MIN]],
  ]);
  const { idleWithBacklog, intervals } = departures(
    overlapping,
    ready,
    0,
    200 * MIN,
  );
  expect(intervals).toEqual([10, 70]);
  // The stretch starts at 50 (train 1's end, the latest of the two), and counts
  // two waiting pull requests; it does not start at 30 (train 2's end).
  expect(idleWithBacklog).toEqual([
    { from: 50 * MIN, to: 80 * MIN, minutes: 30, waiting: 2 },
  ]);
});

test('a train opened before the window is not a departure, and a later ready does not change the wait', () => {
  const runs = trainRuns(pulls);
  const ready = new Map([
    // Ready at 45, and again at 130 after it landed at 120: the later one is not the wait.
    [13, [45 * MIN, 130 * MIN]],
  ]);
  const inside = departures(runs, ready, 20 * MIN, 200 * MIN);
  expect(inside.intervals).toEqual([75]);
  expect(inside.idleWithBacklog).toEqual([
    { from: 45 * MIN, to: 100 * MIN, minutes: 55, waiting: 1 },
  ]);
  expect(
    measure(runs, ready, 0, 200 * MIN).members.map((m) => m.minutes),
  ).toEqual([75]);
});

test('a member made ready after its train opened has a train time that starts at ready', () => {
  const runs = trainRuns(pulls);
  const [member] = measure(
    runs,
    new Map([[13, [110 * MIN]]]),
    0,
    200 * MIN,
  ).members;
  expect([member!.minutes, member!.waitMinutes, member!.trainMinutes]).toEqual([
    10, 0, 10,
  ]);
});

test('Mergify main landings count in trainRuns, readyTimes, measure, and summarize (Shop#2242)', () => {
  const mergifyPulls: TrainPull[] = [
    // Landed on main by mergify[bot], queued at minute 15, merged at minute 35.
    {
      number: 2240,
      title: 'ci: port post-landing duties (#2240)',
      headRefName: 'platform/mergify-landed',
      createdAt: at(0),
      mergedAt: at(35),
      closedAt: at(35),
      mergedBy: { login: 'mergify[bot]' },
      baseRefName: 'main',
      queuedAt: at(15),
    },
    // Mergify merge-queue draft: must not be counted.
    {
      number: 2241,
      title: 'merge queue draft',
      headRefName: 'mergify/merge-queue/abc123',
      createdAt: at(15),
      mergedAt: at(35),
      closedAt: at(35),
      mergedBy: { login: 'mergify[bot]' },
      baseRefName: 'main',
    },
    // Non-main Mergify merge (probe/*): must not be counted.
    {
      number: 2242,
      title: 'probe merge',
      headRefName: 'probe/test',
      createdAt: at(10),
      mergedAt: at(25),
      closedAt: at(25),
      mergedBy: { login: 'mergify[bot]' },
      baseRefName: 'probe/civ2',
    },
    // Human merge on main (not mergify[bot] and not train/<n>): ignored.
    {
      number: 2243,
      title: 'manual merge',
      headRefName: 'feat/manual',
      createdAt: at(5),
      mergedAt: at(20),
      closedAt: at(20),
      mergedBy: { login: 'acme' },
      baseRefName: 'main',
    },
  ];
  const runs = trainRuns(mergifyPulls);
  expect(runs).toEqual([
    {
      train: 2240,
      pull: 2240,
      hand: false,
      mergify: true,
      members: [2240],
      openedAt: 15 * MIN,
      landedAt: 35 * MIN,
      endedAt: 35 * MIN,
    },
  ]);

  // readyTimes reads both `ready` and `queued` events from factory log + labels.
  const log = JSON.stringify({
    op: 'set',
    state: 'queued',
    subject: 'pr:2240',
    ts: at(15),
  });
  const ready = readyTimes(new Map([[2240, [10 * MIN]]]), log);
  expect(ready.get(2240)).toEqual([10 * MIN, 15 * MIN]);

  // Last ready/queue time before merge (15) to merge (35) = 20 min.
  const res = measure(runs, ready, 0, 60 * MIN);
  expect(res.unobserved).toEqual([]);
  expect(res.members).toEqual([
    {
      pull: 2240,
      train: 2240,
      hand: false,
      by: 'mergify',
      readyAt: 15 * MIN,
      openedAt: 15 * MIN,
      landedAt: 35 * MIN,
      minutes: 20,
      waitMinutes: 0,
      trainMinutes: 20,
    },
  ]);
  const summary = summarize(runs, res, departures(runs, ready, 0, 60 * MIN), {
    from: 0,
    to: 60 * MIN,
    readyFrom: 15 * MIN,
  });
  expect(summary).toContain(
    '1 trains opened (0 by hand, 1 by Mergify), 1 landed',
  );
});

test('trainRuns recognizes live gh pr list app/mergify and bot mergify shapes while rejecting non-bot accounts (G5 C1)', () => {
  const basePull = (
    number: number,
    mergedBy: TrainPull['mergedBy'],
  ): TrainPull => ({
    number,
    title: `fix #${number}`,
    headRefName: `platform/pr-${number}`,
    createdAt: at(0),
    mergedAt: at(20),
    closedAt: at(20),
    mergedBy,
    baseRefName: 'main',
  });
  const runs = trainRuns([
    basePull(3394, { is_bot: true, login: 'app/mergify' }),
    basePull(3395, { login: 'mergify[bot]' }),
    basePull(3396, { is_bot: true, login: 'mergify' }),
    basePull(3397, { is_bot: false, login: 'mergify' }),
    basePull(3398, { login: 'mergify' }),
    basePull(3399, { is_bot: true, login: 'dependabot[bot]' }),
  ]);
  expect(runs.map((run) => run.pull)).toEqual([3394, 3395, 3396]);
});
