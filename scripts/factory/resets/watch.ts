// crewmill watch (step4-design.md part B): what the Haiku watcher reads.
// One `ACTION <kind> <subject> <word> <minutes>` line per condition, built
// only from fixed words, subject IDs (their patterns allow nothing else),
// numbers and the state name, never a title, note, reason or collector error:
// these lines reach a model (G6 condition 6).
import {
  carriedFrom,
  g5Approved,
  g5Needed,
  g6Missing,
} from '../review-facts.ts';
import type { CompiledReviewPolicy } from '../review-policy.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRetiredRole } from '../schema.ts';
import { approvedConflict } from '../pr-recovery-state.ts';
import { limitFor, priorityPull } from '../priority-labels.ts';
import { CHECKS_NUDGE_MS, checksWait } from '../check-request.ts';
import { trainOrder } from '../landings.ts';
import { liveClaim, seatProblems, unreadDependsOn } from '../claims.ts';
import { START_CAUSE } from '../start-causes.ts';
import { neverStarts } from '../task-runner.ts';
import { BUILDERS } from '../builders.ts';
import type { FactoryState, SubjectState } from '../fold.ts';
import { RESUME_TAKES_MIN } from '../limit-resume.ts';
import { parseSubject } from '../schema.ts';
import {
  CHECK_REQUEST,
  REVIEW_POLICY,
  REVIEW_SESSION_LIMITS,
} from '../project.ts';
import type {
  CheckRequestSettings,
  ReviewSessionSettings,
} from '../project-types.ts';
import {
  observationDeadline,
  type CollectSchedule,
} from '../collect-schedule.ts';

const MINUTE = 60_000;
export const READY_WAIT_MIN = 30;
export const REVIEW_WAIT_MIN = 120;
/**
 * A ready head whose owed review nobody asked for is asked by the factory
 * after this long (`review-ready`): once its Self-check is complete, or when
 * only the head line is missing, which it fixes. Past REVIEW_WAIT_MIN the
 * review is asked whatever the Self-check says (`review-waiting`).
 */
export const REVIEW_GRACE_MIN = 10;

/** A pull request the scheduler blocked is the owner's to fix for this long; past it the line stops. */
export const PR_BLOCKED_MAX_MIN = 180;
export const RED_CLASS_MIN = 15;
export const ASK_MAX_MIN = 120;
export const HEARTBEAT_MAX_MIN = 10;
/** A GitHub collector that has been failing this long is said, whatever the state holds. */
export const COLLECTOR_FAILING_MIN = 30;
/**
 * A train PR green and unmerged this long needs its owner told (HT252 sat 23
 * minutes, 2026-12-02). Mergify takes several minutes to land a green train:
 * the 15 green trains the event logs saw from 2026-12-19 to 12-23 closed 2.6
 * to 9.4 minutes after their last check, most of them in 7 to 9. At 5 minutes
 * the line fired for trains about to land (issue 505).
 */
export const GREEN_UNMERGED_MIN = 15;
/** A train whose checks run this long without finishing is stalled; one with no check run at all, this long. */
export const CI_STALLED_MIN = 45;
export const NO_CI_STALLED_MIN = 10;
/** A class is news on a train that changed within this many minutes. */
export const NEW_CLASS_MIN = 120;
const OVER_CAP_ASK = /^staging-reset-[\w-]+-over$/;
const OPEN_TRAIN = new Set(['open', 'ci', 'red']);
const DONE_PR = new Set(['landed', 'closed']);

const minutes = (from: string | null, now: number) =>
  from ? Math.max(0, Math.floor((now - Date.parse(from)) / MINUTE)) : 0;

/** A subject key that is safe to print: a known kind and an ID of its pattern. */
const safe = (key: string) =>
  typeof parseSubject(key) !== 'string' || key === 'smoke:production';

/** The reason a landing job health report may print: a short `[a-z0-9-]` token. */
const LANDING_REASON = /^[a-z][a-z0-9-]{0,39}$(?![\s\S])/;

/**
 * The product's landing job reported it cannot read its history or has not
 * deployed for too long. Its reason is in the line, so a new reason is a new
 * notice; its age runs from the hook's `since` (kept as `failing_since`),
 * else from when the factory saw it fail.
 */
function landingHealthLine(
  key: string,
  subject: FactoryState['subjects'][string],
  waited: number,
  at: number,
) {
  const reason = subject.fields.landing_reason;
  const since = subject.fields.failing_since;
  const from = typeof since === 'string' ? Date.parse(since) : NaN;
  const age =
    Number.isFinite(from) && from <= at
      ? Math.floor((at - from) / MINUTE)
      : waited;
  return `ACTION landing-health-red ${key} ${
    typeof reason === 'string' && LANDING_REASON.test(reason)
      ? reason
      : 'unknown'
  } ${age}`;
}

/** What a red train's line may carry from the state file: fixed-charset job names, a run number. */
const JOB_TOKEN = /^[A-Za-z0-9._/()-]{1,50}$/;
function redTrainLine(
  key: string,
  fields: Record<string, unknown>,
  waited: number,
) {
  const run = Number.isInteger(fields.run)
    ? `run:${String(fields.run)}`
    : 'run:0';
  const jobs =
    typeof fields.failed_jobs === 'string'
      ? fields.failed_jobs
          .split(',')
          .filter((job) => JOB_TOKEN.test(job))
          .slice(0, 5)
      : [];
  return `ACTION train-red ${key} ${run} ${waited} jobs:${jobs.join(',') || 'unknown'}`;
}

/** Whether a newer train carries every pull request of this one. */
function replaced(
  key: string,
  train: SubjectState,
  subjects: [string, SubjectState][],
) {
  const members = (fields: Record<string, unknown>) =>
    Array.isArray(fields.members) ? (fields.members as unknown[]) : [];
  const number = (name: string) => trainOrder(name.slice('train:'.length));
  const own = members(train.fields);
  return (
    own.length > 0 &&
    subjects.some(
      ([other, newer]) =>
        newer.kind === 'train' &&
        number(other) > number(key) &&
        own.every((member) => members(newer.fields).includes(member)),
    )
  );
}

/**
 * The roles on the owner's autocompact trial, one per line in the factory home:
 * their sessions compact by themselves, so no recycle-due line is printed for
 * them. The notice stays in the state and in recycle.log. An unreadable file
 * names nobody.
 */
export function autocompactRoles(root: string): ReadonlySet<string> {
  try {
    return new Set(
      readFileSync(join(root, 'autocompact-roles'), 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

const numbers = (value: unknown): number[] =>
  Array.isArray(value) ? value.map(Number) : [];

/**
 * The queue drafts ahead of this one in its stack: those that check a pull
 * request it holds but does not check itself. Mergify merges a stack in order.
 */
function aheadOf(
  train: FactoryState['subjects'][string],
  subjects: [string, FactoryState['subjects'][string]][],
) {
  const checking = numbers(train.fields.checking);
  // A train that names nothing it checks is no queue draft.
  if (!checking.length) return [];
  const stackedOn = new Set(
    numbers(train.fields.members).filter((n) => !checking.includes(n)),
  );
  return subjects.filter(
    ([, other]) =>
      other.kind === 'train' &&
      numbers(other.fields.checking).some((n) => stackedOn.has(n)),
  );
}

const REVIEW_INACTIVE = new Set([
  'in-train',
  'queued',
  'blocked',
  'landed',
  'closed',
]);

export function readyForReview(state: string | null, draft: unknown): boolean {
  // The collector retains the original state set in the ledger, even when
  // GitHub changes a draft to ready. Its current draft flag is authoritative.
  return (
    state === 'ready' || (draft === false && !REVIEW_INACTIVE.has(state ?? ''))
  );
}

export function checkNotice(
  subject: SubjectState,
  at: number,
  checks: ReturnType<typeof checksWait>,
) {
  if (!checks) return;
  const pullLabels = Array.isArray(subject.fields.labels)
    ? subject.fields.labels
    : [];
  const held = pullLabels.includes('hold');
  if (
    checks === 'not-requested' &&
    readyForReview(subject.state, subject.fields.draft) &&
    subject.fields.ci === 'success' &&
    !held &&
    typeof subject.fields.headAt === 'string'
  ) {
    const age = minutes(subject.fields.headAt, at);
    if (
      age * MINUTE >=
      CHECKS_NUDGE_MS[priorityPull(pullLabels) ? 'priority' : 'normal']
    )
      return { kind: checks, age };
  }
  if (
    checks === 'missing' &&
    !held &&
    typeof subject.fields.checks_requested_at === 'string'
  )
    return {
      kind: checks,
      age: minutes(subject.fields.checks_requested_at, at),
    };
}

export function watchLines(
  state: FactoryState,
  now: Date,
  autocompacting: ReadonlySet<string> = new Set(),
  stopped: ReadonlySet<string> = new Set(),
  reviewRollout = false,
  frozenAt: string | null = null,
  collectTickCeilingMs: () => number | undefined = () => undefined,
  reviewLimits: Pick<
    ReviewSessionSettings,
    'g5' | 'g6'
  > = REVIEW_SESSION_LIMITS,
  collectSchedule?: CollectSchedule,
  reviewPolicy: CompiledReviewPolicy = REVIEW_POLICY,
  checkRequest: CheckRequestSettings | null = CHECK_REQUEST,
): string[] {
  const at = now.getTime();
  const lines: string[] = [];
  const subjects = Object.entries(state.subjects).filter(([key]) => safe(key));
  const slotFree = subjects.some(
    ([, subject]) => subject.kind === 'slot' && subject.state === 'free',
  );

  for (const [key, subject] of subjects) {
    const waited = minutes(subject.since, at);
    // A priority pull request waits at most PRIORITY_CEILING_MIN in any
    // state before the factory acts (issue 505, item 8).
    const pullLabels: unknown[] =
      subject.kind === 'pr' && Array.isArray(subject.fields.labels)
        ? subject.fields.labels
        : [];
    if (
      subject.kind === 'pr' &&
      (subject.state === 'ready' || subject.state === 'queued') &&
      slotFree &&
      waited >= limitFor(pullLabels, READY_WAIT_MIN)
    )
      lines.push(`ACTION pr-waiting ${key} ${subject.state} ${waited}`);
    if (
      /^pr:[1-9]\d{0,9}$/.test(key) &&
      approvedConflict(subject, reviewPolicy)
    )
      lines.push(`ACTION pr-conflict ${key} ${subject.sha} 0`);
    // G5 approved this head and the pull request needs G6, by its labels or by
    // the paths it changes (the product's own rule): request G6 now. Waiting
    // out REVIEW_WAIT_MIN, or skipping a queued pull request, left two ready
    // pull requests waiting in Mergify's queue for hours.
    // Under a check request, a head nobody asked checks for, or whose
    // requested checks have not passed, has no review to ask: its owner's
    // next step is the request, and a stall goes to the owner or the desk.
    const checks =
      /^pr:[1-9]\d{0,9}$/.test(key) && !DONE_PR.has(subject.state ?? '')
        ? checksWait(subject, at, checkRequest)
        : null;
    const notice = checkNotice(subject, at, checks);
    if (notice)
      lines.push(
        `ACTION checks-${notice.kind} ${key} ${subject.sha} ${notice.age}`,
      );
    const g6Said =
      !checks &&
      /^pr:[1-9]\d{0,9}$/.test(key) &&
      !DONE_PR.has(subject.state ?? '') &&
      subject.state !== 'blocked' &&
      subject.fields.foreign_head !== true &&
      typeof subject.fields.train !== 'string' &&
      Boolean(subject.sha && /^[0-9a-f]{40}$/.test(subject.sha)) &&
      !(
        Array.isArray(subject.fields.labels) &&
        subject.fields.labels.includes('hold')
      ) &&
      g5Approved(subject) &&
      g6Missing(subject, reviewPolicy);
    if (g6Said)
      lines.push(
        `ACTION review-waiting ${key} g6:${subject.sha} ${
          typeof subject.fields.reviewReadyAt === 'string'
            ? minutes(subject.fields.reviewReadyAt, at)
            : waited
        }`,
      );
    if (
      !checks &&
      subject.kind === 'pr' &&
      readyForReview(subject.state, subject.fields.draft) &&
      subject.sha &&
      /^[0-9a-f]{40}$/.test(subject.sha) &&
      typeof subject.fields.reviewReadyAt === 'string'
    ) {
      const labels: unknown[] = Array.isArray(subject.fields.labels)
        ? subject.fields.labels
        : [];
      const age = minutes(subject.fields.reviewReadyAt, at);
      const waitedMs = at - Date.parse(subject.fields.reviewReadyAt);
      const kind =
        waitedMs > REVIEW_WAIT_MIN * MINUTE ? 'review-waiting' : 'review-ready';
      if (
        waitedMs > REVIEW_GRACE_MIN * MINUTE &&
        !labels.some((label) => label === 'hold' || label === 'queued')
      ) {
        if (
          g5Needed(subject, reviewPolicy) !== false &&
          !carriedFrom(subject, 'g5') &&
          (subject.fields.g5Head !== subject.sha ||
            !['APPROVE', 'CHANGES'].includes(String(subject.fields.g5Verdict)))
        )
          lines.push(`ACTION ${kind} ${key} g5:${subject.sha} ${age}`);
        if (g6Missing(subject, reviewPolicy) && !g6Said)
          lines.push(`ACTION ${kind} ${key} g6:${subject.sha} ${age}`);
      }
    }
    // The scheduler blocked a ready pull request: its owner is told (a
    // route), and the line stops after PR_BLOCKED_MAX_MIN minutes.
    if (
      subject.kind === 'pr' &&
      subject.state === 'blocked' &&
      subject.fields.blockedBy === 'slots' &&
      waited <= PR_BLOCKED_MAX_MIN
    )
      lines.push(`ACTION pr-blocked ${key} blocked ${waited}`);
    // Every required check passed and nobody merged: the landing run
    // has stalled. `since` is when the train went green.
    if (
      subject.kind === 'train' &&
      subject.state === 'green' &&
      waited >= GREEN_UNMERGED_MIN
    ) {
      const ahead = aheadOf(subject, subjects);
      const pending = ahead
        .filter(([, other]) => other.state === 'ci' || other.state === 'open')
        .map(([other]) => other.slice('train:'.length))
        .sort();
      // Its own turn began when the last draft ahead of it moved, and no
      // turn begins while a freeze holds the base.
      const due = Math.min(
        waited,
        ...(frozenAt ? [minutes(frozenAt, at)] : []),
        // One with no time never moved: minutes(null) is 0 and would
        // silence the line for good.
        ...ahead
          .filter(([, other]) => other.since)
          .map(([, other]) => minutes(other.since, at)),
      );
      if (pending.length)
        lines.push(`NOTE train-waiting ${key} waiting on ${pending.join(',')}`);
      else if (due >= GREEN_UNMERGED_MIN)
        lines.push(`ACTION train-green-unmerged ${key} green ${due}`);
    }
    // A classified red run needs no repeat notice. A train a newer one
    // replaced counts as closed.
    const redTrain =
      subject.kind === 'train' &&
      subject.state === 'red' &&
      !replaced(key, subject, subjects);
    if (redTrain) {
      const classed = Boolean(subject.fields.failure_class);
      if (!classed) lines.push(redTrainLine(key, subject.fields, waited));
    }
    if (subject.kind === 'train' && subject.state === 'ci') {
      // A slow queue run whose jobs keep starting or finishing is not stalled
      //: count quiet time from the latest job activity when it is
      // newer than `since` and not ahead of the clock.
      const activity =
        typeof subject.fields.ci_activity === 'string'
          ? Date.parse(subject.fields.ci_activity)
          : NaN;
      const quiet =
        Number.isFinite(activity) && activity <= at
          ? Math.min(waited, minutes(subject.fields.ci_activity as string, at))
          : waited;
      if (quiet >= CI_STALLED_MIN)
        lines.push(`ACTION train-stalled ${key} pending ${quiet}`);
    }
    if (
      subject.kind === 'train' &&
      subject.state === 'open' &&
      waited >= NO_CI_STALLED_MIN
    )
      lines.push(`ACTION train-stalled ${key} no-ci ${waited}`);
    if (key === 'smoke:production' && subject.state === 'failed')
      lines.push(`ACTION smoke-red ${key} failed ${waited}`);
    if (key === 'landing:health' && subject.state === 'failed')
      lines.push(landingHealthLine(key, subject, waited, at));
    // A gate on an older main is superseded: it is never re-dispatched, so a
    // stop on it is not the lead's to act on.
    const superseded =
      subject.sha && state.main?.sha && subject.sha !== state.main.sha;
    if (
      subject.kind === 'gate' &&
      subject.state === 'blocked-budget' &&
      !superseded
    ) {
      const resets = subjects
        .filter(([other]) => other.startsWith(`reset:${subject.id}-`))
        .map(([, reset]) => reset.state ?? 'none');
      lines.push(
        `ACTION gate-budget ${key} ${resets.length ? resets.join(',') : 'no-reset-yet'} ${waited}`,
      );
    }
    if (redTrain && !subject.fields.failure_class && waited >= RED_CLASS_MIN)
      lines.push(`ACTION train-red-unclassified ${key} red ${waited}`);
    if (subject.kind === 'ask' && subject.state === 'open') {
      const due = subject.fields.due;
      const age = minutes(subject.since, at);
      const late = typeof due === 'string' && Date.parse(due) < at;
      if (subject.fields.for === 'lead' && (late || age >= ASK_MAX_MIN))
        lines.push(
          `ACTION ask-open for:lead ${late ? 'past-due' : 'old'} ${age}`,
        );
    }
  }
  const agents = subjects.filter(
    ([key, subject]) =>
      subject.kind === 'agent' && !isRetiredRole(key.slice('agent:'.length)),
  );
  for (const [key, subject] of agents) {
    // A usage limit is the watch job's to resume (limit-resume.ts): it is said
    // only when that has not taken.
    const resuming =
      at <
      Date.parse(String(subject.fields.limit_reset)) +
        RESUME_TAKES_MIN * MINUTE;
    if (subject.fields.status === 'error' && !resuming)
      lines.push(
        `ACTION agent-error ${key} error ${minutes(subject.since, at)}`,
      );
    const role = key.slice('agent:'.length);
    const isStopped = stopped.has(role);
    const freshReviews = reviewRollout && (role === 'g5' || role === 'g6');
    // Fresh reviews have their own per-role cap. A stopped reviewer has no standing seat.
    const sessionLimits = freshReviews
      ? ([
          ['review_sessions', 'reviews', reviewLimits[role]],
          ['standing_sessions', 'standing', isStopped ? 0 : 1],
        ] as const)
      : ([
          ['sessions', 'sessions', 1],
          ['cwd_sessions', 'cwd', 1],
        ] as const);
    for (const [field, word, limit] of sessionLimits) {
      const count = subject.fields[field];
      if (
        typeof count === 'number' &&
        Number.isSafeInteger(count) &&
        count > limit &&
        count < 1000
      )
        lines.push(`ACTION duplicate-session ${key} ${word} ${count}`);
    }
    // An unloaded builder can wait on a claim or PR. A pending heartbeat
    // still needs a session. Standing roles keep their existing warning.
    if (role !== 'lead' && !isStopped && subject.fields.status === 'closed') {
      const reasons: string[] = [];
      const builder = (BUILDERS as readonly string[]).includes(role);
      if (
        subjects.some(
          ([, issue]) =>
            issue.kind === 'issue' &&
            issue.state === 'open' &&
            liveClaim(issue, now, state)?.startsWith(`${role}:`),
        )
      )
        reasons.push('claim');
      if (
        subjects.some(
          ([, pr]) =>
            pr.kind === 'pr' &&
            pr.role === role &&
            !DONE_PR.has(pr.state ?? ''),
        )
      )
        reasons.push('pr');
      const beats = subject.fields.heartbeats;
      if (typeof beats === 'number' && Number.isSafeInteger(beats) && beats > 0)
        reasons.push('heartbeat');
      if (reasons.length && (!builder || reasons.includes('heartbeat')))
        lines.push(
          `ACTION agent-closed ${key} ${reasons.join(',')} ${minutes(subject.since, at)}`,
        );
    }
    // A gate that has handed over and that the recycle job has not replaced
    // (recycle.ts sets gate_ready and clears it when it does): the lead is told
    // while the gate is not working, to see why or to replace it.
    const gate = subject.fields.gate_ready;
    if (
      !isStopped &&
      (key === 'agent:g5' || key === 'agent:g6') &&
      subject.state !== 'working' &&
      typeof gate === 'string' &&
      /^[0-9a-f]{8}$/.test(gate)
    )
      // The session is the state word: a replaced gate is a new line.
      lines.push(`ACTION gate-recycle-ready ${key} id:${gate} ready`);
    // An older session of the lead or a gate reviewer beside a
    // newer one (recycle.ts sets duplicate_seats; it never archives these): an
    // incident for the owner, told once for each older session.
    const seats = subject.fields.duplicate_seats;
    if (typeof seats === 'string')
      for (const id of seats.split(','))
        if (/^[0-9a-f]{8}$/.test(id))
          lines.push(`ACTION duplicate-seat ${key} id:${id} older`);
    // A role over the context notice (recycle.ts sets recycle_due and
    // context_k; it clears them when the context is small again). The RM
    // routes it for everyone but itself; its own line is left for the lead's
    // watcher, since the RM cannot be told by itself.
    const k = subject.fields.context_k;
    if (
      !isStopped &&
      subject.fields.recycle_due === 'tokens' &&
      !autocompacting.has(role) &&
      typeof k === 'number' &&
      Number.isSafeInteger(k) &&
      k >= 0 &&
      k < 10_000
    )
      lines.push(
        `ACTION ${key === 'agent:rm' ? 'rm-recycle-due' : 'recycle-due'} ${key} tokens ${k} ${
          typeof subject.fields.context_agent === 'string' &&
          /^[0-9a-f]{8}$/.test(subject.fields.context_agent)
            ? `id:${subject.fields.context_agent}`
            : 'id:unknown'
        }`,
      );
  }
  // Idle: Paseo reports agents, and none works, no PR or train is open.
  const working = agents.some(([, s]) => s.fields.status === 'running');
  const openWork = subjects.some(
    ([, s]) =>
      (s.kind === 'pr' && !DONE_PR.has(s.state ?? '')) ||
      (s.kind === 'train' && OPEN_TRAIN.has(s.state ?? '')),
  );
  if (agents.length && !working && !openWork)
    lines.push('ACTION factory-idle factory:all idle 0');
  // A budget stop the reset job refused to clear (4 a day, or the same counter within 2 hours).
  for (const [key, subject] of subjects)
    if (
      subject.kind === 'ask' &&
      subject.state === 'open' &&
      OVER_CAP_ASK.test(subject.id)
    )
      lines.push(
        `ACTION reset-over-cap ${key} open ${minutes(subject.since, at)}`,
      );
  // A failure class is news on the first train to carry it, and once more on the
  // second: it came back. Trains go by number, since `since` moves when a train
  // closes. watch-notify.ts sends each of these lines once. Only the class's
  // digits (an issue number) are printed, never the field.
  const classOf = (fields: Record<string, unknown>) =>
    /(\d{1,6})/.exec(String(fields.failure_class ?? ''))?.[1];
  const number = (key: string) => trainOrder(key.slice('train:'.length));
  const trains = subjects
    .filter(([, s]) => s.kind === 'train' && s.since && classOf(s.fields))
    .sort(([a], [b]) => number(a) - number(b));
  const carried = new Map<string, number>();
  for (const [key, subject] of trains) {
    const digits = classOf(subject.fields)!;
    const earlier = carried.get(digits) ?? 0;
    carried.set(digits, earlier + 1);
    const age = minutes(subject.since, at);
    if (earlier < 2 && age <= NEW_CLASS_MIN)
      lines.push(`ACTION failure-class-new ${key} class:${digits} ${age}`);
  }
  // An open issue no builder seat can start (a retired or unserved role
  // label, a capability no builder slot has): the lead hears once for each
  // issue and role, since nothing else ever reports it. Only the
  // issue number, the reason word and a validated label are printed.
  for (const { issue, kind, value } of seatProblems(state, now))
    if (/^[1-9]\d{0,9}$/.test(issue.id))
      lines.push(
        `ACTION issue-no-seat issue:${issue.id} ${kind} ${/^[a-z][a-z0-9-]{0,39}$/.test(value) ? value : 'unknown'}`,
      );
  // Any other open issue dispatch skips for a lasting cause (task-runner.ts
  // `neverStarts`, issue 131): the lead hears once for each issue and cause.
  // Only the issue number and the fixed cause code are printed.
  for (const { issue, problem } of neverStarts(state, now))
    if (/^[1-9]\d{0,9}$/.test(issue.id) && START_CAUSE.test(problem.cause))
      lines.push(
        `ACTION issue-never-starts issue:${issue.id} ${problem.cause} 0`,
      );
  // An open issue with a `Depends on:` line dispatch does not read, so it
  // starts without waiting (claims.ts `unreadDependsOn`, issue 362): the lead
  // hears once for each issue. Only the issue number is printed, never the line.
  for (const { issue } of unreadDependsOn(state))
    lines.push(`ACTION issue-depends-unread issue:${issue.id} unread 0`);
  // While the GitHub collector fails (the quota floor skips its runs), the
  // trains and pull requests in state are as old as its last good run: a draft
  // that merged since still reads pending. Their alarms wait for fresh data.
  const github = state.collectors.github;
  const failing = github !== undefined && !github.ok;
  // A snapshot from before `since`, or a bad one, reads as the last heartbeat.
  const began = Number.isNaN(Date.parse(github?.since ?? ''))
    ? github?.ts
    : github?.since;
  if (failing) {
    const stale = lines.filter((line) =>
      /^ACTION (train-|pr-|review-waiting |review-ready )/.test(line),
    );
    for (const line of stale) lines.splice(lines.indexOf(line), 1);
    const since = new Date(Date.parse(began!));
    lines.push(
      `NOTE state-stale collector:github since ${since.toISOString().slice(11, 16).replace(':', '')}Z`,
    );
  }
  const staleCollectors: { name: string; age: number; ageMs: number }[] = [];
  for (const [name, beat] of Object.entries(state.collectors)) {
    const age = minutes(beat.ts, at);
    if (
      /^[a-z][a-z0-9-]{0,31}$/.test(name) &&
      age > HEARTBEAT_MAX_MIN &&
      at >
        observationDeadline(
          beat.ts,
          HEARTBEAT_MAX_MIN * MINUTE,
          beat.ok ? collectSchedule : undefined,
        )
    )
      staleCollectors.push({ name, age, ageMs: at - Date.parse(beat.ts) });
  }
  // A live collect tick below its ceiling holds a stale heartbeat's alert.
  // The held NOTE keeps the alert's send mark (watch-notify.ts), so a tick
  // that drifts between live and absent cannot send it again (issue 6).
  if (staleCollectors.length) {
    const ceiling = collectTickCeilingMs();
    for (const { name, age, ageMs } of staleCollectors)
      lines.push(
        ceiling === undefined || ageMs >= ceiling
          ? `ACTION collector-stale collector:${name} stale ${age}`
          : `NOTE collector-stale collector:${name} held ${age}`,
      );
  }
  if (failing && minutes(began!, at) >= COLLECTOR_FAILING_MIN)
    lines.push(
      `ACTION collector-failing collector:github failing ${minutes(began!, at)}`,
    );
  return lines;
}
