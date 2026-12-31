import { readTurns, turnLines, type Turns } from './merge-turns.ts';
import { processReading } from './host-readings.ts';
import { hostStatus } from './host-pressure.ts';
import { dependencyEnds, type DependencyEnd } from './collectors/backlog.ts';
import { perClosedIssueLines } from './task-metrics.ts';
import {
  observationDeadline,
  type CollectSchedule,
} from './collect-schedule.ts';
// `crewmill status`: how things are going, for the owner's desk and the owner.
// A short plain-text report from live local state: the
// folded event log (what the collectors read from GitHub and Paseo every two
// minutes), the watch's state lines, the merge job's last pass over the pull
// requests of the repository it merges (project.ts), the capacity file and
// Paseo's limit records, and the cost snapshots. It reads no network and sends nothing, so asking costs no
// shared quota and wakes nobody.
import { readFileSync } from 'node:fs';
import { bundleProblems, holdingBundle } from './bundles.ts';
import { capWarnings, type RegistryCaps } from './cap-warnings.ts';
import { SEATS } from './builders.ts';
import {
  ADOPT_REQUEST_MS,
  adoptRequest,
  builderBranch,
  bundleBlockers,
  claimAlive,
  hasUnownedPull,
  isBuilderLabel,
  issueUrgency,
  liveClaim,
  priorityClaimProblem,
  priorityIssue,
  seatProblems,
  unownedClaimable,
  unreadDependsOn,
  seatProblemText,
  dispatchState,
  filedGoalTasks,
} from './claims.ts';
import { overdueOwnerSummary } from './decision-context.ts';
import { deskHoldReasons, issueDecisions } from './issue-decisions.ts';
import { deskLimit, deskLimitStatus } from './desk-limit.ts';
import type { Report } from './cost.ts';
import { receiptBook, repositoryState } from './repository-name.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import { trainOrder } from './landings.ts';
import { OPERATIONS_SUBJECT } from './project-operations.ts';
import {
  CHECK_REQUEST,
  FACTORY,
  OPS_HOOKS,
  PRODUCT,
  REVIEW_POLICY,
  REVIEW_SESSION_LIMITS,
  TASK_PROJECT,
} from './project.ts';
import type { CheckRequestSettings } from './project-types.ts';
import { checksWait } from './check-request.ts';
import type { CompiledReviewPolicy } from './review-policy.ts';
import { QUEUE_WINDOW_MS, rootFailures, type QueueRuns } from './queue-runs.ts';
import {
  productQueueEngine,
  queueEntryFromField,
  type MergeQueueEngine,
  type QueueEntrySnapshot,
} from './merge-queue/index.ts';
import { queueReason } from './queue-blockers.ts';
import { foldInReason, pendingFoldIns } from './fold-in-hold.ts';
import type { readFactoryReleaseBlock } from './watch-probes.ts';
import {
  carriedFrom,
  currentHeadReviews,
  g5Approved,
  g5Needed,
  g6Missing,
  gatesApproved,
  refusedCarries,
} from './review-facts.ts';
import {
  CLOSED_GRACE_MS,
  closedSince,
  elapsedTime,
  issuesNamedBy,
  writer,
  issueAllowsTaskStart,
  medianOfSorted,
  priorityContext,
  priorityStartProblem,
  neverStarts,
  TASK_COST_WEEK_MS,
  type TaskCost,
} from './task-runner.ts';

/** The report stays within this many lines: its lists shorten to fit (fitLines). */
export const MAX_LINES = 60;
/** How far back "landed" reaches. */
const DAY_MS = 24 * 3_600_000;
/** Default collector freshness window (the dashboard's rule). */
const STALE_MS = 10 * 60_000;

export interface StatusInput {
  state: FactoryState;
  now: Date;
  collectSchedule?: CollectSchedule;
  /** The watch's lines the state answers (stateWatchLines). */
  watch: string[];
  /** `crewmill capacity`'s lines. */
  capacity: string[];
  /** Today's cost so far, or null when no snapshot was taken today. */
  cost: Report | null;
  /** When the last cost snapshot was taken. */
  costAt: string | null;
  taskCosts?: readonly TaskCost[];
  /** The merge job's last pass over this repository (factory-merge.json), or null. */
  factoryMerge: {
    last?: string;
    turns?: Turns;
    said: Record<string, string>;
    /** The repository `said` speaks of; the factory's for a file from before it was kept. */
    repo?: string;
    /** The open pull requests with no session owner marker, by number: their branch. */
    unowned?: Record<string, string>;
  } | null;
  /** The last bounded read of completed queue CI runs. */
  queueRuns?: QueueRuns | null;
  /** The project's queue gate state and what pending heads wait on. */
  queueGate?: string | null;
  /** Landing wait, starvation retries and recent busy-host outcomes. */
  contractWait?: string | null;
  /** Fork pull requests the contract runs hold (contractForksLine). */
  contractForks?: string | null;
  /** Contract tests near their time limit: a header, then one per test (contractTimesLines). */
  contractTimes?: string[];
  factoryReleaseBlock?: ReturnType<typeof readFactoryReleaseBlock>;
  mainSafety?: string;
  mainHealth?: string;
  /** Every entry of the quarantine list (main-health.ts quarantineLines). */
  quarantine?: string[];
  /** The open Actions budget incident (actions-budget.ts). */
  actionsBudget?: string | null;
  /** Today's published AWS spot fleet spend line (fleet-spend.ts). */
  fleetSpend?: string | null;
  /** Kinds of the lead's alerts acknowledged until a time (watch-acks.ts). */
  acks?: string[];
  cpuPressure?: string[];
  reviewSessions?: string;
  /** The waiting reviews and the next dispatch (review-dispatch.ts). */
  reviewQueue?: readonly string[];
  /** The lead's open and lately spent review round grants (review-grants.ts). */
  roundGrants?: readonly string[];
  /** The finished workspaces the workspace sweep left waiting, or null before its first report. */
  workspaceSweep?: {
    at: string;
    count: number;
    reasons: readonly (readonly [string, number])[];
    /** Workspaces kept for a reason only a person can settle, by its label. */
    review?: readonly (readonly [string, readonly string[]])[];
  } | null;
  /** Override the active review policy in tests. */
  reviewPolicy?: CompiledReviewPolicy;
  /** Override the project's check request in tests. */
  checkRequest?: CheckRequestSettings | null;
  /** The installation registry's caps on this project (session-caps.ts `projectCapsOf`). */
  sessionCaps?: RegistryCaps;
  /** This project's id in the installation registry (FACTORY_PROJECT_ID). */
  projectId?: string;
}

const clip = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 3)}...` : text;
const hhmm = (iso: string | null | undefined) =>
  iso ? `${iso.slice(11, 16)}Z` : '?';
function ago(now: Date, iso: string | null | undefined): string {
  const ms = now.getTime() - Date.parse(String(iso));
  if (!Number.isFinite(ms)) return 'never';
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}
function dependencyEndText(end: DependencyEnd) {
  const name = end.issue.includes('#') ? end.issue : `#${end.issue}`;
  if (end.by === 'landed') return `${name} landed in PR #${end.pr}`;
  if (end.by === 'plan-task') return `${name} plan task ${end.task} done`;
  return `${name} closed`;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((one): one is string => typeof one === 'string')
    : [];

function taskCostLines(tasks: readonly TaskCost[], now: Date): string[] {
  const to = now.getTime();
  const recent = tasks.filter((task) => {
    const at = Date.parse(task.at);
    return at >= to - TASK_COST_WEEK_MS && at <= to;
  });
  const elapsed = recent
    .flatMap((task) => (task.elapsedMs === undefined ? [] : [task.elapsedMs]))
    .sort((a, b) => a - b);
  const priced = recent
    .filter(
      (task): task is TaskCost & { cost: number } =>
        task.cost !== null && task.cost > 0,
    )
    .sort((a, b) => a.cost - b.cost);
  const dollars = (n: number) => `$${n.toFixed(2)}`;
  const cost = priced.length
    ? `${dollars(medianOfSorted(priced.map((task) => task.cost)))} (${priced.length} priced)`
    : 'unknown';
  const duration = elapsed.length
    ? `${elapsedTime(medianOfSorted(elapsed))} (${elapsed.length} timed)`
    : 'unknown';
  const line = `Tasks (last 7 days): ${recent.length} finished, median cost ${cost}, median elapsed ${duration}`;
  const worst = priced
    .slice(-3)
    .reverse()
    .map(
      (task) =>
        `${task.issue ? `#${task.issue} ` : ''}${task.slot} ${dollars(task.cost)}${task.provider === 'codex' ? (task.unpricedRequests ? ' partial est.' : ' est.') : ''}${task.elapsedMs === undefined ? '' : ` (${elapsedTime(task.elapsedMs)})`}`,
    );
  return worst.length ? [line, `  Highest cost: ${worst.join(', ')}`] : [line];
}

/** A list the report may shorten, in its own place. */
interface List {
  items: string[];
  most: number;
  /** What the line for the rest counts, where no header above the list says it. */
  what: string;
}

/** Up to `most` of `items`, and a line for the rest. */
const capped = (items: string[], most: number, what = ''): List => ({
  items,
  most,
  what,
});

function listLines({ items, what }: List, shown: number): string[] {
  if (items.length <= shown) return items.map((item) => `  ${item}`);
  const rest = items.length - shown + 1;
  return [
    ...items.slice(0, shown - 1).map((item) => `  ${item}`),
    shown > 1
      ? `  ... and ${rest} more${what}`
      : `  ... ${rest}${what} not shown`,
  ];
}

/**
 * The report within MAX_LINES. Cutting the end would drop whole sections, the
 * cost line first, so the longest lists give up lines instead, each saying in
 * its own place how many it left out. Only when every list is at one item and
 * its count do the lists fall to the count alone, and then the blank lines go.
 * A line that is not part of a list is never dropped.
 */
function fitLines(report: readonly (string | List)[]): string[] {
  const shown = new Map<List, number>();
  let over = -MAX_LINES;
  for (const entry of report) {
    if (typeof entry === 'string') over++;
    else {
      const count = Math.min(entry.items.length, entry.most);
      shown.set(entry, count);
      over += count;
    }
  }
  for (const floor of [2, 1]) {
    while (over > 0) {
      let longest: List | undefined;
      for (const [list, count] of shown)
        if (count > floor && (!longest || count > shown.get(longest)!))
          longest = list;
      if (!longest) break;
      shown.set(longest, shown.get(longest)! - 1);
      over--;
    }
  }
  return report
    .flatMap((entry) =>
      typeof entry === 'string' ? [entry] : listLines(entry, shown.get(entry)!),
    )
    .filter((line) => line !== '' || over-- <= 0);
}

/** The owning role of a pull request subject, as the collector recorded it. */
const ownerOf = (subject: SubjectState) =>
  subject.role ??
  (typeof subject.fields.owner_role === 'string'
    ? subject.fields.owner_role
    : null);

type PullKind = 'draft' | 'review' | 'changes' | 'approved' | 'queued';

/** Where an open pull request stands, by GitHub's flags and the reviewer's verdict on its head (as the collector reads it). */
export function pullKind(
  subject: SubjectState,
  draft?: SubjectState,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
  queueEngine: MergeQueueEngine = productQueueEngine(),
): PullKind {
  const { fields } = subject;
  const labels = strings(fields.labels);
  const reviews = currentHeadReviews(subject);
  if (reviews.some(({ word }) => word === 'CHANGES')) return 'changes';
  if (fields.draft === true) return 'draft';
  const queueStatus = queueEngine.status({
    repo: PRODUCT.repo,
    number: Number(subject.id.replace(/^pr:/, '')) || 0,
    labels,
    hasDraft: Boolean(draft),
    train: typeof fields.train === 'string' ? fields.train : null,
    queueEntry: queueEntryFromField(fields.queueEntry),
  });
  if (queueStatus.kind === 'queued' || queueStatus.kind === 'checking')
    return 'queued';
  if (
    !Array.isArray(fields.headReviews) &&
    fields.g5Verdict === 'CHANGES' &&
    (!subject.sha || fields.g5Head === subject.sha)
  )
    return 'changes';
  // Every gate required under the active review policy is satisfied (430).
  if (gatesApproved(subject, policy)) return 'approved';
  return 'review';
}

/** Where GitHub's queue holds a pull request, which it holds in no draft. */
const entryWait = (entry: QueueEntrySnapshot) =>
  entry.state === 'checking' ? 'tested or merging' : 'waiting its turn';

function queueDraftStatus(draft: SubjectState): string {
  switch (draft.state) {
    case 'ci':
      return `${draft.id} running`;
    case 'red': {
      const jobs = draft.fields.failed_jobs;
      const bisection =
        Array.isArray(draft.fields.checking) &&
        draft.fields.checking.length > 1;
      return `${draft.id} red${typeof jobs === 'string' ? ` (${clip(jobs, 60)})` : ''}${bisection ? ', waiting for bisection' : ''}`;
    }
    case 'green':
      return `${draft.id} passed`;
    default:
      return `${draft.id} waiting for CI`;
  }
}

/** Why an open pull request is held or red, or null. */
export function pullTrouble(
  subject: SubjectState,
  draft?: SubjectState,
  now = Date.now(),
  checkRequest: CheckRequestSettings | null = CHECK_REQUEST,
  queueEngine: MergeQueueEngine = productQueueEngine(),
): string | null {
  const { fields } = subject;
  const labels = strings(fields.labels);
  const why: string[] = [];
  if (subject.state === 'blocked' || labels.includes(PRODUCT.labels.blocked))
    why.push(
      `blocked${typeof fields.reason === 'string' ? ` (${clip(fields.reason, 50)})` : ''}`,
    );
  if (labels.includes('hold')) why.push('hold');
  const queueStatus = queueEngine.status({
    repo: PRODUCT.repo,
    number: Number(subject.id.replace(/^pr:/, '')) || 0,
    labels,
    hasDraft: Boolean(draft),
    train: typeof fields.train === 'string' ? fields.train : null,
    queueEntry: queueEntryFromField(fields.queueEntry),
  });
  if (queueStatus.kind === 'left') why.push('dequeued');
  if (draft?.state === 'red')
    why.push(`queue draft ${queueDraftStatus(draft)}`);
  if (checksWait(subject, now, checkRequest) === 'missing')
    why.push('required checks missing on head');
  return why.length ? why.join(', ') : null;
}

/** The report's lines. */
export function statusLines(input: StatusInput): string[] {
  const { state, now } = input;
  const subjects = Object.values(state.subjects);
  const of = (kind: string) => subjects.filter((one) => one.kind === kind);
  const lines: (string | List)[] = [];

  // Freshness: everything below is as old as the collectors' last pass.
  const declared = new Set(OPS_HOOKS.watchProbes.map(({ id }) => id));
  const undeclared = Object.entries({
    actions: 'actions',
    deploys: 'deploys-and-health',
    'push-and-nightly': 'push-and-nightly',
    'fleet-readiness': 'fleet-readiness',
  })
    .filter(([, id]) => !declared.has(id))
    .map(([name]) => name);
  const collectors = Object.entries(state.collectors).filter(
    ([name]) => !undeclared.includes(name),
  );
  const stale = collectors
    .filter(
      ([, health]) =>
        !health.ok ||
        now.getTime() >
          observationDeadline(health.ts, STALE_MS, input.collectSchedule),
    )
    .map(
      ([name, health]) =>
        `${name} ${health.ok ? ago(now, health.ts) : 'failing'}`,
    );
  const paced = collectors
    .filter(
      ([, health]) =>
        health.ok &&
        now.getTime() - Date.parse(health.ts) > STALE_MS &&
        now.getTime() <=
          observationDeadline(health.ts, STALE_MS, input.collectSchedule),
    )
    .map(([name, health]) => `${name} ${ago(now, health.ts)}`);
  lines.push(
    `Factory status at ${now.toISOString().slice(0, 16)}Z: main ${state.main?.sha?.slice(0, 8) ?? '?'}, log folded ${ago(now, state.generated_at)}; ${stale.length ? `stale: ${stale.join(', ')}` : 'collectors fresh'}${paced.length ? `; paced: ${paced.join(', ')}` : ''}`,
  );

  if (undeclared.length)
    lines.push(
      'Probes: ' + undeclared.map((name) => name + ' not declared').join(', '),
    );

  const { hold: pressure, summary } = hostStatus();
  const processes = processReading();
  if (processes) lines.push(processes.summary);
  if (pressure)
    lines.push(
      `Additional builder starts wait: ${pressure}. Each project may still start its first builder within its caps.`,
    );
  lines.push(
    `Builder sessions: at most ${TASK_PROJECT.maxBuilderSessions} across ${SEATS.length} seats (${SEATS.map(({ role }) => role).join(', ')}), ${TASK_PROJECT.startsPerTick} starts per tick; at most ${TASK_PROJECT.maxSecondSessions ?? SEATS.length} seats may run a second session while their first only waits. ${summary}`,
  );
  for (const warning of capWarnings(
    input.projectId,
    {
      maxBuilderSessions: TASK_PROJECT.maxBuilderSessions,
      reviewSessions: REVIEW_SESSION_LIMITS,
    },
    input.sessionCaps ?? {},
  ))
    lines.push(`Session cap: ${warning}`);
  const operation = state.subjects[OPERATIONS_SUBJECT];
  if (operation && typeof operation.fields.reason === 'string') {
    const { operator, reason, changed } = operation.fields;
    const author = typeof operator === 'string' ? ` by ${operator}` : '';
    const keys =
      Array.isArray(changed) && changed.length
        ? ` (${changed.filter((key) => typeof key === 'string').join(', ')})`
        : '';
    lines.push(
      `Operating settings updated ${ago(now, operation.updated)}${author}${keys}: ${reason}`,
    );
  }

  if (input.factoryReleaseBlock) {
    const { installed, target, conclusion } = input.factoryReleaseBlock;
    lines.push(
      `Factory app stays at ${installed.slice(0, 9)}: CI of ${target.slice(0, 9)} on main is ${conclusion}`,
    );
  }

  if (TASK_PROJECT.startWaves !== undefined) {
    const counts = new Map<string, number>();
    for (const issue of of('issue')) {
      const { fields } = issue;
      const { wave } = fields;
      if (
        issue.state !== 'open' ||
        fields.backlog === false ||
        issueAllowsTaskStart(state, issue)
      )
        continue;
      const label =
        typeof wave === 'string' && wave
          ? `wave:${/^[a-z0-9][a-z0-9-]*$/.test(wave) ? wave : JSON.stringify(wave)}`
          : 'no wave label';
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const held = [...counts].sort(([a], [b]) => a.localeCompare(b));
    const note =
      TASK_PROJECT.startWaves.length === 0
        ? '. Takeovers of open pull requests still start.'
        : '';
    lines.push(
      `Task start wave hold: ${held.map(([label, count]) => `${label} (${count})`).join(', ') || 'no held issues'}${note}`,
    );
  }

  const limit = deskLimit(state);
  const desk = limit && deskLimitStatus(limit, now);
  if (desk) lines.push(desk);
  if (input.reviewSessions)
    lines.push(`Review sessions: ${input.reviewSessions}`);
  lines.push(...(input.reviewQueue ?? []));
  lines.push(...(input.roundGrants ?? []));
  if (input.taskCosts)
    lines.push(
      ...taskCostLines(input.taskCosts, now),
      ...perClosedIssueLines(
        input.taskCosts,
        state,
        now.getTime() - TASK_COST_WEEK_MS,
        now.getTime() + 1,
      ),
    );

  const unlabelledDefects = of('issue')
    .filter(
      ({ state, fields }) =>
        state === 'open' &&
        fields.backlog !== false &&
        (fields.flaky === true || fields.bug === true) &&
        !isBuilderLabel(fields.task_role),
    )
    .map(({ id }) => Number(id))
    .filter((id) => Number.isSafeInteger(id) && id > 0)
    .sort((a, b) => a - b);
  lines.push(
    `Open bugs and flakes without a builder label: ${unlabelledDefects.map((id) => `#${id}`).join(', ') || 'none'}`,
  );
  const dispatch = dispatchState(
    state,
    new Set(
      of('agent').flatMap(({ fields }) =>
        Array.isArray(fields.listed_sessions)
          ? fields.listed_sessions.map(String)
          : [],
      ),
    ),
  );
  // An issue the task runner can never start, whatever the builders' load.
  const noSeat = seatProblems(dispatch, now).sort(
    (a, b) => Number(a.issue.id) - Number(b.issue.id),
  );
  lines.push(
    `No seat can start: ${noSeat.length || 'none'}`,
    capped(
      noSeat.map(
        (problem) =>
          `#${problem.issue.id}: ${clip(seatProblemText(problem).replace(/\s+/g, ' '), 70)} (${clip(problem.issue.title ?? '', 50)})`,
      ),
      8,
    ),
  );

  // Every other open issue dispatch skips for a lasting cause, with the
  // cause dispatch itself names (issue 131): nothing starts it until someone
  // acts, and a held one is in its hold's own list.
  const context = priorityContext(dispatch, now);
  const never = neverStarts(dispatch, now, context);
  lines.push(
    `Dispatch never starts: ${never.length || 'none'}`,
    capped(
      never.map(
        ({ issue, problem }) =>
          `#${issue.id}: ${clip(problem.why.replace(/\s+/g, ' '), 150)} (${clip(issue.title ?? '', 50)})`,
      ),
      8,
    ),
  );

  // Every open issue with a `Depends on:` line dispatch does not read (issue
  // 362): it starts without waiting for what the line names. Said only when
  // there is one, to keep the report's line budget for its lists.
  const unread = unreadDependsOn(state);
  if (unread.length)
    lines.push(
      `Unread Depends on lines: ${unread.length} (write Depends on: #N or Depends on: issue N, comma separated, on a line of its own)`,
      capped(
        unread.map(
          ({ issue, lines: said }) =>
            `#${issue.id}: ${clip(said.map((line) => `"${line.replace(/\s+/g, ' ')}"`).join(', '), 120)} names nothing dispatch reads, so it starts without waiting (${clip(issue.title ?? '', 50)})`,
        ),
        8,
      ),
    );

  // Every open issue with a dependency that has ended, and how each ended
  // (closed, landed while its issue stays open, or its plan task done), so a
  // lead can tell why a task started while its prerequisite is still open.
  const released = of('issue')
    .flatMap((issue) => {
      if (issue.state !== 'open' || issue.fields.backlog === false) return [];
      const ends = dependencyEnds(issue.fields.dependency_ends);
      return ends.length ? [{ issue, ends }] : [];
    })
    .sort(
      (a, b) =>
        Number(b.ends.some(({ by }) => by !== 'closed')) -
          Number(a.ends.some(({ by }) => by !== 'closed')) ||
        Number(a.issue.id) - Number(b.issue.id),
    );
  lines.push(
    `Dependencies ended: ${released.length || 'none'}`,
    capped(
      released.map(({ issue, ends }) => {
        const still = strings(issue.fields.waiting_for_issues);
        const waits = still.length
          ? `; still waits for ${still.map((id) => (id.includes('#') ? id : `#${id}`)).join(', ')}`
          : '';
        return `#${issue.id}: ${clip(ends.map(dependencyEndText).join(', ') + waits, 150)} (${clip(issue.title ?? '', 50)})`;
      }),
      8,
    ),
  );

  // Every open main-red or train-priority issue no session works on, with
  // why it has not started: a cause dispatch names, or a free start.
  const urgent = of('issue')
    .filter(
      (issue) =>
        issue.state === 'open' &&
        issue.fields.backlog !== false &&
        priorityIssue(issue.fields) &&
        priorityClaimProblem(dispatch, issue, now) !== 'known',
    )
    .sort((a, b) => Number(a.id) - Number(b.id));
  lines.push(
    `Urgent issues no session works on: ${urgent.length || 'none'}`,
    capped(
      urgent.map((issue) => {
        const problem = priorityStartProblem(dispatch, issue, now, context);
        const asked = adoptRequest(dispatch, issue, now);
        const until = Date.parse(
          String(
            (issue.fields.adopt_request as { at?: unknown } | undefined)?.at,
          ),
        );
        const reason = problem
          ? problem.why
          : context.noSeat.has(issue.id)
            ? 'no seat can start it (above)'
            : `a builder seat can take it; it waits for a free start under the session caps${hasUnownedPull(dispatch, issue) ? ', and adopts its open PR' : ''}`;
        // The request is the lead's ask; the task runner honours it only on a
        // pass its slot can start (recycle.ts), so it is not a reservation.
        const why = asked
          ? `${reason}; the lead asked ${asked.slot} to adopt PR #${asked.pr} until ${hhmm(new Date(until + ADOPT_REQUEST_MS).toISOString())}`
          : reason;
        return `#${issue.id}: ${clip(why.replace(/\s+/g, ' '), 170)} (${clip(issue.title ?? '', 40)})`;
      }),
      8,
    ),
  );

  const builderPulls = of('pr')
    .filter(
      ({ state, fields }) =>
        state !== 'landed' &&
        state !== 'closed' &&
        fields.foreign_head !== true &&
        builderBranch(fields.branch),
    )
    .sort((a, b) => Number(a.id) - Number(b.id));
  const unmarked = builderPulls.filter(
    ({ fields }) =>
      typeof fields.owner !== 'string' &&
      fields.owner_marker_problem !== 'invalid markers' &&
      fields.owner_marker_problem !== 'repair unconfirmed',
  );
  const markerLine = ({ id, fields }: SubjectState) =>
    `#${id}: ${clip(String(fields.branch), 60)} (adopt it: crewmill-task adopt pr:${id} --for <session>)`;
  const unmarkedFactory = unmarkedFactoryLines(input.factoryMerge?.unowned);
  lines.push(
    `Builder PRs without an owner marker: ${unmarked.length + unmarkedFactory.length || 'none'}`,
    capped([...unmarked.map(markerLine), ...unmarkedFactory], 8),
  );
  const invalid = builderPulls.filter(
    ({ fields }) =>
      fields.owner_marker_problem === 'invalid markers' ||
      fields.owner_marker_problem === 'repair unconfirmed',
  );
  if (invalid.length)
    lines.push(
      `Builder PRs with invalid owner markers: ${invalid.length}`,
      capped(invalid.map(markerLine), 8),
    );

  // The issues those pull requests keep from nobody: any free builder seat
  // takes the issue and adopts the pull request, whatever slot its branch
  // names.
  const claimable = unownedClaimable(state, now).sort(
    (a, b) =>
      issueUrgency(b.issue) - issueUrgency(a.issue) ||
      Number(a.issue.id) - Number(b.issue.id),
  );
  lines.push(
    `Unowned PR, claimable: ${claimable.length || 'none'}`,
    capped(
      claimable.map(
        ({ issue, pulls }) =>
          `#${issue.id}: ${pulls.map(({ id }) => `PR #${id}`).join(', ')}${issueUrgency(issue) ? ' (train-priority or release-critical: offered first)' : ''} (${clip(issue.title ?? '', 50)})`,
      ),
      8,
    ),
  );

  const trains = of('train').filter(
    (train) =>
      /^q\d+$/.test(train.id) &&
      ['open', 'ci', 'red', 'green'].includes(train.state ?? ''),
  );
  // A stacked draft carries earlier PRs that it does not test. The newest
  // draft that actually checks the PR wins if a replacement is also open.
  const draftsByPull = new Map<string, SubjectState>();
  for (const train of trains.sort(
    (a, b) => trainOrder(a.id) - trainOrder(b.id),
  )) {
    if (!Array.isArray(train.fields.checking)) continue;
    for (const pull of train.fields.checking)
      if (Number.isSafeInteger(pull)) draftsByPull.set(String(pull), train);
  }
  const reviewPolicy = input.reviewPolicy ?? REVIEW_POLICY;
  const checkRequest =
    input.checkRequest === undefined ? CHECK_REQUEST : input.checkRequest;
  const kindOf = (pull: SubjectState) =>
    pullKind(pull, draftsByPull.get(pull.id), reviewPolicy);
  // Under a check request, what a review or draft head waits on first: a head
  // with no request is its owner's next step, not a wait on CI.
  const checksOf = (pull: SubjectState) => {
    const kind = kindOf(pull);
    if (kind !== 'review' && kind !== 'draft') return null;
    if (pull.fields.checks_held) return 'checks held for shared failure';
    const wait = checksWait(pull, now.getTime(), checkRequest);
    if (!wait) return null;
    return {
      'not-requested': 'checks not requested',
      running: 'requested checks not passed',
      failed: 'requested checks failed',
      unknown: 'requested checks unknown',
      missing: 'required checks missing on head',
    }[wait];
  };

  const waitingGoals = of('issue')
    .sort((a, b) => Number(a.id) - Number(b.id))
    .flatMap((goal) => {
      const tasks = filedGoalTasks(goal);
      if (!tasks) return [];
      const remaining = tasks.filter(
        (id) => state.subjects['issue:' + id]?.state !== 'closed',
      );
      const title = clip((goal.title ?? '').replace(/\s+/g, ' '), 70);
      return [
        `Goal #${goal.id} waiting for tasks (${remaining.length} open) ${title}`.trim(),
      ];
    });
  if (waitingGoals.length) lines.push(capped(waitingGoals, 8, ' goals'));

  // Tasks in progress: live claims and the pull requests that name them.
  const open = of('pr').filter(
    (one) => one.state !== 'landed' && one.state !== 'closed',
  );
  const claims = of('issue')
    .map((issue) => ({
      issue,
      by:
        typeof issue.fields.claimed_by === 'string'
          ? liveClaim(issue, now, state)
          : null,
    }))
    .filter(
      (one): one is { issue: SubjectState; by: string } =>
        one.by !== null && one.issue.state !== 'closed',
    );
  lines.push('', `In progress: ${claims.length} claimed`);
  lines.push(
    capped(
      claims.map(({ issue, by }) => {
        const pulls = open
          .filter(
            (pull) =>
              strings(pull.fields.refs).includes(`issue:${issue.id}`) ||
              issuesNamedBy(pull).includes(issue.id),
          )
          .map((pull) => {
            const checks = checksOf(pull);
            return `#${pull.id} ${kindOf(pull)}${checks ? `, ${checks}` : ''}`;
          });
        const role = by.split(':')[0]!;
        const id = state.subjects[`agent:${role}`]?.fields.agent;
        const since =
          typeof id === 'string' && writer(role, id) === by
            ? closedSince(state, role, id)
            : undefined;
        const status = since
          ? ` (closed, holding #${issue.id} since ${hhmm(new Date(since).toISOString())})`
          : '';
        return `issue ${issue.id} ${by}${status}: ${clip(issue.title ?? '', 50)}${pulls.length ? ` -> ${pulls.join(', ')}` : ' (no PR yet)'}`;
      }),
      10,
    ),
  );

  // Pull requests by where they stand.
  const byKind = new Map<PullKind, SubjectState[]>();
  for (const pull of open) {
    const kind = kindOf(pull);
    byKind.set(kind, [...(byKind.get(kind) ?? []), pull]);
  }
  const list = (kind: PullKind) =>
    (byKind.get(kind) ?? []).flatMap((pull) => {
      const draft = draftsByPull.get(pull.id);
      // GitHub's queue holds it in no draft: its entry says where it is.
      const entry = queueEntryFromField(pull.fields.queueEntry);
      // Name the reviewer the gate is waiting for, and keep the other blockers.
      const waitingFor = [
        ...(kind === 'queued' &&
        !draft &&
        g5Needed(pull, reviewPolicy) !== false &&
        !g5Approved(pull) &&
        Array.isArray(pull.fields.queueBlockers) &&
        pull.fields.queueBlockers.includes('gate')
          ? ['G5']
          : []),
        ...(g6Missing(pull, reviewPolicy) &&
        (kind === 'queued' ||
          (kind === 'review' &&
            (g5Approved(pull) || g5Needed(pull, reviewPolicy) === false)) ||
          (kind === 'draft' && g5Approved(pull)))
          ? ['G6']
          : []),
      ];
      const checks = checksOf(pull);
      if (kind === 'draft' && !waitingFor.length && !checks) return [];
      const others = Array.isArray(pull.fields.queueBlockers)
        ? pull.fields.queueBlockers.filter((blocker) => blocker !== 'gate')
        : pull.fields.queueBlockers;
      const gateless = (ready: string) =>
        waitingFor.length
          ? [
              `waiting for ${waitingFor.join(' and ')}`,
              ...(Array.isArray(others) && others.length
                ? [queueReason(others, ready)]
                : []),
            ].join(', ')
          : null;
      const foldIns =
        kind === 'approved' && pull.sha
          ? pendingFoldIns(currentHeadReviews(pull), pull.sha)
          : [];
      // An approved head names the merge job's own reason first, where it
      // lands these pull requests: the collector's blockers read only
      // GitHub's checks, not the contract runs (issue 316).
      // Pending fold-ins hold the head whatever else passes and need the
      // lead or a push, so they stay named beside the merge job's reason,
      // which reads CI and the contract runs before them.
      const judged =
        kind === 'approved'
          ? mergeJobReason(input.factoryMerge, pull.id, pull.sha)
          : null;
      const held = foldIns.length ? foldInReason(foldIns) : null;
      const status =
        kind === 'approved'
          ? judged || held
            ? [
                held,
                // The merge job naming fold-ins too: one count, the
                // collector's, which may be a pass newer.
                held && judged?.startsWith(FOLD_INS_PENDING) ? null : judged,
              ]
                .filter(Boolean)
                .join('; ')
            : queueReason(
                pull.fields.queueBlockers,
                'ready for a queue request',
                'waiting for queue conditions',
              )
          : kind === 'queued'
            ? draft
              ? queueDraftStatus(draft)
              : entry
                ? (gateless(entryWait(entry)) ?? entryWait(entry))
                : (gateless('waiting for a queue draft') ??
                  queueReason(
                    pull.fields.queueBlockers,
                    'waiting for a queue draft',
                  ))
            : kind === 'review' || kind === 'draft'
              ? (checks ?? gateless(''))
              : null;
      return `#${pull.id}${ownerOf(pull) ? ` ${ownerOf(pull)}` : ''} ${ago(now, pull.since)}${status ? ` (${status})` : ''}`;
    });
  lines.push(
    '',
    `Product pull requests open: ${open.length} (${(['review', 'changes', 'approved', 'queued', 'draft'] as const).map((kind) => `${byKind.get(kind)?.length ?? 0} ${kind}`).join(', ')}); queue drafts: ${trains.length}`,
  );
  for (const [kind, label] of [
    ['review', 'waiting for review'],
    ['approved', 'approved, not queued'],
    ['queued', 'in the merge queue'],
    ['draft', 'drafts waiting for review'],
  ] as const) {
    const items = list(kind);
    if (items.length)
      lines.push(
        `  ${label}: ${kind === 'approved' ? items.join(', ') : clip(items.join(', '), 110)}`,
      );
  }
  const reviews = open.flatMap((pull) =>
    currentHeadReviews(pull).map((review) => ({ pull, ...review })),
  );
  const changes = reviews.filter(({ word }) => word === 'CHANGES');
  const others = reviews.filter(({ word }) => word !== 'CHANGES');
  const reviewLines = [...changes, ...others].map(({ pull, ...review }) => {
    const { reviewer, word, at } = review;
    const description =
      word === 'CHANGES'
        ? `changes requested by ${reviewer}`
        : pendingFoldIns([review], review.head).length
          ? `${reviewer} APPROVE, fold-ins pending (${review.foldIns})`
          : `${reviewer} ${word}`;
    return `#${pull.id} ${description} ${at.slice(11, 16)} UTC`;
  });
  lines.push(capped(reviewLines, 5, ' review verdicts'));
  const carries = open.flatMap((pull) => {
    const approvals = (['g5', 'g6'] as const).flatMap((reviewer) => {
      const from = carriedFrom(pull, reviewer);
      return from
        ? [`${reviewer.toUpperCase()} carried from ${from.slice(0, 8)}`]
        : [];
    });
    return approvals.length ? [`#${pull.id} ${approvals.join(', ')}`] : [];
  });
  lines.push(capped(carries, 5, ' carried approvals'));
  // Why an approval of an earlier head did not carry, so nobody
  // has to open the gate's workflow logs to learn it.
  const refused = open.flatMap((pull) => {
    const reasons = refusedCarries(pull);
    return reasons.length ? [`#${pull.id} ${reasons.join('; ')}`] : [];
  });
  lines.push(capped(refused, 5, ' refused carries'));
  if (trains.length)
    lines.push(
      `  queue drafts: ${clip(trains.map(queueDraftStatus).join(', '), 110)}`,
    );

  // Landed on main in the last day: the Mergify landings history reads off main.
  const landed = of('train')
    .filter((train) => train.state === 'landed' && train.id.startsWith('pr-'))
    .map((train) => ({
      train,
      at:
        typeof train.fields.landed_at === 'string'
          ? train.fields.landed_at
          : train.since,
    }))
    .filter(({ at }) => now.getTime() - Date.parse(String(at)) <= DAY_MS)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const roles = new Map<string, number>();
  for (const { train } of landed) {
    const pull = state.subjects[`pr:${train.id.slice(3)}`];
    const role = (pull && ownerOf(pull)) ?? 'unknown';
    roles.set(role, (roles.get(role) ?? 0) + 1);
  }
  lines.push(
    '',
    `Landed on main in the last 24 h: ${landed.length}${
      landed.length
        ? ` (${[...roles]
            .sort((a, b) => b[1] - a[1])
            .map(([role, n]) => `${role} ${n}`)
            .join(
              ', ',
            )}); latest #${landed[0]!.train.id.slice(3)} at ${hhmm(landed[0]!.at)}`
        : ''
    }`,
  );

  const inQueueWindow = (at: string | null) => {
    const elapsed = now.getTime() - Date.parse(at ?? '');
    return elapsed >= 0 && elapsed <= QUEUE_WINDOW_MS;
  };
  const recentLandings = landed.filter(({ at }) => inQueueWindow(at)).length;
  const recentRuns = input.queueRuns?.runs.filter(({ at }) =>
    inQueueWindow(at),
  );
  const roots = recentRuns ? rootFailures(recentRuns) : null;
  const countPrefix = input.queueRuns?.complete ? '' : 'at least ';
  lines.push(
    `  Merge queue in the last 6 h: ${recentLandings} landed, ${
      recentRuns && input.queueRuns
        ? `${countPrefix}${roots!.failed} root ${roots!.failed === 1 ? 'failure' : 'failures'}${roots!.batches ? ` (${roots!.batches} of batch drafts)` : ''}, ${countPrefix}${recentRuns.filter(({ result }) => result === 'cancelled').length} cancelled, ${recentRuns.filter(({ result }) => result === 'unknown').length} unknown (CI data ${ago(now, input.queueRuns.at)})`
        : 'CI run counts unavailable'
    }`,
  );

  if (input.queueGate) lines.push(input.queueGate);
  if (input.mainSafety) lines.push(input.mainSafety);
  if (input.contractWait) lines.push(input.contractWait);
  if (input.contractForks) lines.push(input.contractForks);
  if (input.contractTimes?.length) {
    const [head, ...tests] = input.contractTimes;
    lines.push(head!);
    if (tests.length) lines.push(capped(tests, 8, ' tests'));
  }
  if (input.mainHealth) lines.push(input.mainHealth);
  // The header, then the entries, soonest to expire first, as a list the
  // report may shorten.
  if (input.quarantine?.length) {
    const [head, ...entries] = input.quarantine;
    lines.push(head!);
    if (entries.length) lines.push(capped(entries, 8, ' quarantined tests'));
  }
  if (input.actionsBudget) lines.push(input.actionsBudget);
  if (input.fleetSpend) lines.push(input.fleetSpend);
  lines.push(...(input.cpuPressure ?? []));
  if (input.acks?.length)
    lines.push(`Acknowledged alerts: ${input.acks.join('; ')}`);

  // Blocked or red.
  const trouble = [
    ...open
      .map((pull) => ({
        pull,
        why: pullTrouble(
          pull,
          draftsByPull.get(pull.id),
          now.getTime(),
          checkRequest,
        ),
      }))
      .filter((one) => one.why)
      .map(
        ({ pull, why }) =>
          `#${pull.id}${ownerOf(pull) ? ` ${ownerOf(pull)}` : ''}: ${why}`,
      ),
    ...(state.subjects['smoke:production']?.state === 'failed'
      ? ['production smoke red']
      : []),
  ];
  lines.push('', `Blocked or red: ${trouble.length || 'none'}`);
  lines.push(capped(trouble, 8));

  // This repository's pull requests, as the merge job last judged them.
  const factory = input.factoryMerge;
  const factoryLines = Object.entries(factory?.said ?? {})
    .filter(([, line]) => line)
    .map(([, line]) => clip(line, 130));
  lines.push(
    '',
    factory
      ? `${FACTORY.label} pull requests: ${factoryLines.length} open (merge job ${ago(now, factory.last)})`
      : `${FACTORY.label} pull requests: the merge job has not run`,
  );
  lines.push(
    capped(factoryLines, 5),
    ...turnLines(factory?.turns, now.getTime()),
  );

  const decisions = issueDecisions(state);
  const bundleHolds = of('issue').flatMap((issue) => {
    const parent = issue.state === 'open' && holdingBundle(state, issue);
    return parent ? [`#${issue.id} held by bundle #${parent.id}`] : [];
  });
  const bundleFlags = [
    ...of('issue').flatMap((issue) => {
      if (issue.state !== 'open') return [];
      const problems = bundleProblems(
        state,
        issue,
        decisions,
        claimAlive(issue, now, state) !== null,
      );
      const blocked = problems.length
        ? []
        : bundleBlockers(state, issue, now, decisions);
      return problems.length
        ? [`bundle #${issue.id}: ${clip(problems.join('; '), 180)}`]
        : blocked.length
          ? [
              `bundle #${issue.id}: no builder can claim it: ${clip(blocked.join('; '), 150)}`,
            ]
          : [];
    }),
    ...open.flatMap((pr) =>
      typeof pr.fields.bundle_pr_problem === 'string'
        ? [`PR #${pr.id}: ${clip(pr.fields.bundle_pr_problem, 180)}`]
        : [],
    ),
  ];
  if (bundleHolds.length || bundleFlags.length)
    lines.push(
      '',
      `Bundles: ${bundleHolds.length} held members, ${bundleFlags.length} need attention`,
      capped(bundleFlags, 5),
      capped(bundleHolds, 8),
    );
  const heldIssues = of('issue').flatMap((issue) => {
    if (issue.state !== 'open') return [];
    const reasons = deskHoldReasons(issue, decisions.get(issue.id));
    if (!reasons.length && issue.fields.desk_label_owned)
      reasons.push('removing the desk hold');
    return reasons.length
      ? [`#${issue.id}: ${clip(reasons.join('; ').replace(/\s+/g, ' '), 110)}`]
      : [];
  });
  if (heldIssues.length)
    lines.push('', `Desk holds: ${heldIssues.length}`, capped(heldIssues, 8));
  const overdue = overdueOwnerSummary(state, now);
  if (overdue.length)
    lines.push(
      '',
      `Overdue owner decisions: ${overdue.length}`,
      capped(overdue, 8),
    );

  // Incidents, the owner's asks, and the watch.
  const incidents = of('incident').filter(
    (one) => one.state === 'open' || one.state === 'mitigated',
  );
  const asks = state.asks_open
    .map((key) => state.subjects[key])
    .filter((one): one is SubjectState => one !== undefined);
  lines.push(
    '',
    `Incidents: ${incidents.length || 'none'}; open asks: ${asks.length || 'none'}; watch: ${input.watch.length ? `${input.watch.length} line(s)` : 'clear'}`,
  );
  lines.push(
    capped(
      [
        ...incidents.map(
          (one) =>
            `INCIDENT ${one.id} ${one.state} (${String(one.fields.severity ?? '?')}): ${clip(String(one.fields.summary ?? one.title ?? ''), 80)}`,
        ),
        ...asks.map(
          (one) =>
            `ask ${one.id} for ${String(one.fields.for ?? '?')} ${ago(now, one.since)}: ${clip(one.title ?? '', 70)}`,
        ),
        ...input.watch.map((line) => clip(line, 120)),
      ],
      10,
    ),
  );

  // Sessions, as the Paseo collector saw them. A role known only by its
  // closed sessions has no state of its own.
  const agents = new Map<string, string[]>();
  for (const agent of of('agent')) {
    if (!agent.state) continue;
    agents.set(agent.state, [...(agents.get(agent.state) ?? []), agent.id]);
  }
  lines.push(
    '',
    `Sessions: ${[...agents].map(([word, ids]) => `${word} ${ids.length} (${ids.join(', ')})`).join('; ') || 'none seen'}`,
  );
  const hosts = state.subjects['agent:lead']?.fields.host_slots;
  if (Array.isArray(hosts))
    for (const host of hosts) {
      if (
        typeof host?.name === 'string' &&
        Number.isInteger(host.free) &&
        Number.isInteger(host.maxTurns)
      )
        lines.push(
          `Host ${host.name}: ${host.free}/${host.maxTurns} slots free`,
        );
    }
  const sessionsByHost: string[] = [];
  for (const agent of of('agent')) {
    const details = agent.fields.session_details;
    if (!Array.isArray(details)) continue;
    for (const session of details) {
      if (typeof session?.id === 'string' && typeof session.status === 'string')
        sessionsByHost.push(
          `${agent.id} ${session.id} (${session.status}${session.unreachable ? ', held by unreachable host' : ''}) on ${typeof session.host === 'string' ? session.host : 'local'}`,
        );
    }
  }
  if (sessionsByHost.length)
    lines.push(capped(sessionsByHost, sessionsByHost.length, ' sessions'));
  // Closed sessions Paseo still lists past the grace recycle gives them
  //: one that holds a claim stays by design, any other is one
  // recycle has not archived.
  const lingering = of('agent').flatMap((agent) => {
    const list = agent.fields.closed_sessions;
    if (!Array.isArray(list)) return [];
    return list.flatMap((one: { id?: unknown; since?: unknown }) => {
      const since =
        typeof one?.since === 'string' ? Date.parse(one.since) : NaN;
      if (
        typeof one?.id !== 'string' ||
        !(now.getTime() - since >= CLOSED_GRACE_MS)
      )
        return [];
      const by = writer(agent.id, one.id);
      const held = of('issue').find(
        (issue) =>
          issue.state === 'open' &&
          issue.fields.claimed_by === by &&
          liveClaim(issue, now, state) === by,
      );
      return [
        {
          since,
          line: `${agent.id} ${one.id.slice(0, 8)} closed ${ago(now, new Date(since).toISOString())} (since ${new Date(since).toISOString().slice(0, 16)}Z)${held ? `, holding #${held.id}` : ', holding no claim'}`,
        },
      ];
    });
  });
  if (lingering.length) {
    lines.push(
      `Closed sessions still unarchived after ${CLOSED_GRACE_MS / 60_000} minutes: ${lingering.length}`,
    );
    lines.push(
      capped(
        lingering.sort((a, b) => a.since - b.since).map(({ line }) => line),
        10,
      ),
    );
  }

  // Finished Paseo workspaces the sweep has not archived yet, and why.
  if (input.workspaceSweep !== undefined) {
    const sweep = input.workspaceSweep;
    const top = sweep?.reasons
      .slice(0, 3)
      .map(([reason, count]) => `${clip(reason, 60)} ${count}`);
    const more = (sweep?.reasons.length ?? 0) - (top?.length ?? 0);
    lines.push(
      !sweep
        ? 'Finished workspaces waiting: no workspace sweep report yet'
        : `Finished workspaces waiting: ${sweep.count} at ${hhmm(sweep.at)}${
            top?.length
              ? ` (${top.join(', ')}${more > 0 ? `, ${more} other ${more === 1 ? 'reason' : 'reasons'}` : ''})`
              : ''
          }`,
    );
    // Kept until a person looks: no pull request holds HEAD.
    if (sweep?.review?.length)
      lines.push(
        `Finished workspaces to review: ${sweep.review
          .map(
            ([label, ids]) =>
              `${label} ${ids.length} (${ids.slice(0, 5).join(', ')}${ids.length > 5 ? `, ${ids.length - 5} more` : ''})`,
          )
          .join('; ')} (workspace-sweep.log says why)`,
      );
  }

  // Capacity: the accounts on one line, and which entry each role starts on.
  const forecasts: string[] = [];
  const section = (name: string) => {
    const start = input.capacity.indexOf(`${name}:`);
    if (start < 0) return [];
    const found: [string, string][] = [];
    for (const line of input.capacity.slice(start + 1)) {
      // An account's projection lines sit under it, indented further.
      if (line.startsWith('    ')) {
        const projected = /^ {4}weekly .*?, projected (\S+) at reset/.exec(
          line,
        );
        const previous = found.at(-1);
        if (name === 'accounts' && previous && line.startsWith('    weekly '))
          forecasts.push(`${previous[0]} ${projected?.[1] ?? 'unknown'}`);
        continue;
      }
      const match = /^ {2}([^:]+): (.*)$/.exec(line);
      if (!match) break;
      found.push([match[1]!, match[2]!]);
    }
    return found;
  };
  const capacity =
    section('accounts')
      .map(([name, text]) => `${name} ${text}`)
      .join(', ') || 'unknown';
  lines.push(
    `Capacity: ${capacity}${forecasts.length ? ' | Weekly forecast at reset: ' + forecasts.join(', ') : ''}`,
  );
  // Each role's line says where it would start and why (router.ts).
  const entries = new Map<string, string[]>();
  const roleLines = input.capacity.includes('roles:')
    ? input.capacity.slice(input.capacity.indexOf('roles:') + 1)
    : [];
  for (const line of roleLines) {
    const match =
      /^ {2}(\S+) would start on (\S+): /.exec(line) ??
      /^ {2}(\S+) would (wait): /.exec(line) ??
      /^ {2}(\S+): (no entry)$/.exec(line);
    if (!match) break;
    const entry =
      match[2] === 'wait' ? 'waiting for an account with room' : match[2]!;
    entries.set(entry, [...(entries.get(entry) ?? []), match[1]!]);
  }
  lines.push(
    capped(
      [...entries].map(([entry, roles]) => `${entry}: ${roles.join(', ')}`),
      4,
      ' model entries',
    ),
  );

  // Today's cost so far, from the cost snapshots.
  const cost = input.cost;
  lines.push(
    cost && cost.snapshots > 0
      ? `Cost today (UTC) so far: $${(cost.total + cost.estimated).toFixed(2)}${
          cost.estimated >= 0.005
            ? ` ($${cost.total.toFixed(2)} Paseo, $${cost.estimated.toFixed(2)} list-price estimate for Codex and Antigravity)`
            : ''
        } by ${hhmm(input.costAt)} (${cost.snapshots} snapshots); top: ${cost.rows
          .map((row) => ({
            role: row.role,
            dollars: row.dollars + row.estimated,
          }))
          .filter((row) => row.dollars >= 0.005)
          .sort((a, b) => b.dollars - a.dollars)
          .slice(0, 4)
          .map((row) => `${row.role} $${row.dollars.toFixed(2)}`)
          .join(', ')}; landed ${cost.landed}`
      : 'Cost today (UTC): no snapshot yet today',
  );
  return fitLines(lines);
}

/**
 * The factory repository's open builder pull requests with no session owner
 * marker, from the merge job's last list of its open pull requests, since they
 * have no collected state. Where the project is the factory
 * repository itself, the collector already holds them as the project's pull
 * requests, so they are not listed twice.
 */
export function unmarkedFactoryLines(
  unowned: Readonly<Record<string, string>> | undefined,
  repos: { factory: string; product: string } = {
    factory: FACTORY.repo,
    product: PRODUCT.repo,
  },
): string[] {
  if (repos.factory.toLowerCase() === repos.product.toLowerCase()) return [];
  return Object.entries(unowned ?? {})
    .filter(([id, branch]) => /^[1-9]\d*$/.test(id) && builderBranch(branch))
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(
      ([id, branch]) =>
        `${FACTORY.label} #${id}: ${clip(branch, 60)} (as of the merge job's last pass; adopt it: crewmill-task adopt factory-pr:${id} --for <session>)`,
    );
}

/** How foldInReason starts, before its counts. */
const FOLD_INS_PENDING = foldInReason([]).split(':')[0]!;

/**
 * Why the merge job did not land a product pull request's head, in its own
 * words from its last pass (factory-merge.ts): the first landing requirement
 * it found unmet, such as a gate, Factory CI, the contract runs, a conflict or
 * the hold label. Null when the merge job does not land the product's pull
 * requests (another project's installation), or its last line is about
 * another head or is no refusal (it queued or merged the head).
 */
export function mergeJobReason(
  factoryMerge: StatusInput['factoryMerge'],
  id: string,
  sha: string | null,
  productRepo: string = PRODUCT.repo,
): string | null {
  if (!factoryMerge || !sha || sha.length < 8) return null;
  const repo = factoryMerge.repo ?? FACTORY.repo;
  if (repo.toLowerCase() !== productRepo.toLowerCase()) return null;
  const line = Object.hasOwn(factoryMerge.said, id)
    ? factoryMerge.said[id]
    : undefined;
  const prefix = `#${id} at ${sha.slice(0, 8)}: `;
  if (!line?.startsWith(prefix)) return null;
  // Only a refusal: a line saying it queued or merged the head speaks of a
  // pull request the collector has not seen leave this list yet.
  const said = line.slice(prefix.length);
  if (
    !/^(?:not (?:merged|queued|updated|judged), |merge refused by GitHub)/.test(
      said,
    )
  )
    return null;
  const reason = said.replace(/^not (?:merged|queued|updated), /, '').trim();
  return reason ? clip(reason, 120) : null;
}

/** The string entries of a record read from a state file. */
function stringRecord(value: unknown): Record<string, string> {
  return value && typeof value === 'object'
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : {};
}

/** The merge job's state file, or null when it has not run. */
export function readFactoryMerge(root: string): StatusInput['factoryMerge'] {
  try {
    const book = receiptBook(
      root,
      repositoryState({ root }),
      'factory-merge',
      FACTORY.repo,
    );
    const read = JSON.parse(readFileSync(book.source, 'utf8')) as {
      last?: unknown;
      turns?: Turns;
      said?: unknown;
      repo?: unknown;
      unowned?: unknown;
    };
    const repo =
      typeof read.repo === 'string' ? book.resolve(read.repo) : undefined;
    if ((book.seed || typeof read.repo === 'string') && !repo) return null;
    return {
      ...(typeof read.last === 'string' ? { last: read.last } : {}),
      turns: readTurns(read.turns),
      said: stringRecord(read.said),
      ...(repo ? { repo } : {}),
      unowned: stringRecord(read.unowned),
    };
  } catch {
    return null;
  }
}
