// 2a-OPS-06, item 1 (AC1): the cycle-time table for the way trains really run.
// A train is a merged `train/<n>` pull request, whether the bot built it or the
// release manager did by hand, and a member is ready from the moment a builder
// ran `crewmill-task ready` (or a `ready` label was added), so the measure does not
// depend on which of the two built the train.

export interface TrainPull {
  number: number;
  title: string;
  headRefName: string;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  /** Login of whoever merged the pull request (`mergify[bot]` in REST or `app/mergify` in `gh pr list`). */
  mergedBy?: { login?: string; is_bot?: boolean } | null;
  /** Base branch name (`main` for product landings; non-main merges are ignored). */
  baseRefName?: string | null;
  /** Queue enqueue time (ISO string or ms), when known, for Mergify landings. */
  queuedAt?: string | number | null;
}

export interface TrainRun {
  /** The train's own number, from its branch `train/<n>`, or the PR number for a Mergify landing. */
  train: number;
  pull: number;
  hand: boolean;
  /** True when landed directly onto main by `mergify[bot]` (product #2242). */
  mergify?: boolean;
  members: number[];
  openedAt: number;
  /** When it merged, or null. */
  landedAt: number | null;
  /** When it merged or was closed without merging, in ms. */
  endedAt: number;
}

function isMergifyMerger(mergedBy: TrainPull['mergedBy']): boolean {
  if (!mergedBy || typeof mergedBy.login !== 'string') return false;
  return (
    mergedBy.login === 'mergify[bot]' ||
    mergedBy.login === 'app/mergify' ||
    (mergedBy.is_bot === true && mergedBy.login === 'mergify')
  );
}

/** Train pull requests and Mergify main landings, oldest first. Anything else is left out. */
export function trainRuns(pulls: TrainPull[]): TrainRun[] {
  return pulls
    .flatMap((pull) => {
      const branch = /^train\/(\d+)$/.exec(pull.headRefName);
      const ended = pull.mergedAt ?? pull.closedAt;
      if (branch && ended) {
        // Members are the numbers after the colon: "Hand Train 210: #804, #1300".
        const members = [
          ...pull.title.slice(pull.title.indexOf(':') + 1).matchAll(/#(\d+)/g),
        ].map((found) => Number(found[1]));
        return [
          {
            train: Number(branch[1]),
            pull: pull.number,
            hand: /^Hand\b/i.test(pull.title),
            members,
            openedAt: Date.parse(pull.createdAt),
            landedAt: pull.mergedAt ? Date.parse(pull.mergedAt) : null,
            endedAt: Date.parse(ended),
          },
        ];
      }
      if (
        pull.mergedAt &&
        isMergifyMerger(pull.mergedBy) &&
        (pull.baseRefName == null || pull.baseRefName === 'main') &&
        !pull.headRefName.startsWith('mergify/merge-queue/')
      ) {
        const landedAt = Date.parse(pull.mergedAt);
        const queued =
          typeof pull.queuedAt === 'number'
            ? pull.queuedAt
            : typeof pull.queuedAt === 'string'
              ? Date.parse(pull.queuedAt)
              : Number.NaN;
        const openedAt =
          Number.isFinite(queued) && queued <= landedAt
            ? queued
            : Date.parse(pull.createdAt);
        return [
          {
            train: pull.number,
            pull: pull.number,
            hand: false,
            mergify: true,
            members: [pull.number],
            openedAt,
            landedAt,
            endedAt: landedAt,
          },
        ];
      }
      return [];
    })
    .sort((a, b) => a.openedAt - b.openedAt);
}

/**
 * When each pull request became ready, in ms: its `ready` label events plus the
 * `crewmill-task ready` events of the factory log (one JSON object per line).
 */
export function readyTimes(
  labelEvents: Map<number, number[]>,
  factoryLog: string,
): Map<number, number[]> {
  const times = new Map<number, number[]>();
  const add = (pull: number, time: number) => {
    if (Number.isFinite(time))
      times.set(pull, [...(times.get(pull) ?? []), time]);
  };
  for (const [pull, events] of labelEvents)
    for (const time of events) add(pull, time);
  for (const line of factoryLog.split('\n')) {
    let event: { op?: string; state?: string; subject?: string; ts?: string };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const subject = /^pr:(\d+)$/.exec(event.subject ?? '');
    if (
      event.op === 'set' &&
      (event.state === 'ready' || event.state === 'queued') &&
      subject
    )
      add(Number(subject[1]), Date.parse(event.ts ?? ''));
  }
  return times;
}

/** The first moment the factory log says anything, to show how far back ready events go. */
export function firstEvent(factoryLog: string): number | null {
  for (const line of factoryLog.split('\n')) {
    try {
      const time = Date.parse(JSON.parse(line).ts);
      if (Number.isFinite(time)) return time;
    } catch {
      // A partial line is not an event.
    }
  }
  return null;
}

export interface Member {
  pull: number;
  train: number;
  hand: boolean;
  by?: 'bot' | 'hand' | 'mergify';
  readyAt: number;
  openedAt: number;
  landedAt: number;
  /** Ready to main. */
  minutes: number;
  /** Ready until the landing train opened (0 when it was ready after that). */
  waitMinutes: number;
  /** The landing train's own time, open to merged. */
  trainMinutes: number;
}

export interface Measure {
  members: Member[];
  /** Landed members with no ready event on record: left out, not counted as zero. */
  unobserved: number[];
}

/**
 * Ready to main for every member of a train that landed in the window: from
 * the last time it was made ready before the landing.
 */
export function measure(
  runs: TrainRun[],
  ready: Map<number, number[]>,
  from: number,
  to: number,
): Measure {
  const landed = runs.filter(
    (run) => run.landedAt !== null && run.landedAt >= from && run.landedAt < to,
  );
  const rows = cycleTimes(
    landed.map((run) => ({
      train: run.train,
      sha: '',
      members: run.members,
      at: run.landedAt!,
    })),
    ready,
  );
  const byRun = new Map(
    landed.map((run) => [`${run.train}:${run.landedAt}`, run]),
  );
  const members = rows.map((row): Member => {
    const run = byRun.get(`${row.train}:${row.landedAt}`)!;
    return {
      pull: row.pull,
      train: row.train,
      hand: run.hand,
      by: run.mergify ? 'mergify' : run.hand ? 'hand' : 'bot',
      readyAt: row.readyAt,
      openedAt: run.openedAt,
      landedAt: row.landedAt,
      minutes: row.minutes,
      waitMinutes: Math.max(0, minutesBetween(row.readyAt, run.openedAt)),
      // From when it was ready, so the wait and the train add up to the total.
      trainMinutes: minutesBetween(
        Math.max(row.readyAt, run.openedAt),
        row.landedAt,
      ),
    };
  });
  const seen = new Set(members.map((m) => `${m.train}:${m.pull}`));
  const unobserved = landed.flatMap((run) =>
    run.members.filter((pull) => !seen.has(`${run.train}:${pull}`)),
  );
  return { members, unobserved };
}

const minutesBetween = (from: number, to: number) =>
  Math.round((to - from) / 60_000);

export interface Departures {
  /** Minutes between one train opening and the next, in order. */
  intervals: number[];
  /**
   * Stretches in which no train was open although a pull request that landed
   * later was already ready: from the later of the last train ending and the
   * first of them being ready, to the next train opening.
   */
  idleWithBacklog: {
    from: number;
    to: number;
    minutes: number;
    waiting: number;
  }[];
}

/**
 * How often trains leave: the interval between openings, and the idle
 * stretches between one train ending and the next opening while a ready pull
 * request waited (the stretches the cadence goal is about).
 */
export function departures(
  runs: TrainRun[],
  ready: Map<number, number[]>,
  from: number,
  to: number,
): Departures {
  const inside = runs.filter(
    (run) => run.openedAt >= from && run.openedAt < to,
  );
  const landedAt = new Map<number, number>();
  for (const run of runs)
    if (run.landedAt !== null)
      for (const pull of run.members)
        landedAt.set(pull, Math.max(landedAt.get(pull) ?? 0, run.landedAt));
  const idleWithBacklog: Departures['idleWithBacklog'] = [];
  inside.slice(1).forEach((next, index) => {
    // Several trains can be open at once; the stretch starts when the last one ended.
    const opened = inside.slice(0, index + 1);
    const idleFrom = Math.max(...opened.map((run) => run.endedAt));
    if (next.openedAt <= idleFrom) return;
    // The pull requests that were ready before this train opened and were
    // still not on main then: the last ready before each one's landing.
    const waiting = [...landedAt].flatMap(([pull, landed]) => {
      const before = (ready.get(pull) ?? []).filter((time) => time <= landed);
      const readyAt = before.length ? Math.max(...before) : Number.NaN;
      return readyAt < next.openedAt && landed >= next.openedAt
        ? [readyAt]
        : [];
    });
    if (!waiting.length) return;
    // The idle time that counts starts when the first of them was ready.
    const from = Math.max(idleFrom, Math.min(...waiting));
    idleWithBacklog.push({
      from,
      to: next.openedAt,
      minutes: minutesBetween(from, next.openedAt),
      waiting: waiting.length,
    });
  });
  const intervals = gaps(
    inside.map((run) => ({
      train: run.train,
      sha: '',
      members: [],
      at: run.openedAt,
    })),
  );
  return { intervals, idleWithBacklog };
}

const stat = (values: number[]) =>
  `p50 ${percentile(values, 50) ?? '-'} min, p90 ${percentile(values, 90) ?? '-'} min, max ${values.length ? Math.max(...values) : '-'} min`;

/** The report's text: the summary lines, then the slowest members. */
export function summarize(
  runs: TrainRun[],
  result: Measure,
  gap: Departures,
  window: { from: number; to: number; readyFrom: number | null },
): string {
  const landed = runs.filter(
    (run) =>
      run.landedAt !== null &&
      run.landedAt >= window.from &&
      run.landedAt < window.to,
  );
  const opened = runs.filter(
    (run) => run.openedAt >= window.from && run.openedAt < window.to,
  );
  const mergifyCount = opened.filter((run) => run.mergify).length;
  const lines = [
    `Window ${new Date(window.from).toISOString()} to ${new Date(window.to).toISOString()}.`,
    `${opened.length} trains opened (${opened.filter((run) => run.hand).length} by hand${mergifyCount ? `, ${mergifyCount} by Mergify` : ''}), ${landed.length} landed, ${opened.filter((run) => run.landedAt === null).length} closed without landing.`,
    `${result.members.length} landed members have a ready event, ${result.unobserved.length} have none and are left out.`,
    `Ready to main (last ready before the landing): ${stat(result.members.map((member) => member.minutes))} (target: p90 60 or less).`,
    `  of which ready to train opened: ${stat(result.members.map((member) => member.waitMinutes))}.`,
    `  of which the train, from opening (or ready) to merged: ${stat(result.members.map((member) => member.trainMinutes))}.`,
    `Trains left (opening to opening): ${stat(gap.intervals)}; ${gap.intervals.filter((minutes) => minutes > 30).length} of ${gap.intervals.length} intervals over 30 min.`,
    `Idle with a ready pull request waiting (no train open): ${gap.idleWithBacklog.length} ${gap.idleWithBacklog.length === 1 ? 'stretch' : 'stretches'}, ${stat(gap.idleWithBacklog.map((idle) => idle.minutes))}.`,
  ];
  if (window.readyFrom !== null && window.from < window.readyFrom)
    lines.push(
      `Ready events on record start ${new Date(window.readyFrom).toISOString()}; members made ready earlier are in "left out".`,
    );
  return lines.join('\n');
}

/** The pth percentile (nearest rank) of durations, in the unit given. */
function percentile(values: number[], p: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

interface Landing {
  train: number;
  sha: string;
  members: number[];
  /** When the train landed, in ms. */
  at: number;
}

interface CycleTime {
  pull: number;
  train: number;
  readyAt: number;
  landedAt: number;
  minutes: number;
}

/**
 * Ready to main for every landed member: from the last time `ready` was added
 * before the train landed to the landing itself.
 */
function cycleTimes(
  landings: Landing[],
  readyEvents: Map<number, number[]>,
): CycleTime[] {
  return landings.flatMap((landing) =>
    landing.members.flatMap((pull) => {
      const before = (readyEvents.get(pull) ?? []).filter(
        (time) => time <= landing.at,
      );
      if (!before.length) return [];
      const readyAt = Math.max(...before);
      return [
        {
          pull,
          train: landing.train,
          readyAt,
          landedAt: landing.at,
          minutes: Math.round((landing.at - readyAt) / 60_000),
        },
      ];
    }),
  );
}

/** Minutes between one train landing and the next, in order. */
function gaps(landings: Landing[]): number[] {
  const times = landings.map(({ at }) => at).sort((a, b) => a - b);
  return times
    .slice(1)
    .map((time, index) => Math.round((time - times[index]!) / 60_000));
}
