// pr-mover (issue 3): the watch tick's pass that owns each open pull request's
// progress from draft to merged, so the lead is reached only for judgment.
// It derives a state for every open pull request of the project from facts
// the factory already holds (the collected state, the review queue, the check
// notice's record), keeps per pull request `{state, since, owner, actions}`
// in pr-mover.json, and acts when a state is due.
//
// Build step 1 acts on two states of a draft, since nothing else moves one:
//   review-owed     gates are owed on a settled head (checks green, head
//                   unmoved for SETTLE_MS, no hold) with a complete Self-check
//                   and none of them asked: the factory asks them itself,
//                   through the owner's own `crewmill review --head` path.
//   review-blocked  the Self-check is not complete: the factory writes the
//                   `Head:` line where rule 1 allows it and asks, else tells
//                   the owner once per head what is missing.
// A ready (non-draft) pull request's review is still the review-ready pass's
// (review-request.ts); this pass records its state and does not act on it.
//
// Build step 3 routes a fix that waits on its owner, on a draft or a ready
// pull request: a CHANGES verdict, a failed draft or dequeue on this head,
// or rule 1's stale head. A
// live owner gets a deadline once its time is up; when the deadline passes
// an idle builder seat, one the task runner could start now (start-room.ts),
// takes the fix from it (rule 3: the owner hears to stop before the hand-off
// is recorded), or the lead hears when none is idle. A free seat the runner
// cannot start yet (a cap, a hold on fresh starts) tells the lead once and
// keeps the takeover open for later passes. A
// gone owner's fix goes to a seat at once (`routeFix` below). A live owner
// the check-in found silent (`RouteDeps.silent`, check-in-diagnosis.ts)
// counts as past its deadline.
//
// Build step 4 acts on an approved pull request once its state outlives its
// limit (STATE_LIMIT_MIN), with the head unmoved:
//   approved-dirty    approved and conflicting with the base, a conflict
//                     dequeue included: its live builder owner gets "merge
//                     the base" with the conflicting paths, once per head.
//                     A gone owner's, or the lead's own, goes to a seat
//                     through the hand-off passes (pr-recovery.ts,
//                     seat-handoff.ts). After the merge, a clean one carries
//                     the approvals, and otherwise the review passes move the
//                     Self-check head line over the base merges (rule 1) and
//                     ask the scoped re-review.
//   approved-waiting  an approved draft with green checks whose owner
//                     session is gone or is the lead: the factory marks it
//                     ready, the owner's own landing step.
// The other states are recorded with their clock for the later build steps.
// An ask a stopped pass left with no result and no review row is lost, and
// is made again as a failed one is.
//
// stalled: a state the pass acted on, with no action of its own left, that
// outlives twice its limit (STATE_LIMIT_MIN) and one limit after its last
// action tells the lead once per head and state, naming the pull request,
// the state, its age and what was tried (`pr-stalled`, pr-mover-stalled.ts).
//
// Facts first, records second: every action is recorded before it is taken,
// and each also leaves a fact behind (a queued review row, a body with its
// head line, a watch notice receipt), so a missing or damaged file rebuilds
// from the facts without repeating one.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { askChecks, checksWait, inspectRequestedRun } from './check-request.ts';
import { builderBranch, slotCanTake } from './claims.ts';
import { pendingFoldIns } from './fold-in-hold.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import {
  cachedReviewGatesRateLimit,
  judgeInstallationRateLimitRun,
  judgeReviewGatesRateLimit,
  RATE_LIMIT_MAX_RETRIES,
  rateLimitRetryGate,
  readRateLimitRetry,
  recordRateLimitRetry,
  reviewGatesTargetMatches,
  type RateLimitJudgement,
} from './installation-rate-limit.ts';
import { LockBusyError, withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import { inspectDraftMerge } from './pr-conflict-paths.ts';
import { retryable, stalledLine } from './pr-mover-stalled.ts';
import type { RecoverPull } from './pr-recovery.ts';
import {
  handoffBranch,
  pullRecovery,
  sessionGone,
  type RecoveryNotice,
} from './pr-recovery-state.ts';
import {
  DEADLINE_LINE,
  FIX_CAUSES,
  LEAD_REASONS,
  STALLED_LINE,
  UNROUTED_LINE,
  type FixCause,
  type LeadReason,
} from './pr-mover-lines.ts';
import { priorityPull } from './priority-labels.ts';
import type { CheckRequestSettings } from './project-types.ts';
import {
  CHECK_REQUEST,
  isLandingBase,
  pairedRole,
  PRODUCT,
  PRODUCT_REPO,
  PROJECT,
  REVIEW_POLICY,
  SEATS,
  sharedRepository,
} from './project.ts';
import { sessionVerdicts, spentRereview } from './review-cap.ts';
import {
  startLimits,
  takeoverRefusal,
  type StartLimits,
} from './start-room.ts';
import {
  isHeadLineItem,
  selfCheckMissing,
  statedHead,
  withHeadLine,
} from './review-checklist.ts';
import {
  carriedFrom,
  currentHeadReviews,
  g5Approved,
  g5Needed,
  g6Approved,
  g6Needed,
} from './review-facts.ts';
import { gateDispatchArgs } from './review-gates-guard.ts';
import { requiredGates } from './review-gates-owed.ts';
import type { CompiledReviewPolicy } from './review-policy.ts';
import {
  missingId,
  pendingFinalReviews,
  automaticMerge,
  MERGE_CONFLICT,
  MERGE_UNCONFIRMED,
  REVIEW_QUEUE_BUSY,
  REVIEW_REQUEST_FAILED,
  type ReadyPulls,
  type ReviewActivity,
  type Reviewer,
  type ReviewRequest,
} from './review-request.ts';
import { json, type Runner } from './runner.ts';
import { HANDOFF_WAIT_MS } from './seat-handoff.ts';
import { writePrivate } from './seat-state.ts';
import { isHeldPull, pullHeldByDecision } from './task-idle.ts';
import { issuesNamedBy } from './task-runner.ts';

/** The states of the design's table, and `working` for a head that is its owner's with nothing due. */
export const MOVER_STATES = [
  'held',
  'queued',
  'changes',
  'draft-red',
  'in-review',
  'review-blocked',
  'review-owed',
  'approved-dirty',
  'approved-waiting',
  'working',
] as const;
export type MoverState = (typeof MOVER_STATES)[number];

/** A head is settled once it has not moved for this long (rule 2). */
export const SETTLE_MS = 10 * 60_000;
/** A head whose checks were not green is read again after this long. */
export const CHECKS_RECHECK_MS = 5 * 60_000;
/** A blocked head's body is read again after this long, for a Self-check fixed without a push. */
export const BODY_RECHECK_MS = 10 * 60_000;
/** A review request that failed for a passing reason is made again after this long ... */
export const ASK_RETRY_MS = 10 * 60_000;
/** ... at most this many times on one head. */
export const ASK_ATTEMPTS = 3;
/** A stale head's owner, told once, has this long before its fix is routed (rule 1). */
export const STALE_WAIT_MS = 10 * 60_000;
/** At most this many pull requests are read from GitHub in one pass. */
export const MOVER_READS = 10;
/**
 * How long a state waits on an unmoved head before the factory acts, in
 * minutes, for a normal and a priority pull request (the design's table).
 * The two the table gives no wait act at once, and are measured for the
 * stalled report from the wait before their action: `review-owed` from the
 * settle time (rule 2), `review-blocked` from the time its owner has for a
 * fix, as `changes`. A state with no limit (held, queued, working) never
 * stalls here.
 */
export const STATE_LIMIT_MIN = {
  'draft-red': { normal: 60, priority: 20 },
  'review-owed': { normal: SETTLE_MS / 60_000, priority: SETTLE_MS / 60_000 },
  'review-blocked': { normal: 30, priority: 15 },
  'in-review': { normal: 45, priority: 20 },
  changes: { normal: 30, priority: 15 },
  'approved-dirty': { normal: 15, priority: 10 },
  'approved-waiting': { normal: 15, priority: 5 },
} as const satisfies Partial<
  Record<MoverState, { normal: number; priority: number }>
>;
/** At most this many conflicting paths are named in a `merge-base` line. */
export const MERGE_BASE_PATHS = 10;
/**
 * The passes, and the hours the file keeps for the request measurement (rule
 * 4): eight whole days before the current hour, and the current hour.
 */
const PASSES_KEPT = 100;
export const HOURS_KEPT = 8 * 24 + 1;

const SHA = /^[0-9a-f]{40}$/;
const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ROLE = /^[a-z][a-z0-9-]{0,39}$/;
const DONE = new Set(['landed', 'closed']);

export type ActionKind =
  | 'ask'
  | 'head-line'
  | 'tell'
  | 'merge-base'
  | 'ready'
  | 'retry-checks'
  | 'retry-gate'
  | 'deadline'
  | 'handoff'
  | 'lead'
  | 'stalled';
export const ACTION_KINDS: readonly ActionKind[] = [
  'ask',
  'head-line',
  'tell',
  'merge-base',
  'ready',
  'retry-checks',
  'retry-gate',
  'deadline',
  'handoff',
  'lead',
  'stalled',
];
/** `lost`: an ask or ready mark a stopped pass left with no result and no effect. */
export type ActionResult = 'done' | 'refused' | 'error' | 'none-owed' | 'lost';
const ACTION_RESULTS: readonly ActionResult[] = [
  'done',
  'refused',
  'error',
  'none-owed',
  'lost',
];

export interface MoverAction {
  kind: ActionKind;
  at: string;
  /** Unset while the action is under way: recorded before it is taken. */
  result?: ActionResult;
  /** The gates it was for. */
  gates?: Reviewer[];
  /**
   * A `tell`'s, `merge-base`'s or `stalled`'s watch lines, given to the
   * routes again each pass while the state lasts on this head (the routes
   * send each once).
   */
  lines?: string[];
  /** The state a `stalled` report was for. */
  state?: MoverState;
  /** A routing action's cause (`deadline`, `handoff`, `lead`). */
  cause?: FixCause;
  /** The owner session a `deadline` was given to, or a `handoff` taken from. */
  owner?: string;
  /** When a `deadline` ends. */
  due?: string;
  /** Why a `lead` action went to the lead. */
  reason?: LeadReason;
  /**
   * A `tell` whose only gap is the head line, on a Self-check that names
   * another head (a sha, or null for none) the factory may not replace:
   * rule 1's stale head, which build step 3 routes.
   */
  stated?: string | null;
}

export interface MoverRecord {
  head: string;
  /** When a pass first saw this head: the clock a new head resets. */
  headSince: string;
  mergeUnknownAt?: number;
  /** When the owner of the next step last changed on this head. */
  ownerSince?: string;
  state: MoverState;
  /** When the pull request entered its state on this head. */
  since: string;
  /** Who owns the next step: a session, a builder role, `factory`, a gate, `queue` or `lead`. */
  owner: string;
  /** The gates the policy requires on this head, once a pass has read them. */
  gates?: Reviewer[];
  /** This pass's own read of the head's checks. */
  checks?: { result: 'green' | 'not-green'; at: string };
  /** When the body was last read for the Self-check. */
  bodyAt?: string;
  /** Last check for a failure requiring a builder, never proof for a transfer. */
  failureAt?: string;
  /** Last check for an installation HTTP 403 retry on requested checks. */
  rateLimitChecksAt?: string;
  /** Cached non-403/403 judgement for the last requested-checks failed run. */
  rateLimitChecksRun?: { id: number; rateLimit: boolean };
  /** Last check for an installation HTTP 403 retry on Review gates. */
  rateLimitGateAt?: string;
  /** Why the factory leaves this head alone (its base, say). */
  skip?: string;
  /** When a merge with the base's tip last found this head clean, which the facts had not caught up with ... */
  mergedAt?: string;
  /** ... and how many times on this head (at most ASK_ATTEMPTS). */
  mergedClean?: number;
  actions: MoverAction[];
}

export interface MoverPassLog {
  at: string;
  prs: number;
  requests: number;
  actions: number;
}

/** One UTC hour of passes: their GitHub requests, and their actions by kind. */
export interface MoverHour {
  passes: number;
  requests: number;
  actions?: Partial<Record<ActionKind, number>>;
}

export interface MoverFile {
  v: 1;
  prs: Record<string, MoverRecord>;
  passes: MoverPassLog[];
  /** The passes per UTC hour (`2026-12-24T18`), for a week and a day. */
  hours: Record<string, MoverHour>;
}

const moverFile = (paths: Pick<Paths, 'root'>) =>
  join(paths.root, 'pr-mover.json');

const isoTime = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

const gateList = (value: unknown): Reviewer[] | undefined =>
  Array.isArray(value) && value.every((gate) => gate === 'g5' || gate === 'g6')
    ? [...new Set(value as Reviewer[])]
    : undefined;

function readAction(raw: unknown): MoverAction | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const entry = raw as Record<string, unknown>;
  const { kind, at, result, gates, lines, state } = entry;
  if (!ACTION_KINDS.includes(kind as ActionKind) || !isoTime(at))
    return undefined;
  const action: MoverAction = { kind: kind as ActionKind, at };
  if (FIX_CAUSES.includes(entry.cause as FixCause))
    action.cause = entry.cause as FixCause;
  if (typeof entry.owner === 'string' && SESSION.test(entry.owner))
    action.owner = entry.owner;
  if (isoTime(entry.due)) action.due = entry.due;
  if (LEAD_REASONS.includes(entry.reason as LeadReason))
    action.reason = entry.reason as LeadReason;
  if (
    entry.stated === null ||
    (typeof entry.stated === 'string' && SHA.test(entry.stated))
  )
    action.stated = entry.stated;
  // A routing action names what it is for, and a deadline or hand-off whom.
  if (
    (kind === 'deadline' || kind === 'handoff' || kind === 'lead') &&
    (!action.cause ||
      (kind === 'deadline' && !action.owner) ||
      (kind === 'deadline' && !action.due) ||
      (kind === 'lead' && !action.reason))
  )
    return undefined;
  if (ACTION_RESULTS.includes(result as ActionResult))
    action.result = result as ActionResult;
  const listed = gateList(gates);
  if (listed) action.gates = listed;
  if (kind === 'stalled') {
    // A stalled report names the state it was for, or it is no report.
    if (!MOVER_STATES.includes(state as MoverState)) return undefined;
    action.state = state as MoverState;
  }
  if (
    Array.isArray(lines) &&
    lines.every(
      (line) =>
        typeof line === 'string' &&
        (kind === 'stalled'
          ? [STALLED_LINE]
          : kind === 'merge-base'
            ? [MERGE_BASE_LINE]
            : MOVER_LINES
        ).some((pattern) => pattern.test(line)),
    )
  )
    action.lines = lines as string[];
  return action;
}

function readRecord(number: string, raw: unknown): MoverRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const entry = raw as Record<string, unknown>;
  const { head, headSince, state, since, owner } = entry;
  if (
    typeof head !== 'string' ||
    !SHA.test(head) ||
    !isoTime(headSince) ||
    !MOVER_STATES.includes(state as MoverState) ||
    !isoTime(since) ||
    typeof owner !== 'string'
  )
    return undefined;
  const record: MoverRecord = {
    head,
    headSince,
    state: state as MoverState,
    since,
    owner,
    actions: Array.isArray(entry.actions)
      ? entry.actions.flatMap((one) => readAction(one) ?? [])
      : [],
  };
  if (
    typeof entry.mergeUnknownAt === 'number' &&
    Number.isFinite(entry.mergeUnknownAt)
  )
    record.mergeUnknownAt = entry.mergeUnknownAt;
  const gates = gateList(entry.gates);
  if (gates) record.gates = gates;
  const checks = entry.checks as Record<string, unknown> | undefined;
  if (
    checks &&
    (checks.result === 'green' || checks.result === 'not-green') &&
    isoTime(checks.at)
  )
    record.checks = { result: checks.result, at: checks.at };
  if (isoTime(entry.failureAt)) record.failureAt = entry.failureAt;
  if (isoTime(entry.rateLimitChecksAt))
    record.rateLimitChecksAt = entry.rateLimitChecksAt;
  const rlRun = entry.rateLimitChecksRun as Record<string, unknown> | undefined;
  if (
    rlRun &&
    typeof rlRun.id === 'number' &&
    Number.isSafeInteger(rlRun.id) &&
    rlRun.id > 0 &&
    typeof rlRun.rateLimit === 'boolean'
  )
    record.rateLimitChecksRun = {
      id: rlRun.id,
      rateLimit: rlRun.rateLimit,
    };
  if (isoTime(entry.rateLimitGateAt))
    record.rateLimitGateAt = entry.rateLimitGateAt;
  if (isoTime(entry.bodyAt)) record.bodyAt = entry.bodyAt;
  if (isoTime(entry.ownerSince)) record.ownerSince = entry.ownerSince;
  if (isoTime(entry.mergedAt)) record.mergedAt = entry.mergedAt;
  if (
    Number.isSafeInteger(entry.mergedClean) &&
    (entry.mergedClean as number) > 0
  )
    record.mergedClean = entry.mergedClean as number;
  if (typeof entry.skip === 'string' && /^[a-z-]{1,40}$/.test(entry.skip))
    record.skip = entry.skip;
  // A line names its own pull request and head (and a stalled report its
  // own state), or it is dropped.
  for (const action of record.actions)
    if (action.lines)
      action.lines = action.lines.filter((line) =>
        action.kind === 'merge-base'
          ? line.startsWith(`ACTION merge-base pr:${number} ${head}:`)
          : action.kind === 'stalled'
            ? line.startsWith(
                `ACTION pr-stalled pr:${number} ${action.state}:${head} `,
              )
            : line.split(' ')[2] === `pr:${number}` &&
              line.includes(`:${head} `),
      );
  return record;
}

const emptyFile = (): MoverFile => ({ v: 1, prs: {}, passes: [], hours: {} });

/**
 * The file as the last pass left it. A missing or damaged file, or a damaged
 * entry in it, starts again from the facts (rule 5): every action left a fact
 * that stops it being taken twice.
 */
export function readMoverFile(paths: Pick<Paths, 'root'>): {
  file: MoverFile;
  damaged: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(moverFile(paths), 'utf8'));
  } catch (error) {
    return {
      file: emptyFile(),
      damaged: (error as NodeJS.ErrnoException).code !== 'ENOENT',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return { file: emptyFile(), damaged: true };
  const raw = parsed as Record<string, unknown>;
  const file = emptyFile();
  let damaged = raw.v !== 1;
  const prs = raw.prs && typeof raw.prs === 'object' ? raw.prs : {};
  for (const [number, entry] of Object.entries(prs)) {
    const record = /^[1-9]\d{0,9}$/.test(number)
      ? readRecord(number, entry)
      : undefined;
    if (record) file.prs[number] = record;
    else damaged = true;
  }
  if (Array.isArray(raw.passes))
    file.passes = raw.passes
      .filter(
        (pass): pass is MoverPassLog =>
          !!pass &&
          typeof pass === 'object' &&
          isoTime((pass as MoverPassLog).at) &&
          [
            (pass as MoverPassLog).prs,
            (pass as MoverPassLog).requests,
            (pass as MoverPassLog).actions,
          ].every((n) => Number.isSafeInteger(n) && n >= 0),
      )
      .slice(-PASSES_KEPT);
  if (raw.hours && typeof raw.hours === 'object')
    for (const [hour, value] of Object.entries(raw.hours)) {
      const { passes, requests, actions } = (value ?? {}) as Record<
        string,
        unknown
      >;
      if (
        /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour) &&
        Number.isSafeInteger(passes) &&
        Number.isSafeInteger(requests)
      ) {
        const bucket: MoverHour = {
          passes: passes as number,
          requests: requests as number,
        };
        if (actions && typeof actions === 'object') {
          const kinds = Object.entries(actions).filter(
            ([kind, count]) =>
              ACTION_KINDS.includes(kind as ActionKind) &&
              Number.isSafeInteger(count) &&
              (count as number) > 0,
          );
          if (kinds.length) bucket.actions = Object.fromEntries(kinds);
        }
        file.hours[hour] = bucket;
      }
    }
  return { file, damaged };
}

const SELF_CHECK_LINE =
  /^ACTION review-self-check pr:[1-9]\d{0,9} (?:g5|g6):[0-9a-f]{40} [a-z0-9,-]+$/;
const MOVER_LINES = [SELF_CHECK_LINE, DEADLINE_LINE, UNROUTED_LINE];
/** `ACTION merge-base pr:<n> <head>:<path>,<path>,... <minutes>`; no paths when none could be listed. */
export const MERGE_BASE_LINE =
  /^ACTION merge-base pr:[1-9]\d{0,9} [0-9a-f]{40}:(?:[\w./-]{1,200}(?:,[\w./-]{1,200}){0,9})? \d{1,6}$/;

/** The latest action of this kind. */
const lastOf = (actions: readonly MoverAction[], kind: ActionKind) =>
  actions.filter((one) => one.kind === kind).at(-1);

const labelsOf = (subject: Pick<SubjectState, 'fields'>): unknown[] =>
  Array.isArray(subject.fields.labels) ? subject.fields.labels : [];

/** Whether a gate's latest verdict on this very head asks for changes. */
export function changesOnHead(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
): boolean {
  if (Array.isArray(subject.fields.headReviews)) {
    const reviews = currentHeadReviews(subject);
    return (['G5', 'G6'] as const).some(
      (gate) =>
        reviews
          .filter(({ reviewer }) => reviewer === gate)
          .sort((a, b) => a.id - b.id)
          .at(-1)?.word === 'CHANGES',
    );
  }
  return (
    subject.fields.g5Verdict === 'CHANGES' &&
    subject.fields.g5Head === subject.sha
  );
}

/** The latest CHANGES verdict on this very head, of a gate whose latest verdict it is. */
export function changesVerdict(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
): { gate: Reviewer; reviewer: 'G5' | 'G6'; id: number } | undefined {
  const reviews = currentHeadReviews(subject);
  const latest = (['G5', 'G6'] as const)
    .flatMap((gate) => {
      const last = reviews
        .filter(({ reviewer }) => reviewer === gate)
        .sort((a, b) => a.id - b.id)
        .at(-1);
      return last?.word === 'CHANGES' ? [last] : [];
    })
    .sort((a, b) => a.id - b.id)
    .at(-1);
  return latest
    ? {
        gate: latest.reviewer === 'G5' ? 'g5' : 'g6',
        reviewer: latest.reviewer,
        id: latest.id,
      }
    : undefined;
}

/** A session as Paseo lists it, with its labels. */
export interface ListedSession {
  id: string;
  status: string;
  labels?: Record<string, unknown> | null;
}

/**
 * The configured builder seats with no listed session of this project, first
 * or second, that can take every one of these issues, and that the task
 * runner could start now (`refusal`, start-room.ts): seats the runner may
 * start for a hand-off now (`idle`), and the rest of the free ones by why
 * the runner could not (`refused`, `<seat>, <seat>: <why>` a reason).
 */
export function idleSeats(
  state: FactoryState,
  sessions: readonly ListedSession[],
  issues: readonly SubjectState[],
  refusal: (seat: string) => string | null = () => null,
): { idle: string[]; refused: string[] } {
  const idle: string[] = [];
  const refused = new Map<string, string[]>();
  for (const seat of SEATS) {
    const roles = [seat.role, pairedRole(seat.role)];
    if (
      sessions.some(
        ({ labels }) =>
          labels?.team === PROJECT.team &&
          roles.includes(labels.role as string),
      ) ||
      !issues.every((issue) => slotCanTake(state, issue, seat.role))
    )
      continue;
    const why = refusal(seat.role);
    if (why) refused.set(why, [...(refused.get(why) ?? []), seat.role]);
    else idle.push(seat.role);
  }
  return {
    idle,
    refused: [...refused].map(([why, seats]) => `${seats.join(', ')}: ${why}`),
  };
}

/**
 * The gates that may still owe this head a verdict: needed by the gates a
 * pass read on it, else by the collected facts, where an unread need counts
 * (a read settles it), and not approved or carried.
 */
export function owedGates(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
  gates: readonly Reviewer[] | undefined,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): Reviewer[] {
  return (['g5', 'g6'] as const).filter((gate) => {
    const need = gates
      ? gates.includes(gate)
      : gate === 'g5'
        ? g5Needed(subject, policy)
        : g6Needed(subject, policy);
    if (need === false) return false;
    return gate === 'g5'
      ? !g5Approved(subject)
      : !g6Approved(subject) && !carriedFrom(subject, 'g6');
  });
}

/**
 * Whether the factory may promote this draft on its verdicts: at least one
 * gate is needed (by the gates a pass read on the head, else by the collected
 * facts, an unread need counting), and each one's latest verdict is an
 * approval of this very head. A carried approval, or a head no gate needs,
 * is not enough, as auto-queue holds for the same step: the owner did not
 * ask a review of this head, so the factory does not finish it.
 */
export function approvedOnHead(
  subject: Pick<SubjectState, 'sha' | 'fields'>,
  gates: readonly Reviewer[] | undefined,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): boolean {
  const needed =
    gates ??
    (['g5', 'g6'] as const).filter(
      (gate) =>
        (gate === 'g5'
          ? g5Needed(subject, policy)
          : g6Needed(subject, policy)) !== false,
    );
  if (!needed.length) return false;
  const reviews = currentHeadReviews(subject);
  return needed.every((gate) => {
    if (!Array.isArray(subject.fields.headReviews))
      // Facts from before the collector listed each verdict: G5's own
      // fields, when they name this head and no carry.
      return (
        gate === 'g5' &&
        subject.fields.g5Verdict === 'APPROVE' &&
        subject.fields.g5Head === subject.sha &&
        !carriedFrom(subject, 'g5')
      );
    return (
      reviews
        .filter(({ reviewer }) => reviewer === gate.toUpperCase())
        .sort((a, b) => a.id - b.id)
        .at(-1)?.word === 'APPROVE'
    );
  });
}

export type ChecksFact = 'green' | 'red' | 'not-green' | undefined;

/**
 * A pull request's state from the facts: the collected subject, the gates a
 * pass read on its head, the reviews in progress for its head, and its
 * checks (this pass's read, else the check notice's record).
 */
export function deriveState(
  subject: SubjectState,
  facts: {
    gates?: readonly Reviewer[];
    pending: ReadonlySet<Reviewer>;
    checks: ChecksFact;
    told: boolean;
  },
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): { state: MoverState; owed: Reviewer[] } {
  const labels = labelsOf(subject);
  const draft = subject.fields.draft === true;
  if (labels.includes('hold')) return { state: 'held', owed: [] };
  // Mergify's `dequeued` label, with no `queued` one since, is out of the
  // queue whatever train the facts still name: a conflict dequeue is
  // `approved-dirty` below.
  const dequeued = labels.includes('dequeued') && !labels.includes('queued');
  if (
    !dequeued &&
    (subject.state === 'queued' ||
      subject.state === 'in-train' ||
      typeof subject.fields.train === 'string' ||
      labels.includes('queued'))
  )
    return { state: 'queued', owed: [] };
  if (changesOnHead(subject)) return { state: 'changes', owed: [] };
  if (draft && facts.checks === 'red') return { state: 'draft-red', owed: [] };
  const owed = owedGates(subject, facts.gates, policy);
  if (owed.length) {
    if (owed.every((gate) => facts.pending.has(gate)))
      return { state: 'in-review', owed };
    return { state: facts.told ? 'review-blocked' : 'review-owed', owed };
  }
  const blockers = subject.fields.queueBlockers;
  if (
    Array.isArray(blockers) &&
    blockers.length === 1 &&
    blockers[0] === 'conflict'
  )
    return { state: 'approved-dirty', owed };
  if (!draft || facts.checks === 'green')
    return { state: 'approved-waiting', owed };
  return { state: 'working', owed };
}

/** Who owns a state's next step. */
function ownerOf(
  state: MoverState,
  subject: SubjectState,
  pending: ReadonlySet<Reviewer>,
): string {
  if (state === 'review-owed' || state === 'review-blocked') return 'factory';
  if (state === 'in-review') return [...pending].sort().join(',') || 'factory';
  if (state === 'queued') return 'queue';
  if (state === 'held') return 'lead';
  const { owner, owner_role: role } = subject.fields;
  if (typeof owner === 'string' && SESSION.test(owner)) return owner;
  if (typeof role === 'string' && ROLE.test(role)) return role;
  return 'none';
}

/** A state's limit on this pull request, by its labels (STATE_LIMIT_MIN). */
export function stateLimitMs(
  state: keyof typeof STATE_LIMIT_MIN,
  subject: Pick<SubjectState, 'fields'>,
): number {
  const limit = STATE_LIMIT_MIN[state];
  return (
    (priorityPull(labelsOf(subject)) ? limit.priority : limit.normal) * 60_000
  );
}

const hasLimit = (state: MoverState): state is keyof typeof STATE_LIMIT_MIN =>
  Object.hasOwn(STATE_LIMIT_MIN, state);

/** The pull request reads and writes of the pass: the review-ready pass's, and marking a draft ready. */
export interface MoverPulls extends ReadyPulls {
  /**
   * Mark the draft ready, after a fresh read finds it open, still a draft on
   * this head of the project's own repository and not held; whether GitHub
   * then reports it ready on this head.
   */
  markReady(number: number, head: string): boolean;
}

/** What a merge of the head with the base's tip gives: inspectDraftMerge's answer. */
export type ConflictRead = ReturnType<typeof inspectDraftMerge>;

/** What asking the owed reviews returned: `crewmill review`'s code and output. */
export interface AskResult {
  code: number;
  out: string[];
  err: string[];
}

export interface MoverDeps {
  paths: Paths;
  state: FactoryState;
  now: Date;
  /** The runner every GitHub read of the pass goes through, so they are counted. */
  run: Runner;
  /** The pull request reads and writes, through the counted runner. */
  pulls: (run: Runner) => MoverPulls;
  /** Ask every owed gate of this head, as `crewmill review <pr> --head <head>` does. */
  ask: (run: Runner, number: number, head: string) => AskResult;
  /** The review queue's rows, archived ones included, with their verdicts. */
  reviews: () => readonly (ReviewActivity &
    Partial<Pick<ReviewRequest, 'verdict'>>)[];
  /** What the check notice last told of this head, with no read. */
  delivered: (number: number, head: string) => 'green' | 'red' | undefined;
  out: (line: string) => void;
  policy?: CompiledReviewPolicy;
  checkRequest?: CheckRequestSettings | null;
  /** The gates the policy requires on a head; requiredGates when absent. */
  gatesFor?: (
    run: Runner,
    pull: { number: number; labels: string[]; base: string },
    head: string,
  ) => Reviewer[];
  /** Build step 3's routing of a fix to a seat; absent, no fix is routed. */
  route?: RouteDeps;
  /**
   * Paseo's listing of sessions, read at most once a pass and only when a
   * state needs its owner's (build steps 3 and 4); null when unreadable.
   * Absent, no owner is known gone and no fix is routed.
   */
  sessions?: () => readonly ListedSession[] | null;
  /** The roster's lead session. */
  lead?: string;
  /** Merge the head with the base's tip; the base's ref read and a scratch merge when absent. */
  conflicts?: (run: Runner, number: number, head: string) => ConflictRead;
}

/** The base's tip, read now, merged with the head in a scratch repository. */
function readConflicts(
  run: Runner,
  number: number,
  head: string,
): ConflictRead {
  const tip = json<{ object?: { sha?: unknown } }>(run, 'gh', [
    'api',
    `repos/${PRODUCT_REPO}/git/ref/heads/${PRODUCT.base.split('/').map(encodeURIComponent).join('/')}`,
  ]).object?.sha;
  return typeof tip === 'string' && SHA.test(tip)
    ? inspectDraftMerge(run, number, tip, head)
    : { state: 'unavailable', paths: [] };
}

/** What build step 3 routes a fix through (a CHANGES verdict, a stale head). */
export interface RouteDeps {
  /** A fresh, actionable failure on this exact head. Unknown evidence waits. */
  needsFix?: (
    run: Runner,
    number: number,
    head: string,
    branch: string,
    cause: 'draft-red' | 'dequeue',
    owner?: string,
  ) => boolean;
  /** Record the hand-off of a pull request to a seat (pr-recovery.ts recoverPull). */
  recover: RecoverPull;
  /**
   * Tell this live session of a builder role one line, at once: the owner a
   * fix is taken from hears it before the hand-off is recorded (rule 3).
   */
  tellOwner: (session: string, message: string) => boolean;
  /**
   * The sessions the check-in found silent (woken with no reply, or gone at
   * it; check-in-diagnosis.ts), each with when it found them so: a live owner
   * marked after its fix started is past its deadline already. Absent, none
   * is.
   */
  silent?: () => ReadonlyMap<string, string>;
  /** The caps a takeover's seat start counts against (start-room.ts); the project's and the environment's when absent. */
  startLimits?: StartLimits;
}

/** A deadline's end, to the minute, rounded up. */
const dueAt = (ms: number) =>
  new Date(Math.ceil(ms / 60_000) * 60_000).toISOString().slice(0, 16) + 'Z';

/**
 * One pass over every open pull request of the project. Returns the watch
 * lines it leaves for the routes to send (a blocked head's `review-self-check`
 * lines). Under its own lock: a pass that finds another running skips.
 */
export function prMoverPass(deps: MoverDeps): string[] {
  ensureRoot(deps.paths);
  try {
    return withLock(join(deps.paths.root, 'pr-mover.lock'), () => pass(deps), {
      timeoutMs: 1_000,
    });
  } catch (error) {
    if (error instanceof LockBusyError) {
      deps.out('pr-mover: another pass holds the lock; skipped');
      return [];
    }
    throw error;
  }
}

function pass(deps: MoverDeps): string[] {
  const policy = deps.policy ?? REVIEW_POLICY;
  const checkRequest =
    deps.checkRequest === undefined ? CHECK_REQUEST : deps.checkRequest;
  const now = deps.now.getTime();
  const at = deps.now.toISOString();
  let requests = 0;
  const run: Runner = (command, args, options) => {
    if (command === 'gh') requests += 1;
    return deps.run(command, args, options);
  };
  const pulls = deps.pulls(run);
  const gatesFor =
    deps.gatesFor ??
    ((reader, pull, head) =>
      requiredGates(
        reader,
        PRODUCT_REPO,
        {
          number: pull.number,
          labels: pull.labels.map((name) => ({ name })),
          base: { ref: pull.base },
        },
        head,
        policy,
      ));
  const { file, damaged } = readMoverFile(deps.paths);
  if (damaged)
    deps.out(
      'pr-mover: pr-mover.json was damaged; its pull requests start again from the collected facts',
    );
  const save = () =>
    writePrivate(moverFile(deps.paths), JSON.stringify(file) + '\n');
  const rows = deps.reviews();
  const lines: string[] = [];
  const shared = sharedRepository();
  let reads = 0;
  let actions = 0;
  const kinds: Partial<Record<ActionKind, number>> = {};
  let silent: ReadonlyMap<string, string> | undefined;
  const silentOwners = (route: RouteDeps) =>
    (silent ??= route.silent?.() ?? new Map<string, string>());
  const open = new Set<string>();
  // Paseo's listing, read once a pass and only when a state needs its owner's.
  let listing: readonly ListedSession[] | null | undefined;
  const sessions = () => {
    if (listing === undefined)
      try {
        listing = deps.sessions?.() ?? null;
      } catch {
        listing = null;
      }
    return listing;
  };
  type GateWorkflowRun = {
    id?: unknown;
    status?: unknown;
    conclusion?: unknown;
    created_at?: unknown;
    updated_at?: unknown;
  };
  // Recent failed Review gates workflow runs, filtered by status=failure so
  // skipped runs (one per comment) do not push failed runs off the page.
  const MAX_UNCACHED_GATE_JUDGES = 10;
  let uncachedGateJudges = 0;
  let gateWorkflowRuns: GateWorkflowRun[] | null | undefined;
  const recentGateWorkflowRuns = (): GateWorkflowRun[] | null => {
    if (gateWorkflowRuns !== undefined) return gateWorkflowRuns;
    const answer = run(
      'gh',
      [
        'api',
        `repos/${PRODUCT_REPO}/actions/workflows/${encodeURIComponent(PRODUCT.workflows.reviewGates)}/runs?status=failure&per_page=50`,
      ],
      { timeoutMs: 20_000 },
    );
    if (answer.code !== 0) return (gateWorkflowRuns = null);
    try {
      const parsed = JSON.parse(answer.stdout) as {
        workflow_runs?: unknown;
      };
      gateWorkflowRuns = Array.isArray(parsed.workflow_runs)
        ? (parsed.workflow_runs as GateWorkflowRun[])
        : null;
    } catch {
      gateWorkflowRuns = null;
    }
    return gateWorkflowRuns;
  };

  const subjects = Object.entries(deps.state.subjects)
    .flatMap(([key, subject]) => {
      const number = /^pr:([1-9]\d{0,9})$/.exec(key)?.[1];
      return number && subject ? [[number, subject] as const] : [];
    })
    .sort(([a], [b]) => Number(a) - Number(b));

  for (const [number, subject] of subjects) {
    if (
      subject.kind !== 'pr' ||
      DONE.has(subject.state ?? '') ||
      typeof subject.sha !== 'string' ||
      !SHA.test(subject.sha) ||
      subject.fields.foreign_head !== false ||
      // The factory's repository holds every project's pull requests: only
      // one that names this project's builder is this project's (issue 342).
      (shared && typeof subject.fields.owner_role !== 'string')
    )
      continue;
    const head: string = subject.sha;
    const pr = Number(number);
    open.add(number);
    const before = file.prs[number];
    const record: MoverRecord =
      before?.head === head
        ? before
        : {
            head,
            headSince: at,
            state: 'working',
            since: at,
            owner: 'none',
            actions: [],
          };
    file.prs[number] = record;
    const merge = automaticMerge(
      deps.state.collectors.github?.ok === false
        ? undefined
        : subject.fields.mergeable,
      record,
      now,
    );
    let pending = pendingFinalReviews(rows, PRODUCT_REPO, pr, head);
    /**
     * The head's checks: a green read or told is the head's for good; a red
     * told stands over this pass's own not-green read (a newer run may still
     * be running), until a read finds the head green.
     */
    const checks = (): ChecksFact => {
      const read = record.checks?.result;
      const told = deps.delivered(pr, head);
      return read === 'green' || told === 'green' ? 'green' : (told ?? read);
    };
    const tellAction = () => lastOf(record.actions, 'tell');
    const lastAsk = () => lastOf(record.actions, 'ask');
    const derive = () => {
      const ask = lastAsk();
      const { state } = deriveState(
        subject,
        {
          gates: record.gates,
          pending,
          checks: checks(),
          told:
            tellAction() !== undefined &&
            (ask === undefined ||
              ask.result === 'error' ||
              ask.result === 'lost'),
        },
        policy,
      );
      if (state !== record.state) {
        record.state = state;
        record.since = at;
      }
      const owner = ownerOf(state, subject, pending);
      if (owner !== record.owner || record.ownerSince === undefined) {
        record.owner = owner;
        record.ownerSince = at;
      }
    };
    const remember = (action: MoverAction) => {
      record.actions.push(action);
      actions += 1;
      kinds[action.kind] = (kinds[action.kind] ?? 0) + 1;
      save();
      return action;
    };

    /** Whether a head's checks are green, reading them when due; undefined while a read waits. */
    const green = (): boolean | undefined => {
      if (checks() === 'green') return true;
      if (
        record.checks &&
        now - Date.parse(record.checks.at) < CHECKS_RECHECK_MS
      )
        return undefined;
      const branch = subject.fields.branch;
      if (
        typeof branch !== 'string' ||
        branch === '[redacted]' ||
        reads >= MOVER_READS
      )
        return undefined;
      reads += 1;
      record.checks = {
        result: pulls.green(pr, head, branch) ? 'green' : 'not-green',
        at,
      };
      return record.checks.result === 'green';
    };

    /** Ask the owed gates as the owner would, recorded before it is sent. */
    const askGates = (asking: Reviewer[]) => {
      const ask = remember({ kind: 'ask', at, gates: asking });
      let answer: AskResult;
      try {
        answer = deps.ask(run, pr, head);
      } catch {
        answer = { code: 1, out: [], err: [REVIEW_REQUEST_FAILED] };
      }
      // The request is a row now: this pass sees it in review.
      pending = pendingFinalReviews(deps.reviews(), PRODUCT_REPO, pr, head);
      ask.result =
        answer.code === 0
          ? answer.out.some((line) =>
              line.startsWith('No gate owes a verdict on '),
            )
            ? 'none-owed'
            : 'done'
          : answer.err.some(
                (line) =>
                  line === REVIEW_QUEUE_BUSY ||
                  line === REVIEW_REQUEST_FAILED ||
                  line.endsWith(MERGE_CONFLICT),
              )
            ? 'error'
            : 'refused';
      if (
        ask.result === 'done' &&
        (merge === 'unconfirmed' ||
          answer.out.some((line) => line.includes(MERGE_UNCONFIRMED)))
      )
        deps.out(
          `pr-mover: ${PRODUCT_REPO}#${number} at ${head}: ${MERGE_UNCONFIRMED}`,
        );
      deps.out(
        `pr-mover: asked the owed review of ${PRODUCT_REPO}#${number} at ${head}: ${ask.result}${
          answer.code === 0 ? '' : ` (${(answer.err[0] ?? '').slice(0, 200)})`
        }`,
      );
    };

    /** Build step 1 on a settled draft: ask its owed review, or say what blocks it. */
    const act = () => {
      if (merge === 'conflict') {
        deps.out(
          `pr-mover: ${PRODUCT_REPO}#${number} at ${head}: ${MERGE_CONFLICT}`,
        );
        return;
      }
      if (merge === 'wait') return;
      if (!green()) return;
      const asked = lastAsk();
      // An ask with no result was cut off by a stopped pass (this one holds
      // the lock). With a review row for its head for every gate it asked,
      // it reached the queue; otherwise it is lost, and made again as a
      // failed one is (a gate already queued keeps its standing row, so
      // only the missing ones are queued).
      if (asked && asked.result === undefined) {
        const gates = asked.gates ?? [];
        const queued =
          gates.length > 0 &&
          gates.every((gate) =>
            rows.some(
              (row) =>
                row.repo === PRODUCT_REPO &&
                row.number === pr &&
                row.head === head &&
                !row.proofPlan &&
                row.reviewer === gate,
            ),
          );
        asked.result = queued ? 'done' : 'lost';
        save();
        deps.out(
          queued
            ? `pr-mover: the owed review ask of ${PRODUCT_REPO}#${number} at ${head} was cut off after its review rows were queued; it is done`
            : `pr-mover: the owed review ask of ${PRODUCT_REPO}#${number} at ${head} was cut off before every review row was queued; it is lost and asked again`,
        );
      }
      if (
        asked &&
        (!retryable(asked, record.actions, ASK_ATTEMPTS) ||
          now - Date.parse(asked.at) < ASK_RETRY_MS)
      )
        return;
      const told = tellAction();
      // A blocked head's body is read again now and then: its owner may
      // complete the Self-check without a push.
      if (
        told &&
        !asked &&
        record.bodyAt &&
        now - Date.parse(record.bodyAt) < BODY_RECHECK_MS
      )
        return;
      if (reads >= MOVER_READS) return;
      reads += 1;
      const pull = pulls.read(pr);
      record.bodyAt = at;
      if (!pull || pull.head !== head) return;
      if (!isLandingBase(pull.base)) {
        record.skip = 'base';
        deps.out(
          `pr-mover: ${PRODUCT_REPO}#${number} is not based on a landing branch; left to its owner`,
        );
        return;
      }
      if (!record.gates) {
        try {
          record.gates = gatesFor(
            run,
            {
              number: pr,
              labels: labelsOf(subject).filter(
                (label): label is string => typeof label === 'string',
              ),
              base: pull.base,
            },
            head,
          );
        } catch (error) {
          deps.out(
            `pr-mover: could not read the gates ${PRODUCT_REPO}#${number} needs at ${head}: ${String(error).split('\n')[0]!.slice(0, 200)}`,
          );
          return;
        }
      }
      const asking = owedGates(subject, record.gates, policy).filter(
        (gate) => !pending.has(gate),
      );
      if (!asking.length) return;
      // The Self-check covers every gate the head needs, as the owner's own
      // request checks it, not only those still to ask.
      const needed = record.gates;
      const missing = selfCheckMissing(pull.body, needed, head);
      if (!missing.length) return askGates(asking);
      const stated = statedHead(pull.body);
      const onlyHeadLine = missing.every(isHeadLineItem);
      // Rule 1: the head line only, on a Self-check whose items are filled
      // in, naming no head, one whose own change is this head's (the
      // approval-carry rule), or one since which only merges of the base came
      // (a conflict resolution included, which the re-review then sees). One
      // try per head: a write that failed is the owner's to make.
      let carried: boolean | undefined;
      const carries = () =>
        (carried ??=
          onlyHeadLine &&
          typeof stated === 'string' &&
          (pulls.samePatch(stated, head) ||
            pulls.baseMergesOnly(stated, head)));
      if (
        onlyHeadLine &&
        !lastOf(record.actions, 'head-line') &&
        (stated === undefined || carries())
      ) {
        const repair = remember({ kind: 'head-line', at, gates: asking });
        const body = withHeadLine(pull.body, head);
        if (body !== null && pulls.write(pr, body)) {
          repair.result = 'done';
          deps.out(
            `pr-mover: wrote the Self-check head line of ${PRODUCT_REPO}#${number} for ${head}`,
          );
          return askGates(asking);
        }
        repair.result = 'error';
        save();
        deps.out(
          `pr-mover: could not write the Self-check head line of ${PRODUCT_REPO}#${number} for ${head}`,
        );
      }
      // Any other gap is the owner's, told once per head. The later build
      // steps hand it on when the owner does not answer.
      if (told) return;
      const gaps = needed.flatMap((gate) => {
        const lacks = selfCheckMissing(pull.body, [gate], head);
        return lacks.length ? [{ gate, lacks }] : [];
      });
      remember({
        kind: 'tell',
        at,
        gates: gaps.map(({ gate }) => gate),
        result: 'done',
        // Rule 1's stale head: a Self-check complete but for a head line
        // the factory may not replace. Build step 3 routes its fix.
        ...(onlyHeadLine && stated !== undefined && !carries()
          ? { stated }
          : {}),
        lines: gaps.map(
          ({ gate, lacks }) =>
            `ACTION review-self-check pr:${number} ${gate}:${head} ${lacks.map(missingId).join(',')}`,
        ),
      });
      deps.out(
        `pr-mover: told the owner of ${PRODUCT_REPO}#${number} what its Self-check lacks at ${head}`,
      );
    };

    /**
     * Build step 3: a fix that waits on its owner (a CHANGES verdict on the
     * head, or rule 1's stale head) goes to a seat with a deadline. A live
     * owner gets a deadline once its time is up; when the deadline passes,
     * an idle builder seat that can take its issue takes the fix from it
     * (rule 3), or the lead hears when none is idle (when a free one is,
     * but the task runner cannot start it yet, once, and later passes try
     * the takeover again). A gone owner's fix goes to a seat at
     * once, and the lead hears when no seat takes it in time; a seat that
     * took one gets its own deadline at once, then the lead.
     */
    const fixOwner = () =>
      typeof subject.fields.owner === 'string' &&
      SESSION.test(subject.fields.owner)
        ? subject.fields.owner
        : undefined;
    /**
     * Whether build step 3 routes this pull request's fixes: the lead's own
     * pull request, and one on a branch no builder slot names, are the seat
     * hand-off's (seat-handoff.ts). The branch goes into the owner's
     * message, so only a plain one is routed.
     */
    const fixRouted = () => {
      const branch = subject.fields.branch;
      const owner = fixOwner();
      return (
        deps.route !== undefined &&
        builderBranch(branch) &&
        handoffBranch(branch) &&
        subject.fields.owner_role !== 'lead' &&
        (owner === undefined || owner !== deps.lead)
      );
    };
    const dequeued =
      labelsOf(subject).includes('dequeued') &&
      !labelsOf(subject).includes('queued');
    const failureCause = () => {
      if (record.state === 'draft-red') return 'draft-red' as const;
      if (
        dequeued &&
        subject.fields.draft === false &&
        (record.state === 'approved-waiting' ||
          record.state === 'review-owed' ||
          record.state === 'approved-dirty' ||
          record.state === 'working')
      )
        return 'dequeue' as const;
    };
    // Only a continuous failure can keep a warning alive. Preserve hand-off
    // receipts across reruns and holds to avoid a second transfer on the head.
    const clearDeadline = (cause: FixCause) => {
      record.actions = record.actions.filter(
        (action) => action.kind !== 'deadline' || action.cause !== cause,
      );
    };
    const routeFix = (route: RouteDeps) => {
      const fix = fixOf();
      if (!fix || record.skip !== undefined) return;
      const { cause } = fix;
      const branch = subject.fields.branch;
      const owner = fixOwner();
      if (!fixRouted()) return;
      const mine = (kind: ActionKind) =>
        record.actions.filter(
          (one) => one.kind === kind && one.cause === cause,
        );
      const toldLead = mine('lead').at(-1);
      // The lead's answer is final for the head and cause, but for a free
      // seat the task runner could not start yet (`no-room`): a cap a
      // review fills for minutes, a hold on fresh starts. That keeps the
      // takeover open, so a later pass hands the fix over once a seat can
      // start, and the lead is not told again that none can.
      const waitingRoom = toldLead?.reason === 'no-room';
      if (toldLead) {
        lines.push(...(toldLead.lines ?? []));
        if (!waitingRoom) return;
      }
      const toLead = (reason: LeadReason) => {
        if (waitingRoom && (reason === 'no-room' || reason === 'no-seat'))
          return;
        const line = `ACTION pr-unrouted pr:${number} ${cause}:${head} ${reason}`;
        remember({
          kind: 'lead',
          at,
          cause,
          reason,
          result: 'done',
          lines: [line],
        });
        lines.push(line);
        deps.out(
          `pr-mover: the ${cause} fix of ${PRODUCT_REPO}#${number} at ${head} goes to the lead: ${reason}`,
        );
      };
      const issues = issuesNamedBy(subject).flatMap((id) => {
        const issue = deps.state.subjects[`issue:${id}`];
        return issue?.state === 'open' &&
          typeof issue.fields.task_role === 'string'
          ? [issue]
          : [];
      });
      if (
        pullHeldByDecision(
          PRODUCT_REPO,
          pr,
          new Set(issues.map(({ id }) => id)),
          deps.state,
        )
      )
        return;
      const limit = fixLimit();
      const start = Date.parse(fix.start);
      if (cause === 'g5' || cause === 'g6') {
        // A push would void the other gate's review in progress on this
        // head (seat-handoff.ts's rule), and a round past the limit is the
        // lead's decision, never a seat's (rule 3).
        if (pending.size) return;
        if (
          spentRereview(
            sessionVerdicts(rows, PRODUCT_REPO, pr, cause),
            policy.maxRoundsFor(cause),
          )
        ) {
          if (now - start >= limit) toLead('round-limit');
          return;
        }
      }
      const listed = sessions();
      if (!listed) return;
      const ownerLive =
        owner !== undefined &&
        listed.some(({ id, status }) => id === owner && !sessionGone(status));
      const failure = cause === 'draft-red' || cause === 'dequeue';
      // Recovery is committed under the event lock before the mover saves the
      // result. Settle the receipt while it is visible, before adoption can
      // clear pr_recovery. A red queue report may have won the same race.
      const receipt = pullRecovery(subject);
      if (
        failure &&
        receipt &&
        !mine('handoff').some((one) => one.result === 'done')
      ) {
        const attempt = mine('handoff').at(-1);
        if (
          attempt &&
          attempt.result === undefined &&
          (attempt.owner ?? null) === receipt.owner
        ) {
          attempt.result = 'done';
          save();
        } else {
          remember({
            kind: 'handoff',
            cause,
            at,
            ...(receipt.owner ? { owner: receipt.owner } : {}),
            result: 'done',
          });
        }
      }
      const handed = mine('handoff')
        .filter(({ result }) => result === 'done')
        .at(-1);
      if (handed && (!ownerLive || owner === handed.owner)) {
        // Handed to a seat that has not taken it yet.
        if (now - Date.parse(handed.at) >= limit) toLead('not-taken');
        return;
      }
      if (failure) {
        // Never transfer this head a second time, even after adoption.
        if (
          record.actions.some(
            (action) =>
              action.kind === 'handoff' &&
              (action.result === 'done' ||
                (action.result === undefined && action.owner !== owner)),
          ) ||
          receipt
        )
          return;
        const session = listed.find(({ id }) => id === owner);
        if (ownerLive && session?.status !== 'idle') {
          delete record.failureAt;
          clearDeadline(cause);
          return;
        }
        if (ownerLive && now - start < limit) return;
        if (pending.size) {
          delete record.failureAt;
          clearDeadline(cause);
          return;
        }
        // Keep the owner's warning visible between evidence reads, but
        // never let a cached answer authorize a transfer.
        if (
          record.failureAt &&
          now - Date.parse(record.failureAt) < CHECKS_RECHECK_MS
        ) {
          const warning = mine('deadline')
            .filter((one) => one.owner === owner)
            .at(-1);
          if (ownerLive && warning?.due && now < Date.parse(warning.due))
            lines.push(...(warning.lines ?? []));
          return;
        }
        if (!route.needsFix || reads >= MOVER_READS) return;
        reads += 1;
        record.failureAt = at;
        if (
          typeof branch !== 'string' ||
          !route.needsFix(run, pr, head, branch, cause, owner)
        ) {
          clearDeadline(cause);
          return;
        }
      }
      const what = fixWhat(cause);
      const url = `https://github.com/${PRODUCT_REPO}/pull/${number}`;
      /** Hand the fix to a seat: from `from`, a live owner past its deadline (`why`) or silent. */
      const hand = (
        from?: string,
        why = 'its deadline passed with no push',
      ) => {
        const tries = mine('handoff');
        const last = tries.at(-1);
        // A try that failed, or never finished (the pass stopped), is made
        // again later, a few times.
        if (last && now - Date.parse(last.at) < ASK_RETRY_MS) return;
        if (tries.length >= ASK_ATTEMPTS) return toLead('refused');
        // The verdict's own recovery of a gone owner (verdict.ts), the
        // recycle pass's repair of a missed one, or a takeover a stopped pass
        // recorded, is there already.
        const recorded = pullRecovery(subject);
        if (
          recorded?.notice.kind === fix.notice.kind &&
          (from ? recorded.takeover === true : true)
        ) {
          remember({
            kind: 'handoff',
            at,
            cause,
            ...(owner ? { owner } : {}),
            result: 'done',
          });
          return;
        }
        // One fresh read first, so nothing is handed off (and no owner told
        // to stop) on facts the recovery would refuse: a head pushed since
        // the collector's read, another base, or a stale Self-check fixed
        // since the last body read. Any of them leaves it to a later pass.
        if (reads >= MOVER_READS) return;
        reads += 1;
        const fresh = pulls.read(pr);
        // The fresh read leaves the body-read clock alone: step 1's own
        // recheck (act) must still come due to ask a Self-check fixed since.
        // Another base will not change on a later pass, so the lead hears.
        if (fresh && fresh.head === head && fresh.base !== PRODUCT.base)
          return toLead('refused');
        const lacks =
          fresh && cause === 'self-check'
            ? selfCheckMissing(fresh.body, record.gates ?? [], head)
            : [];
        if (
          !fresh ||
          fresh.head !== head ||
          (cause === 'self-check' &&
            (!record.gates || !lacks.length || !lacks.every(isHeadLineItem)))
        ) {
          deps.out(
            `pr-mover: ${PRODUCT_REPO}#${number} at ${head} changed since it was read; its ${cause} fix is not handed off this pass`,
          );
          return;
        }
        const action = remember({
          kind: 'handoff',
          at,
          cause,
          ...(owner ? { owner } : {}),
        });
        // Rule 3: the owner hears to stop pushing before the hand-off is
        // recorded, and the seat starts only once it is.
        if (
          from &&
          !route.tellOwner(
            from,
            `STOP: ${url} at ${head} goes to another builder seat to ${what}, since ${why}. Do not push to ${branch} from now on: the factory releases your claim on its issue for that seat. End your turn.`,
          )
        ) {
          action.result = 'error';
          save();
          deps.out(
            `pr-mover: could not tell the owner of ${PRODUCT_REPO}#${number} at ${head} to stop; its fix is not handed off yet`,
          );
          return;
        }
        let result: boolean | null;
        try {
          result = route.recover({
            repo: PRODUCT_REPO,
            number: pr,
            head,
            notice: fix.notice,
            ...(cause === 'dequeue' ? { moverDequeue: true as const } : {}),
            ...(from
              ? { handoff: true as const, takeover: { owner: from } }
              : {}),
          });
        } catch {
          result = false;
        }
        action.result =
          result === true ? 'done' : result === null ? 'refused' : 'error';
        save();
        deps.out(
          `pr-mover: handed the ${cause} fix of ${PRODUCT_REPO}#${number} at ${head} to a builder seat${from ? ' from its live owner' : ''}: ${action.result}`,
        );
        if (result === true) return;
        // The owner told to stop keeps its pull request after all.
        if (from)
          route.tellOwner(
            from,
            `CONTINUE: the factory could not hand ${url} at ${head} to another seat, so it stays yours: ${what} and push.`,
          );
        if (result === null) toLead('refused');
      };
      if (!ownerLive) {
        // A gone owner's fix is a seat's from the start: the verdict's
        // recovery has usually recorded it already, and this confirms it.
        if (now - start < fix.goneWait) return;
        if (!issues.length) return toLead('no-issue');
        return hand();
      }
      // A live owner: its time, a deadline, then a seat. A seat that took a
      // fix over on this head gets its deadline at once. An owner the
      // check-in found silent (woken and no reply) has had its chance: its
      // fix goes on as at a passed deadline. Only a mark made after the fix
      // started counts: the verdict's own wake is a prompt the check-in has
      // not judged yet. One in a turn now is at work, as the check-in itself
      // holds (it clears the mark on its next tick), so it gets the normal
      // wait.
      const silentAt = silentOwners(route).get(owner!);
      const silentNow =
        !failureCause() &&
        silentAt !== undefined &&
        Date.parse(silentAt) > start &&
        listed.find(({ id }) => id === owner)?.status !== 'running';
      if (!silentNow) {
        const passed = deadlineDue(owner!, handed !== undefined);
        if (!passed) return;
      }
      if (handed) return toLead('missed');
      if (!issues.length) return toLead('no-issue');
      // A seat counts as idle only when the task runner could start it now
      // (start-room.ts): one it could not would leave the fix with nobody,
      // which is worse than leaving it with its owner.
      const limits = route.startLimits ?? startLimits(process.env);
      const seats = idleSeats(deps.state, listed, issues, (slot) =>
        takeoverRefusal({
          paths: deps.paths,
          state: deps.state,
          now: deps.now,
          sessions: listed,
          slot,
          issues,
          limits,
        }),
      );
      if (!seats.idle.length) {
        if (!seats.refused.length) return toLead('no-seat');
        deps.out(
          `pr-mover: no idle builder seat can be started for the ${cause} fix of ${PRODUCT_REPO}#${number} at ${head}: ${seats.refused.join('; ')}`,
        );
        return toLead('no-room');
      }
      hand(
        owner,
        silentNow ? 'it stayed silent after its check-in' : undefined,
      );
    };

    /**
     * The live owner's deadline: given once its time is up, its line kept
     * while it runs. Whether it has passed.
     */
    const deadlineDue = (owner: string, handed: boolean): boolean => {
      const fix = fixOf()!;
      const { cause } = fix;
      const limit = fixLimit();
      const what = fixWhat(cause);
      const deadline = record.actions
        .filter(
          (one) =>
            one.kind === 'deadline' &&
            one.cause === cause &&
            one.owner === owner,
        )
        .at(-1);
      if (!deadline) {
        if (!handed && now - Date.parse(fix.start) < fix.wait(limit))
          return false;
        const due = dueAt(now + limit);
        const line = `ACTION pr-deadline pr:${number} ${cause}:${head} ${due}`;
        remember({
          kind: 'deadline',
          at,
          cause,
          owner,
          due,
          result: 'done',
          lines: [line],
        });
        lines.push(line);
        deps.out(
          `pr-mover: gave the owner of ${PRODUCT_REPO}#${number} at ${head} until ${due} to ${what}`,
        );
        return false;
      }
      lines.push(...(deadline.lines ?? []));
      return now >= Date.parse(deadline.due!);
    };

    const fixLimit = () =>
      failureCause()
        ? stateLimitMs('draft-red', subject)
        : priorityPull(labelsOf(subject))
          ? HANDOFF_WAIT_MS.changes.priority
          : HANDOFF_WAIT_MS.changes.normal;
    const fixWhat = (cause: FixCause) =>
      cause === 'draft-red'
        ? 'fix the failed draft checks'
        : cause === 'dequeue'
          ? 'resolve the queue failure'
          : cause === 'self-check'
            ? 'complete its Self-check'
            : `fix the ${cause.toUpperCase()} CHANGES`;

    /** The fix this pull request waits for, if any, and its clock. */
    const fixOf = ():
      | {
          cause: FixCause;
          start: string;
          wait: (limit: number) => number;
          goneWait: number;
          notice: RecoveryNotice;
        }
      | undefined => {
      const failure = failureCause();
      if (failure) {
        return {
          cause: failure,
          start:
            record.ownerSince &&
            Date.parse(record.ownerSince) > Date.parse(record.since)
              ? record.ownerSince
              : record.since,
          wait: (limit) => limit,
          goneWait: 0,
          notice: { kind: failure },
        };
      }
      if (record.state === 'changes') {
        const verdict = changesVerdict(subject);
        if (!verdict) return;
        const since = record.ownerSince ?? record.since;
        return {
          cause: verdict.gate,
          start:
            Date.parse(since) > Date.parse(record.since) ? since : record.since,
          wait: (limit) => limit,
          goneWait: 0,
          notice: {
            kind: 'changes',
            reviewer: verdict.reviewer,
            comment: verdict.id,
          },
        };
      }
      const told = tellAction();
      if (record.state === 'review-blocked' && told?.stated !== undefined)
        return {
          cause: 'self-check',
          start: told.at,
          wait: () => STALE_WAIT_MS,
          goneWait: STALE_WAIT_MS,
          notice: { kind: 'self-check', stated: told.stated },
        };
    };

    /**
     * Whether the owner session is gone (closed, stopped or no longer
     * listed) or is the lead's: undefined while the listing is unreadable,
     * false for an owner that is live or no session marker at all.
     */
    const ownerAway = (): boolean | undefined => {
      const owner = subject.fields.owner;
      if (typeof owner !== 'string' || !SESSION.test(owner)) return false;
      if (deps.lead !== undefined && owner === deps.lead) return true;
      if (!deps.sessions) return false;
      const listed = sessions();
      if (!listed) return undefined;
      const found = listed.find(({ id }) => id === owner);
      return !found || sessionGone(found.status);
    };
    const due = (state: keyof typeof STATE_LIMIT_MIN) =>
      record.state === state &&
      now - Date.parse(record.since) >= stateLimitMs(state, subject);

    /**
     * Build step 4 on an approved head that conflicts with the base: past
     * the limit, its live owner gets "merge the base" with the conflicting
     * paths, once per head. A gone owner's, or the lead's own, is the
     * hand-off passes' to give a seat (pr-recovery.ts, seat-handoff.ts).
     */
    const mergeBase = () => {
      if (
        !due('approved-dirty') ||
        lastOf(record.actions, 'merge-base') ||
        (record.mergedAt &&
          now - Date.parse(record.mergedAt) < CHECKS_RECHECK_MS) ||
        // GitHub and the scratch merge can disagree for good (rename
        // detection, say): the owner had pr-conflict, so the pass stops.
        (record.mergedClean ?? 0) >= ASK_ATTEMPTS ||
        ownerAway() !== false ||
        reads >= MOVER_READS
      )
        return;
      reads += 1;
      const pull = pulls.read(pr);
      if (!pull || pull.head !== head) return;
      // A release branch takes its own base, not the main one.
      if (pull.base !== PRODUCT.base) {
        record.skip = 'base';
        return;
      }
      let merge: ConflictRead;
      try {
        merge = (deps.conflicts ?? readConflicts)(run, pr, head);
      } catch {
        merge = { state: 'unavailable', paths: [] };
      }
      // The facts lag GitHub: a head that now merges cleanly is tried again
      // later, and leaves the state once the collector sees it.
      if (merge.state === 'clean') {
        record.mergedAt = at;
        record.mergedClean = (record.mergedClean ?? 0) + 1;
        return;
      }
      const files = [...new Set(merge.paths)]
        .filter((path) => /^[\w./-]{1,200}$/.test(path))
        .slice(0, MERGE_BASE_PATHS);
      const minutes = Math.floor((now - Date.parse(record.since)) / 60_000);
      remember({
        kind: 'merge-base',
        at,
        result: 'done',
        lines: [
          `ACTION merge-base pr:${number} ${head}:${files.join(',')} ${minutes}`,
        ],
      });
      deps.out(
        `pr-mover: told the owner of ${PRODUCT_REPO}#${number} to merge ${PRODUCT.base} at ${head}${files.length ? ` (${files.join(', ')})` : ''}`,
      );
    };

    /**
     * Build step 4 on an approved draft with green checks: past the limit,
     * with its owner gone or the lead, the factory takes the owner's landing
     * step and marks it ready. A failure that may pass is tried again after
     * ASK_RETRY_MS, at most ASK_ATTEMPTS times on a head.
     */
    /** Whether a recorded decision, lead hand-off or open ask on its issues holds it: the lead's already. */
    const heldByDecision = () =>
      pullHeldByDecision(
        PRODUCT_REPO,
        pr,
        new Set(issuesNamedBy(subject)),
        deps.state,
      ) !== null;

    const markReady = () => {
      // A mark with no result was cut off by a stopped pass: a draft still
      // is one, so the mark is lost and counts as a failed try; one that is
      // ready now was marked.
      const cut = lastOf(record.actions, 'ready');
      if (cut && cut.result === undefined) {
        cut.result = subject.fields.draft === true ? 'lost' : 'done';
        save();
        deps.out(
          `pr-mover: the ready mark of ${PRODUCT_REPO}#${number} at ${head} was cut off; it is ${cut.result}`,
        );
      }
      if (subject.fields.draft !== true || record.skip !== undefined) return;
      // An approved draft whose checks this pass has not seen green: read
      // them, only for one the factory would mark ready.
      if (
        record.state === 'working' &&
        !owedGates(subject, record.gates, policy).length &&
        approvedOnHead(subject, record.gates, policy) &&
        now - Date.parse(record.headSince) >= SETTLE_MS &&
        ownerAway() === true &&
        green()
      )
        derive();
      const tried = record.actions.filter((one) => one.kind === 'ready');
      const last = tried.at(-1);
      if (
        !due('approved-waiting') ||
        !approvedOnHead(subject, record.gates, policy) ||
        (last &&
          ((last.result !== 'error' && last.result !== 'lost') ||
            tried.length >= ASK_ATTEMPTS ||
            now - Date.parse(last.at) < ASK_RETRY_MS)) ||
        // An approval that lists fold-in items waits for the owner's push,
        // or a seat's (fold-in-hold.ts).
        pendingFoldIns(currentHeadReviews(subject), head).length ||
        ownerAway() !== true ||
        heldByDecision() ||
        reads >= MOVER_READS
      )
        return;
      reads += 1;
      const pull = pulls.read(pr);
      if (!pull || pull.head !== head) return;
      if (!isLandingBase(pull.base)) {
        record.skip = 'base';
        return;
      }
      const ready = remember({ kind: 'ready', at });
      let marked = false;
      try {
        marked = pulls.markReady(pr, head);
      } catch {
        // A failed write is tried again later.
      }
      ready.result = marked ? 'done' : 'error';
      save();
      deps.out(
        marked
          ? `pr-mover: marked ${PRODUCT_REPO}#${number} ready at ${head}: approved and green, its owner gone or the lead`
          : `pr-mover: could not mark ${PRODUCT_REPO}#${number} ready at ${head}`,
      );
    };

    /**
     * The stalled report: a state the pass has no action left on, past
     * twice its limit and one limit after the last action, tells the lead
     * once per head and state. A pull request a recorded decision or a lead
     * hand-off holds is the lead's already.
     */
    const stall = () => {
      const reported = record.actions.find(
        (one) => one.kind === 'stalled' && one.state === record.state,
      );
      if (reported) {
        lines.push(...(reported.lines ?? []));
        return;
      }
      if (!hasLimit(record.state)) return;
      const report = stalledLine(record, {
        number: pr,
        limit: stateLimitMs(record.state, subject),
        now,
        draft: subject.fields.draft === true,
        attempts: ASK_ATTEMPTS,
        routed: fixRouted(),
      });
      if (!report) return;
      if (heldByDecision()) return;
      const { line, minutes, tried } = report;
      remember({
        kind: 'stalled',
        at,
        state: record.state,
        result: 'done',
        lines: [line],
      });
      lines.push(line);
      deps.out(
        `pr-mover: ${PRODUCT_REPO}#${number} has been ${record.state} for ${minutes} min at ${head} with no action left (${tried}); the lead is told`,
      );
    };

    const newestIso = (a: string | undefined, b: string | undefined) => {
      if (!a) return b;
      if (!b) return a;
      return Date.parse(a) >= Date.parse(b) ? a : b;
    };

    /**
     * Automatic retry after bounded backoff (and retry cap) when a PR's
     * requested checks failed strictly on GitHub installation HTTP 403.
     */
    const retryRateLimitedChecks = () => {
      if (
        !checkRequest ||
        record.skip !== undefined ||
        record.state === 'held' ||
        record.state === 'queued' ||
        checksWait(subject, now, checkRequest) !== 'failed' ||
        reads >= MOVER_READS
      )
        return;
      const askedAt =
        typeof subject.fields.checks_requested_at === 'string'
          ? subject.fields.checks_requested_at
          : undefined;
      if (!askedAt) return;
      const moverRetries = record.actions.filter(
        (one) => one.kind === 'retry-checks',
      );
      const sharedRetry = readRateLimitRetry(
        deps.paths.root,
        `checks:${number}`,
        head,
      );
      const priorCount = Math.max(moverRetries.length, sharedRetry.count);
      const lastAt = newestIso(moverRetries.at(-1)?.at, sharedRetry.lastAt);
      const preGate = rateLimitRetryGate({
        count: priorCount,
        lastAt,
        askedAt,
        nowMs: now,
      });
      if (!preGate.allowed) return;
      if (
        record.rateLimitChecksAt &&
        now - Date.parse(record.rateLimitChecksAt) < CHECKS_RECHECK_MS
      )
        return;
      reads += 1;
      record.rateLimitChecksAt = at;
      const inspected = inspectRequestedRun(
        run,
        PRODUCT_REPO,
        head,
        askedAt,
        checkRequest,
      );
      if (
        inspected.kind !== 'live' ||
        inspected.live.requestedChecks !== 'failure'
      )
        return;
      const runId =
        'runId' in inspected.live &&
        typeof inspected.live.runId === 'number' &&
        Number.isSafeInteger(inspected.live.runId) &&
        inspected.live.runId > 0
          ? inspected.live.runId
          : undefined;
      if (runId === undefined) return;
      if (
        record.rateLimitChecksRun?.id === runId &&
        !record.rateLimitChecksRun.rateLimit
      )
        return;
      const judged = judgeInstallationRateLimitRun(run, PRODUCT_REPO, runId);
      if (judged !== null)
        record.rateLimitChecksRun = {
          id: runId,
          rateLimit: judged.verdict === 'rate-limit',
        };
      if (judged?.verdict !== 'rate-limit') return;
      const gate = rateLimitRetryGate({
        count: priorCount,
        lastAt,
        failedAt: judged.blockedAt,
        askedAt,
        nowMs: now,
      });
      if (!gate.allowed) {
        if (gate.reason === 'backoff')
          record.rateLimitChecksAt = new Date(
            Date.parse(gate.retryAt) - CHECKS_RECHECK_MS,
          ).toISOString();
        return;
      }
      if (reads >= MOVER_READS) return;
      reads += 1;
      const pull = pulls.read(pr);
      if (!pull || pull.head !== head) return;
      if (!isLandingBase(pull.base)) {
        record.skip = 'base';
        return;
      }
      if (
        heldByDecision() ||
        (pull.labels &&
          (isHeldPull(PRODUCT_REPO, pull.labels) ||
            pull.labels.some(({ name }) => name === 'queued')))
      )
        return;
      if (
        !recordRateLimitRetry(deps.paths, `checks:${number}`, {
          head,
          at,
          expectedCount: sharedRetry.count,
          runId,
        })
      )
        return;
      const action = remember({ kind: 'retry-checks', at });
      const labels =
        pull.labels ??
        labelsOf(subject)
          .filter((label): label is string => typeof label === 'string')
          .map((name) => ({ name }));
      const error = askChecks(run, checkRequest, {
        number: pr,
        head,
        branch: pull.branch,
        labels,
      });
      action.result = error === undefined ? 'done' : 'error';
      save();
      deps.out(
        error === undefined
          ? `pr-mover: retried requested checks for ${PRODUCT_REPO}#${number} at ${head} after installation HTTP 403 rate limit (run ${runId}, attempt ${priorCount + 1}/${RATE_LIMIT_MAX_RETRIES})`
          : `pr-mover: could not retry requested checks for ${PRODUCT_REPO}#${number} at ${head} after installation HTTP 403 rate limit: ${error}`,
      );
    };

    /**
     * Automatic retry after bounded backoff (and retry cap) when a PR is
     * missing its Review gates check because a Review gates workflow run failed
     * strictly on GitHub installation HTTP 403. A concluded Review gates check
     * run on the head (including a genuine review-gate failure) is never
     * retried here.
     */
    const retryRateLimitedGate = () => {
      const blockers = subject.fields.queueBlockers;
      if (
        record.skip !== undefined ||
        record.state === 'held' ||
        record.state === 'queued' ||
        !Array.isArray(blockers) ||
        !blockers.includes('gate') ||
        reads >= MOVER_READS
      )
        return;
      const moverRetries = record.actions.filter(
        (one) => one.kind === 'retry-gate',
      );
      const sharedRetry = readRateLimitRetry(
        deps.paths.root,
        `gate:${number}`,
        head,
      );
      const priorCount = Math.max(moverRetries.length, sharedRetry.count);
      const lastAt = newestIso(moverRetries.at(-1)?.at, sharedRetry.lastAt);
      const preGate = rateLimitRetryGate({
        count: priorCount,
        lastAt,
        nowMs: now,
      });
      if (!preGate.allowed) return;
      if (
        record.rateLimitGateAt &&
        now - Date.parse(record.rateLimitGateAt) < CHECKS_RECHECK_MS
      )
        return;
      reads += 1;
      record.rateLimitGateAt = at;
      const checkReply = run(
        'gh',
        [
          'api',
          `repos/${PRODUCT_REPO}/commits/${head}/check-runs?check_name=${encodeURIComponent(PRODUCT.reviewGates.name)}&app_id=${PRODUCT.reviewGates.appId}&filter=latest&per_page=100`,
        ],
        { timeoutMs: 20_000 },
      );
      if (checkReply.code !== 0) return;
      type GateCheckRun = {
        id?: unknown;
        name?: unknown;
        head_sha?: unknown;
        status?: unknown;
        conclusion?: unknown;
        started_at?: unknown;
        completed_at?: unknown;
        app?: { id?: unknown };
      };
      let matchingChecks: GateCheckRun[];
      try {
        const parsed = JSON.parse(checkReply.stdout) as {
          check_runs?: GateCheckRun[];
        };
        if (!Array.isArray(parsed.check_runs)) return;
        matchingChecks = parsed.check_runs.filter(
          (check) =>
            check.name === PRODUCT.reviewGates.name &&
            check.head_sha === head &&
            (check.app?.id === undefined ||
              check.app.id === PRODUCT.reviewGates.appId),
        );
      } catch {
        return;
      }
      // If a Review gates check run is still running or already succeeded on
      // this head, nothing is needed.
      if (
        matchingChecks.some(
          (check) =>
            check.status !== 'completed' || check.conclusion === 'success',
        )
      )
        return;
      // Record the latest completed failing check run's completion time so a
      // genuine review-gate failure newer than or equal to the 403 run is
      // never retried, while a 403 re-judge strictly newer than an older
      // failing check (e.g. before a verdict arrived) can still retry.
      let latestCheckCompletedMs = -Infinity;
      for (const check of matchingChecks) {
        const completed = Date.parse(
          String(check.completed_at ?? check.started_at ?? ''),
        );
        // Fail closed if an existing check has no readable completion time.
        if (!Number.isFinite(completed)) return;
        if (completed > latestCheckCompletedMs)
          latestCheckCompletedMs = completed;
      }
      const workflowRuns = recentGateWorkflowRuns();
      if (!workflowRuns) return;
      const headAtMs =
        typeof subject.fields.headAt === 'string'
          ? Date.parse(subject.fields.headAt)
          : NaN;
      const headTime = Number.isFinite(headAtMs)
        ? headAtMs
        : Date.parse(record.headSince);
      const failedConclusions = new Set([
        'failure',
        'timed_out',
        'startup_failure',
      ]);
      const candidates = workflowRuns
        .filter((item) => {
          if (
            typeof item.id !== 'number' ||
            !Number.isSafeInteger(item.id) ||
            item.id <= 0 ||
            !failedConclusions.has(String(item.conclusion ?? ''))
          )
            return false;
          const runAt = Date.parse(
            String(item.updated_at ?? item.created_at ?? ''),
          );
          return Number.isFinite(runAt) && runAt >= headTime;
        })
        .sort(
          (a, b) =>
            Date.parse(String(b.updated_at ?? b.created_at ?? '')) -
            Date.parse(String(a.updated_at ?? a.created_at ?? '')),
        );
      // Match the newest failed Review gates run that reliably belongs to THIS
      // pull request (from its job log/target). Cached judgements are free;
      // cap only uncached GitHub judgements per pass so bursts larger than 10
      // runs are still reached across passes. Stop for this pass if a newer
      // run is unreadable (fail-closed) or the uncached pass budget is reached.
      let matchedRun: GateWorkflowRun | undefined;
      let matchedJudged: RateLimitJudgement | undefined;
      for (const item of candidates) {
        const candidateId = item.id as number;
        let judged: RateLimitJudgement | null | undefined =
          cachedReviewGatesRateLimit(
            { paths: deps.paths, now: deps.now },
            candidateId,
            { requireTarget: true },
          );
        if (judged === undefined) {
          if (uncachedGateJudges >= MAX_UNCACHED_GATE_JUDGES) return;
          uncachedGateJudges += 1;
          judged = judgeReviewGatesRateLimit(
            {
              paths: deps.paths,
              run,
              repo: PRODUCT_REPO,
              workflow: PRODUCT.workflows.reviewGates,
              now: deps.now,
              out: deps.out,
            },
            candidateId,
            { observe: false, requireTarget: true },
          );
        }
        if (!judged) return;
        if (!reviewGatesTargetMatches(judged.target, pr, head)) continue;
        matchedRun = item;
        matchedJudged = judged;
        break;
      }
      if (!matchedRun || matchedJudged?.verdict !== 'rate-limit') return;
      const runId = matchedRun.id as number;
      const failedAt =
        matchedJudged.blockedAt ??
        (typeof matchedRun.updated_at === 'string'
          ? matchedRun.updated_at
          : typeof matchedRun.created_at === 'string'
            ? matchedRun.created_at
            : undefined);
      const failedAtMs = Date.parse(failedAt ?? '');
      if (
        latestCheckCompletedMs !== -Infinity &&
        (!Number.isFinite(failedAtMs) || latestCheckCompletedMs >= failedAtMs)
      )
        return;
      const gate = rateLimitRetryGate({
        count: priorCount,
        lastAt,
        failedAt,
        nowMs: now,
      });
      if (!gate.allowed) {
        if (gate.reason === 'backoff')
          record.rateLimitGateAt = new Date(
            Date.parse(gate.retryAt) - CHECKS_RECHECK_MS,
          ).toISOString();
        return;
      }
      if (reads >= MOVER_READS) return;
      reads += 1;
      const pull = pulls.read(pr);
      if (!pull || pull.head !== head) return;
      if (pull.base !== PRODUCT.base) return;
      if (
        heldByDecision() ||
        (pull.labels &&
          (isHeldPull(PRODUCT_REPO, pull.labels) ||
            pull.labels.some(({ name }) => name === 'queued')))
      )
        return;
      if (
        !recordRateLimitRetry(deps.paths, `gate:${number}`, {
          head,
          at,
          expectedCount: sharedRetry.count,
          runId,
        })
      )
        return;
      const action = remember({ kind: 'retry-gate', at });
      const reply = run(
        'gh',
        gateDispatchArgs(
          PRODUCT_REPO,
          PRODUCT.base,
          { workflow: PRODUCT.workflows.reviewGates },
          pr,
        ),
        { timeoutMs: 20_000 },
      );
      action.result = reply.code === 0 ? 'done' : 'error';
      save();
      deps.out(
        reply.code === 0
          ? `pr-mover: dispatched ${PRODUCT.workflows.reviewGates} for ${PRODUCT_REPO}#${number} at ${head} after installation HTTP 403 rate limit (run ${runId}, attempt ${priorCount + 1}/${RATE_LIMIT_MAX_RETRIES})`
          : `pr-mover: could not dispatch ${PRODUCT.workflows.reviewGates} for ${PRODUCT_REPO}#${number} at ${head} after installation HTTP 403 rate limit`,
      );
    };

    derive();
    retryRateLimitedChecks();
    retryRateLimitedGate();
    // A told red stands only until a later run of the head goes green, which
    // the check notice tells, and records, only to a live owner (issue 110):
    // a red draft whose owner is away, or whose red has stood past its limit,
    // has its checks read again, now and then.
    if (
      record.state === 'draft-red' &&
      (ownerAway() !== false || due('draft-red')) &&
      green()
    )
      derive();
    // Build step 1 acts only on a draft: a ready pull request's review is the
    // review-ready pass's (review-request.ts).
    if (
      subject.fields.draft === true &&
      record.skip === undefined &&
      (record.state === 'review-owed' || record.state === 'review-blocked') &&
      now - Date.parse(record.headSince) >= SETTLE_MS &&
      checksWait(subject, now, checkRequest) === null
    ) {
      act();
      derive();
    }
    if (record.state === 'review-blocked')
      lines.push(...(tellAction()?.lines ?? []));
    if (record.skip === undefined) {
      mergeBase();
      markReady();
    }
    if (record.state === 'approved-dirty')
      lines.push(...(lastOf(record.actions, 'merge-base')?.lines ?? []));
    if (deps.route) {
      const currentFailure = failureCause();
      if (!currentFailure || heldByDecision()) delete record.failureAt;
      for (const cause of ['draft-red', 'dequeue'] as const)
        if (currentFailure !== cause || heldByDecision()) clearDeadline(cause);
      routeFix(deps.route);
    }
    stall();
  }

  for (const number of Object.keys(file.prs))
    if (!open.has(number)) delete file.prs[number];
  file.passes = [
    ...file.passes,
    { at, prs: open.size, requests, actions },
  ].slice(-PASSES_KEPT);
  const hour = at.slice(0, 13);
  const bucket = (file.hours[hour] ??= { passes: 0, requests: 0 });
  bucket.passes += 1;
  bucket.requests += requests;
  for (const [kind, count] of Object.entries(kinds) as [ActionKind, number][])
    (bucket.actions ??= {})[kind] = (bucket.actions[kind] ?? 0) + count;
  file.hours = Object.fromEntries(
    Object.entries(file.hours)
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-HOURS_KEPT),
  );
  save();
  return lines;
}
