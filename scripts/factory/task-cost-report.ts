// Where a finished task's cost went (`crewmill cost tasks`): the builder
// sessions, each review session by gate and round, and the time from the
// claim to the landing. The TASK COST notice reports one session's total;
// this splits a whole task, so a rise in the median task can be traced to
// builds, extra review rounds or waits.
//
// It reads records the factory already keeps and collects nothing:
//
// - the task runner's cost record (`task-costs.json`): each finished builder
//   session's cost and issue;
// - the review store (`review-sessions.json` and its archive): each review
//   session's pull request, gate, round and cost;
// - the folded state: each pull request's owner marker, the issues it closes
//   and its landing;
// - the event log: when each builder session claimed its issue.
//
// A task is an issue's finished builder sessions together (a resumed task has
// two). A record that is missing (a session whose cost was never read, a
// review session with no cost, no claim in the log) leaves the task shown
// with what is known and marked incomplete, never counted as zero.
import type { FactoryState, SubjectState } from './fold.ts';
import { claimUntil, namesIssue } from './claims.ts';
import { readTail, type Paths } from './log.ts';
import { PRODUCT_REPO } from './project.ts';
import { readAllReviews, type ReviewRequest } from './review-request.ts';
import {
  COST_KEEP,
  elapsedTime,
  medianOfSorted,
  readTaskCosts,
  type CostBook,
  type TaskCost,
} from './task-runner.ts';

const DAY_MS = 86_400_000;
/** How many tasks the top list shows. */
export const TOP_TASKS = 5;
/** The longest window `--days` takes. */
export const MAX_DAYS = 90;

/** A builder session's claim of an issue, as the event log has it. */
export interface Claim {
  issue: string;
  /** `role:id8`, the claimant's role and the first 8 hex digits of its session. */
  by: string;
  at: string;
}

/** One review session of a task, or several of the same pull request, gate and round. */
export interface ReviewEntry {
  pull: number;
  gate: 'G5' | 'G6';
  /** The gate's verdict number on the pull request: 1 is its first round. */
  round: number;
  /** A proof-plan review, from before one-review mode. */
  proofPlan: boolean;
  /** A round the lead allowed past the policy's limit (`--extra-round`). */
  extra: boolean;
  sessions: number;
  /** The known dollars of its sessions. */
  dollars: number;
  /** Its sessions with no cost recorded. */
  unknown: number;
}

export interface TaskRow {
  issue: string | null;
  /** The builder sessions, by Paseo agent ID, oldest first. */
  sessions: string[];
  slots: string[];
  /** When its last builder session finished. */
  finishedAt: string;
  /** Known builder dollars. */
  builder: number;
  reviews: ReviewEntry[];
  /** Known review dollars of first rounds (proof-plan reviews included). */
  firstRounds: number;
  /** Known review dollars of the rounds beyond the first. */
  laterRounds: number;
  /** Known dollars: builder, first rounds and later rounds. */
  total: number;
  /** The pull requests the task's reviews and landing are read from. */
  pulls: number[];
  claimedAt: string | null;
  landedAt: string | null;
  /** Claim to landing; null when either is unknown. */
  claimToLandingMs: number | null;
  /** Wall time with at least one of its reviews asked and not yet answered. */
  reviewWaitMs: number;
  /** Why the task's figures are incomplete; empty when they are complete. */
  missing: string[];
}

export interface TaskCosts {
  from: string;
  until: string;
  days: number;
  /** Most known dollars first. */
  tasks: TaskRow[];
  /** Issues with a finished session in the window that a live session still claims. */
  inProgress: string[];
  /**
   * The oldest finished session the cost record still holds, once it has
   * pruned (it keeps the newest `COST_KEEP` and those of the last seven
   * days): every session finished since is in it, none before. Null while it
   * holds fewer, so has pruned none.
   */
  coveredFrom: string | null;
}

/** Since when the cost record holds every finished session, or null when it has pruned none. */
export function coveredFrom(book: Pick<CostBook, 'finished'>): string | null {
  const times = Object.values(book.finished)
    .map((one) => one.at)
    .filter(isTime)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return times.length >= COST_KEEP ? times[0]! : null;
}

const minute = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')}`;
export const shortSession = (id: string) =>
  id.replace(/-/g, '').slice(0, 8).toLowerCase();
function isTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

/** The claims in the event log's lines: every `claimed_at` set on an issue. */
export function claimsFromLog(lines: readonly { text: string }[]): Claim[] {
  const claims: Claim[] = [];
  for (const { text } of lines) {
    // Most lines are no claim: skip them before parsing.
    if (!text.includes('"claimed_at"')) continue;
    let event: { subject?: unknown; fields?: Record<string, unknown> };
    try {
      event = JSON.parse(text) as typeof event;
    } catch {
      continue;
    }
    const issue =
      typeof event.subject === 'string'
        ? /^issue:([1-9]\d*)$/.exec(event.subject)?.[1]
        : undefined;
    const at = event.fields?.claimed_at;
    const by = event.fields?.claimed_by;
    if (issue && isTime(at) && typeof by === 'string' && by.includes(':'))
      claims.push({ issue, by, at });
  }
  return claims;
}

/** The pull request subjects of the product repository, by number. */
export function productPulls(state: FactoryState): Map<number, SubjectState> {
  const pulls = new Map<number, SubjectState>();
  for (const [key, subject] of Object.entries(state.subjects)) {
    const number = /^pr:([1-9]\d*)$/.exec(key)?.[1];
    if (number && subject.kind === 'pr') pulls.set(Number(number), subject);
  }
  return pulls;
}

const listed = (list: unknown, issue: string) =>
  Array.isArray(list) && list.map(String).includes(issue);

/** When a pull request landed, or undefined when it has not. */
export function landedAt(pull: SubjectState | undefined): string | undefined {
  if (pull?.state !== 'landed') return undefined;
  const at = isTime(pull.fields.landed_at) ? pull.fields.landed_at : pull.since;
  return isTime(at) ? at : undefined;
}

/** The first claim of the issue by one of the sessions, or null. */
export function firstClaim(
  issue: string | null,
  sessions: readonly string[],
  claims: readonly Claim[],
): string | null {
  if (!issue) return null;
  const ids = new Set(sessions.map(shortSession));
  return (
    claims
      .filter(
        (claim) =>
          claim.issue === issue && ids.has(claim.by.split(':')[1] ?? ''),
      )
      .map((claim) => claim.at)
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null
  );
}

/**
 * Each task's pull requests, by task key. A pull request goes to one task
 * only: the one whose session its owner marker names, else the one whose
 * issue it closes, else (for a task with none yet) one whose issue it names.
 * A pull request that landed before a task started (an earlier attempt at
 * a reopened issue) is not that task's by its issue alone.
 */
function assignPulls(
  groups: ReadonlyMap<
    string,
    { issue: string | null; sessions: string[]; start: number }
  >,
  state: FactoryState,
): Map<string, number[]> {
  const pulls = productPulls(state);
  const bySession = new Map<string, string>();
  for (const [key, group] of groups)
    for (const id of group.sessions) bySession.set(id, key);
  const ownerTask = (owner: unknown) => {
    if (typeof owner !== 'string' || !owner) return undefined;
    const exact = bySession.get(owner);
    if (exact) return exact;
    // A short ID names a session when it is long enough and only one starts so.
    if (owner.length < 8) return undefined;
    const matches = new Set(
      [...bySession]
        .filter(([id]) => id.startsWith(owner))
        .map(([, key]) => key),
    );
    return matches.size === 1 ? [...matches][0] : undefined;
  };
  const assigned = new Map<string, number[]>();
  const taken = new Set<number>();
  const give = (key: string, number: number) => {
    (assigned.get(key) ?? assigned.set(key, []).get(key)!).push(number);
    taken.add(number);
  };
  for (const [number, pull] of pulls) {
    const key = ownerTask(pull.fields.owner);
    if (key) give(key, number);
  }
  const before = (pull: SubjectState, start: number) => {
    const at = landedAt(pull);
    return at !== undefined && Date.parse(at) < start;
  };
  for (const [number, pull] of pulls) {
    if (taken.has(number)) continue;
    for (const [key, group] of groups)
      if (
        group.issue &&
        !before(pull, group.start) &&
        (listed(pull.fields.closes, group.issue) ||
          listed(pull.fields.fixedIssues, group.issue))
      ) {
        give(key, number);
        break;
      }
  }
  for (const [key, group] of groups) {
    if (!group.issue || assigned.has(key)) continue;
    const plan = state.subjects[`issue:${group.issue}`]?.fields.plan_id;
    for (const [number, pull] of pulls)
      if (
        !taken.has(number) &&
        !before(pull, group.start) &&
        namesIssue(pull, group.issue, plan)
      )
        give(key, number);
  }
  for (const numbers of assigned.values()) numbers.sort((a, b) => a - b);
  return assigned;
}

/** The length of the union of some time intervals. */
function coveredMs(intervals: [number, number][]): number {
  let total = 0;
  let end = -Infinity;
  for (const [start, stop] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (stop <= end) continue;
    total += stop - Math.max(start, end);
    end = stop;
  }
  return total;
}

/** A review row's round: its recorded verdict number, else its place among its gate's started sessions. */
export function roundOf(row: ReviewRequest, started: readonly ReviewRequest[]) {
  if (typeof row.round === 'number' && row.round >= 1) return row.round;
  const same = started
    .filter(
      (one) =>
        one.number === row.number &&
        one.reviewer === row.reviewer &&
        !one.proofPlan,
    )
    .sort((a, b) =>
      (a.startedAt ?? a.requestedAt).localeCompare(
        b.startedAt ?? b.requestedAt,
      ),
    );
  return Math.max(1, same.indexOf(row) + 1);
}

function taskRow(
  issue: string | null,
  sessions: [string, TaskCost][],
  pulls: number[],
  state: FactoryState,
  reviews: readonly ReviewRequest[],
  claims: readonly Claim[],
  repository: string,
): TaskRow {
  const missing: string[] = [];
  let builder = 0;
  for (const [id, one] of sessions) {
    if (one.cost === null || !Number.isFinite(one.cost))
      missing.push(`builder session ${shortSession(id)} has no cost recorded`);
    else builder += one.cost;
    if (one.unpricedRequests)
      missing.push(
        `builder session ${shortSession(id)} has ${one.unpricedRequests} unpriced request${one.unpricedRequests === 1 ? '' : 's'}`,
      );
  }
  const numbers = new Set(pulls);
  const own = reviews.filter(
    (row) => row.repo === repository && numbers.has(row.number),
  );
  // A request no session took cost nothing; one a session took has a cost record, or should.
  const started = own.filter((row) => row.agent && !row.unstarted);
  const entries = new Map<string, ReviewEntry>();
  for (const row of started) {
    const gate = row.reviewer === 'g5' ? 'G5' : 'G6';
    const round = row.proofPlan ? 1 : roundOf(row, started);
    const key = `${row.number}\u0000${gate}\u0000${row.proofPlan ? 'plan' : round}`;
    const entry = entries.get(key) ?? {
      pull: row.number,
      gate,
      round,
      proofPlan: row.proofPlan,
      extra: false,
      sessions: 0,
      dollars: 0,
      unknown: 0,
    };
    entry.sessions += 1;
    if (row.extraRound) entry.extra = true;
    const amount = row.cost?.amount;
    if (typeof amount === 'number' && Number.isFinite(amount))
      entry.dollars += amount;
    else entry.unknown += 1;
    const unpriced = row.cost?.unpricedRequests;
    if (unpriced)
      missing.push(
        `${gate} ${row.proofPlan ? 'proof plan' : `round ${round}`} on #${row.number} has ${unpriced} unpriced request${unpriced === 1 ? '' : 's'}`,
      );
    entries.set(key, entry);
  }
  const reviewEntries = [...entries.values()].sort(
    (a, b) =>
      a.pull - b.pull ||
      a.gate.localeCompare(b.gate) ||
      Number(b.proofPlan) - Number(a.proofPlan) ||
      a.round - b.round,
  );
  let firstRounds = 0;
  let laterRounds = 0;
  for (const entry of reviewEntries) {
    if (entry.round > 1) laterRounds += entry.dollars;
    else firstRounds += entry.dollars;
    if (entry.unknown)
      missing.push(
        `${entry.gate} ${entry.proofPlan ? 'proof plan' : `round ${entry.round}`} on #${entry.pull} has ${entry.unknown === 1 ? 'a session' : `${entry.unknown} sessions`} with no cost recorded`,
      );
  }
  const claimedAt = firstClaim(
    issue,
    sessions.map(([id]) => id),
    claims,
  );
  if (issue && !claimedAt)
    missing.push('no claim by its sessions in the event log');
  let landed: string | null = null;
  for (const number of pulls) {
    const at = landedAt(state.subjects[`pr:${number}`]);
    if (at && (!landed || Date.parse(at) > Date.parse(landed))) landed = at;
  }
  const claimToLandingMs =
    claimedAt && landed && Date.parse(landed) >= Date.parse(claimedAt)
      ? Date.parse(landed) - Date.parse(claimedAt)
      : null;
  // A landing before the first claim the log has: the task's own first
  // claim is from before the log's start, so the claim is not known.
  if (claimedAt && landed && claimToLandingMs === null)
    missing.push(
      'no claim by its sessions before its landing in the event log',
    );
  const reviewWaitMs = coveredMs(
    own.flatMap((row): [number, number][] =>
      isTime(row.finishedAt) &&
      Date.parse(row.finishedAt) > Date.parse(row.requestedAt)
        ? [[Date.parse(row.requestedAt), Date.parse(row.finishedAt)]]
        : [],
    ),
  );
  const ordered = [...sessions].sort(
    (a, b) => Date.parse(a[1].at) - Date.parse(b[1].at),
  );
  return {
    issue,
    sessions: ordered.map(([id]) => id),
    slots: [...new Set(ordered.map(([, one]) => one.slot))],
    finishedAt: ordered.at(-1)![1].at,
    builder,
    reviews: reviewEntries,
    firstRounds,
    laterRounds,
    total: builder + firstRounds + laterRounds,
    pulls,
    claimedAt,
    landedAt: landed,
    claimToLandingMs,
    reviewWaitMs,
    missing,
  };
}

/** Exclude claims from earlier landings when an issue was reopened. */
export function previousLanding(
  state: FactoryState,
  products: Iterable<SubjectState>,
  issue: string,
  start: number,
) {
  let attempt = -Infinity;
  for (const pull of products) {
    const at = landedAt(pull);
    if (
      at &&
      Date.parse(at) < start &&
      namesIssue(pull, issue, state.subjects[`issue:${issue}`]?.fields.plan_id)
    )
      attempt = Math.max(attempt, Date.parse(at));
  }
  return attempt;
}

/** Finished sessions grouped by task, with the earliest linked start. */
export function taskGroups(
  book: Pick<CostBook, 'finished'>,
  claims: readonly Claim[],
) {
  const groups = new Map<
    string,
    {
      issue: string | null;
      sessions: string[];
      costs: [string, TaskCost][];
      /** When it started: its first session's start or claim, whichever is earlier. */
      start: number;
    }
  >();
  for (const [id, one] of Object.entries(book.finished)) {
    const key = one.issue ? `issue:${one.issue}` : `session:${id}`;
    const group = groups.get(key) ?? {
      issue: one.issue,
      sessions: [],
      costs: [],
      start: Infinity,
    };
    group.sessions.push(id);
    group.costs.push([id, one]);
    group.start = Math.min(
      group.start,
      Date.parse(one.at) - (one.elapsedMs ?? 0),
    );
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const claimed = firstClaim(group.issue, group.sessions, claims);
    if (claimed) group.start = Math.min(group.start, Date.parse(claimed));
  }
  return groups;
}

/** Each task that finished in the `days` before `now`, most known dollars first. */
export function taskCosts(inputs: {
  repository?: string;
  currentOnly?: boolean;
  book: Pick<CostBook, 'finished'>;
  reviews: readonly ReviewRequest[];
  state: FactoryState;
  claims: readonly Claim[];
  now: Date;
  days: number;
}): TaskCosts {
  const { book, reviews, now, days, state, claims } = inputs;
  const latest = state.archives?.at(-1);
  if (latest) {
    const { cut } = latest;
    const partition = (old: boolean) =>
      taskCosts({
        ...inputs,
        book: {
          finished: Object.fromEntries(
            Object.entries(book.finished).filter(
              ([, row]) => row.at <= cut === old,
            ),
          ),
        },
        reviews: reviews.filter((row) => row.requestedAt <= cut === old),
        claims: claims.filter((row) => row.at <= cut === old),
        state: {
          ...state,
          archives: old ? state.archives?.slice(0, -1) : undefined,
          subjects: old ? latest.subjects : state.subjects,
        },
      });
    if (inputs.currentOnly) return partition(false);
    const before = partition(true);
    const after = partition(false);
    return {
      ...after,
      coveredFrom: coveredFrom(book),
      tasks: [...before.tasks, ...after.tasks].sort(
        (a, b) => b.total - a.total,
      ),
    };
  }
  const until = now.getTime();
  const from = until - days * DAY_MS;
  const groups = taskGroups(book, claims);
  const pulls = assignPulls(groups, state);
  const covered = coveredFrom(book);
  const recorded = new Set(Object.keys(book.finished).map(shortSession));
  const products = [...productPulls(state).values()];
  /**
   * A claim of the issue, before the task's first known session and before
   * the record's oldest session, by a session the record does not hold: a
   * session of the task the record has pruned. A claim from before a pull
   * request of the issue landed is an earlier attempt's, not this task's.
   */
  const prunedClaim = (issue: string, start: number, oldest: string) => {
    const attempt = previousLanding(state, products, issue, start);
    return claims.find(
      (claim) =>
        claim.issue === issue &&
        !recorded.has(claim.by.split(':')[1] ?? '') &&
        Date.parse(claim.at) < start &&
        Date.parse(claim.at) < Date.parse(oldest) &&
        Date.parse(claim.at) > attempt,
    );
  };
  const tasks: TaskRow[] = [];
  const inProgress: string[] = [];
  for (const [key, group] of groups) {
    const finished = Math.max(
      ...group.costs.map(([, one]) => Date.parse(one.at)),
    );
    if (!(finished >= from && finished <= until)) continue;
    const subject = group.issue
      ? state.subjects[`issue:${group.issue}`]
      : undefined;
    // A live session still on the issue: the task is not finished yet.
    if (
      group.issue &&
      subject?.state !== 'closed' &&
      typeof subject?.fields.claimed_by === 'string' &&
      claimUntil(subject) > until
    ) {
      inProgress.push(group.issue);
      continue;
    }
    const row = taskRow(
      group.issue,
      group.costs,
      pulls.get(key) ?? [],
      state,
      reviews,
      claims,
      inputs.repository ?? PRODUCT_REPO,
    );
    const pruned =
      covered && group.issue
        ? prunedClaim(group.issue, group.start, covered)
        : undefined;
    if (pruned)
      row.missing.push(
        `an earlier claim by session ${pruned.by.split(':')[1]} at ${minute(pruned.at)} has no builder cost: the cost record keeps only the newest ${COST_KEEP} finished sessions and those of the last 7 days`,
      );
    tasks.push(row);
  }
  tasks.sort(
    (a, b) =>
      b.total - a.total || Date.parse(b.finishedAt) - Date.parse(a.finishedAt),
  );
  return {
    from: new Date(from).toISOString(),
    until: new Date(until).toISOString(),
    days,
    tasks,
    inProgress: inProgress.sort((a, b) => Number(a) - Number(b)),
    coveredFrom: covered,
  };
}

const money = (n: number) => `$${n.toFixed(2)}`;
const percent = (part: number, whole: number) =>
  whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '-';
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const taskName = (task: TaskRow) =>
  task.issue ? `#${task.issue}` : `session ${shortSession(task.sessions[0]!)}`;

const reviewCell = (task: TaskRow) => {
  if (!task.reviews.length) return task.pulls.length ? 'none' : '-';
  const byPull = new Map<number, string[]>();
  for (const entry of task.reviews) {
    const name = entry.proofPlan ? 'plan' : `r${entry.round}`;
    const dollars =
      entry.unknown === entry.sessions
        ? 'unknown'
        : `${money(entry.dollars)}${entry.unknown ? ' + unknown' : ''}`;
    const notes = [
      ...(entry.extra ? ['extra'] : []),
      ...(entry.sessions > 1 ? [`${entry.sessions} sessions`] : []),
    ];
    (
      byPull.get(entry.pull) ?? byPull.set(entry.pull, []).get(entry.pull)!
    ).push(
      `${entry.gate} ${name} ${dollars}${notes.length ? ` (${notes.join(', ')})` : ''}`,
    );
  }
  return [...byPull]
    .map(([pull, parts]) => `#${pull}: ${parts.join(', ')}`)
    .join('; ');
};

const claimToLanding = (task: TaskRow) =>
  task.claimToLandingMs !== null
    ? elapsedTime(task.claimToLandingMs)
    : task.landedAt
      ? 'unknown'
      : 'not landed';

/**
 * The report `crewmill cost tasks` prints. `problems` are records that could
 * not be read, said first, so an unreadable record never reads as a quiet window.
 */
export function renderTaskCosts(
  result: TaskCosts,
  problems: readonly string[] = [],
): string {
  const { tasks } = result;
  const lines = [
    `# Task cost, the ${plural(result.days, 'day')} to ${minute(result.until)} UTC`,
    '',
    ...problems.flatMap((problem) => [`Not read: ${problem}.`, '']),
  ];
  if (
    result.coveredFrom &&
    Date.parse(result.coveredFrom) > Date.parse(result.from)
  )
    lines.push(
      `Not fully covered: the cost record keeps the newest ${COST_KEEP} finished sessions and those of the last 7 days, and its oldest is from ${minute(result.coveredFrom)} UTC, so tasks that finished from ${minute(result.from)} UTC until then may be missing from this report and its totals.`,
      '',
    );
  if (!tasks.length) {
    lines.push(
      `No task finished since ${minute(result.from)} UTC.${result.inProgress.length ? ` ${plural(result.inProgress.length, 'issue')} with a finished session ${result.inProgress.length === 1 ? 'is' : 'are'} still claimed: ${result.inProgress.map((issue) => `#${issue}`).join(', ')}.` : ''}`,
      '',
    );
    return `${lines.join('\n')}\n`;
  }
  const sum = (pick: (task: TaskRow) => number) =>
    tasks.reduce((total, task) => total + pick(task), 0);
  const total = sum((task) => task.total);
  const builder = sum((task) => task.builder);
  const first = sum((task) => task.firstRounds);
  const later = sum((task) => task.laterRounds);
  const review = first + later;
  const complete = tasks.filter((task) => !task.missing.length);
  const incomplete = tasks.length - complete.length;
  const median = complete.length
    ? medianOfSorted(complete.map((task) => task.total).sort((a, b) => a - b))
    : null;
  const top = tasks.slice(0, TOP_TASKS);
  const topTotal = top.reduce((sum, task) => sum + task.total, 0);
  lines.push(
    `${plural(tasks.length, 'finished task')} cost ${money(total)} known: ${money(builder)} in builder sessions and ${money(review)} in review, of which ${money(later)} in review rounds beyond the first (${percent(later, total)} of all cost, ${percent(later, review)} of review cost).`,
    median === null
      ? `No task's figures are complete, so there is no median task; ${plural(incomplete, 'task')} ${incomplete === 1 ? 'is' : 'are'} shown with what is known.`
      : `The median task cost ${money(median)} (of ${plural(complete.length, 'complete task')})${incomplete ? `; ${plural(incomplete, 'task')} ${incomplete === 1 ? 'is' : 'are'} incomplete and shown with what is known` : ''}.`,
    ...(result.inProgress.length
      ? [
          `Left out, still claimed by a live session: ${result.inProgress.map((issue) => `#${issue}`).join(', ')}.`,
        ]
      : []),
    '',
    '## Top tasks by cost',
    '',
    `The top ${plural(top.length, 'task')} cost ${money(topTotal)}, ${percent(topTotal, total)} of all cost.`,
    '',
    '| Task | Total | Builder | Review, first rounds | Review, later rounds | Claim to landing | Waiting on review | Complete |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...top.map(
      (task) =>
        `| ${taskName(task)} | ${money(task.total)} | ${money(task.builder)} | ${money(task.firstRounds)} | ${money(task.laterRounds)} | ${claimToLanding(task)} | ${task.reviewWaitMs ? elapsedTime(task.reviewWaitMs) : '-'} | ${task.missing.length ? 'no' : 'yes'} |`,
    ),
    '',
    '## Every task',
    '',
    '| Task | Finished | Builder sessions | Builder | Review by pull request, gate and round | Review | Total | Claim to landing | Incomplete |',
    '| --- | --- | --- | ---: | --- | ---: | ---: | ---: | --- |',
    ...tasks.map(
      (task) =>
        `| ${taskName(task)} | ${minute(task.finishedAt)} | ${task.sessions.length} (${task.slots.join(', ')}) | ${money(task.builder)} | ${reviewCell(task)} | ${money(task.firstRounds + task.laterRounds)} | ${money(task.total)} | ${claimToLanding(task)} | ${task.missing.join('; ')} |`,
    ),
    '',
    "How this is read: a task is an issue's finished builder sessions together, in the window by when the last one finished, from the task runner's cost record. Its pull requests are those whose owner marker names one of its sessions, else those that close its issue, else those that name it.",
    "Review cost is each review session's recorded cost on those pull requests, by gate and the gate's verdict round (r1 is its first round; extra marks a round the lead allowed past the policy's limit). Claim to landing runs from its sessions' first claim in the event log to its last landed pull request; waiting on review is the wall time with one of its reviews asked and not yet answered.",
    'A missing record (a session whose cost was never read, a review session with no cost, no claim in the log) is listed under Incomplete and left out of the dollars, which are then a floor (unknown, not zero): the median is of the complete tasks only.',
  );
  return `${lines.join('\n')}\n`;
}

/** The task cost report from the installation's records. Writes nothing. */
export function taskCostReport(
  paths: Paths,
  state: FactoryState,
  now: Date,
  days: number,
): string {
  const problems: string[] = [];
  return renderTaskCosts(
    readTaskRows(paths, state, now, days, PRODUCT_REPO, problems),
    problems,
  );
}

export function readTaskRows(
  paths: Paths,
  state: FactoryState,
  now: Date,
  days: number,
  repository: string,
  problems: string[] = [],
  currentOnly = false,
) {
  const book = readTaskCosts(paths.root, (line) =>
    problems.push(
      `${line}, so no builder session is known and the tasks below (if any) are not all there is`,
    ),
  );
  const claims = claimsFromLog(readTail(paths, 0).lines);
  // A review is asked after its task's claim and retired after that, so the
  // archive is read from the earliest claim or session start of the window's tasks.
  const from = now.getTime() - days * DAY_MS;
  let since = from;
  const issues = new Set<string>();
  for (const one of Object.values(book.finished)) {
    const at = Date.parse(one.at);
    if (!(at >= from)) continue;
    since = Math.min(since, at - (one.elapsedMs ?? 0));
    if (one.issue) issues.add(one.issue);
  }
  for (const claim of claims)
    if (issues.has(claim.issue)) since = Math.min(since, Date.parse(claim.at));
  const reviews = readAllReviews(paths, {
    since: new Date(since - DAY_MS),
  });
  return taskCosts({
    book,
    reviews,
    state,
    claims,
    now,
    days,
    repository,
    currentOnly,
  });
}
