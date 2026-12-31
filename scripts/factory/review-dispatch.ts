// When queued reviews are dispatched: the review job's short passes, with the
// recycle pass as the fallback, and what `crewmill status` says about the queue.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FactoryState } from './fold.ts';
import type { Paths } from './log.ts';
import { priorityLabelled } from './priority-labels.ts';
import { PRODUCT, REVIEW_SESSION_LIMITS } from './project.ts';
import type { ReviewSessionSettings } from './project-types.ts';
import {
  occupiesSlot,
  readReviews,
  UUID,
  type ReviewRequest,
  type Reviewer,
} from './review-request.ts';
import { reviewQueuedLine, type ReviewQueuedReason } from './review-queued.ts';
import { scopeBrief } from './review-scope.ts';
import { writePrivate } from './seat-state.ts';

/** The review job's interval (recycle/install.sh). */
export const REVIEW_JOB_SECONDS = 20;
/** The review job counts as down when it has not passed for this long. */
const JOB_DOWN_MS = 2 * 60_000;
/** The recycle job's interval (recycle/install.sh). */
const RECYCLE_MS = 10 * 60_000;
/** A recycle pass ends up to about 12 minutes after the last one. */
const RECYCLE_DOWN_MS = 15 * 60_000;

export type DispatchSource = 'job' | 'recycle';

export interface InstallationCapWait {
  limit: number;
  running: number;
}

/** The last pass of each source, and why queued roles could not start. */
export interface Dispatch {
  job?: string;
  recycle?: string;
  noRoom?: Reviewer[];
  resets?: Partial<Record<Reviewer, string>>;
  /** An account has capacity but no reachable host can take its provider. */
  noHost?: Reviewer[];
  /** The roles whose queued reviews the pass left waiting because every slot was in use. */
  full?: Reviewer[];
  atInstallationCap?: Reviewer[];
  installationCap?: InstallationCapWait;
  /** When a pass last logged that the review archive could not be compacted. */
  compactTroubleLoggedAt?: string;
  /**
   * Since when the passes have found the runtime's supervisor not running
   * with reviews waiting on it (the standalone runtime's), so none started.
   */
  supervisorDown?: string;
  /** When a pass last logged that the supervisor is not running. */
  supervisorTroubleLoggedAt?: string;
}

const file = (paths: Pick<Paths, 'root'>) =>
  join(paths.root, 'review-dispatch.json');

/** What the passes last recorded; anything unreadable reads as no pass. */
export function readDispatch(paths: Pick<Paths, 'root'>): Dispatch {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(readFileSync(file(paths), 'utf8')) ?? {};
  } catch {
    return {};
  }
  const time = (value: unknown) =>
    typeof value === 'string' && Number.isFinite(Date.parse(value))
      ? value
      : undefined;
  const roles = (value: unknown) =>
    Array.isArray(value)
      ? (['g5', 'g6'] as const).filter((one) => value.includes(one))
      : [];
  const capRaw = body.installationCap as Record<string, unknown> | undefined;
  const installationCap =
    capRaw &&
    typeof capRaw === 'object' &&
    !Array.isArray(capRaw) &&
    Number.isSafeInteger(capRaw.limit) &&
    (capRaw.limit as number) >= 1 &&
    Number.isSafeInteger(capRaw.running) &&
    (capRaw.running as number) >= 0
      ? { limit: capRaw.limit as number, running: capRaw.running as number }
      : undefined;
  const rawResets =
    body.resets && typeof body.resets === 'object'
      ? (body.resets as Record<string, unknown>)
      : undefined;
  const resets = { g5: time(rawResets?.g5), g6: time(rawResets?.g6) };
  const atInstallationCap = roles(body.atInstallationCap);
  const full = roles(body.full);
  const noHost = roles(body.noHost);
  const compactTroubleLoggedAt = time(body.compactTroubleLoggedAt);
  const supervisorDown = time(body.supervisorDown);
  const supervisorTroubleLoggedAt = time(body.supervisorTroubleLoggedAt);
  return {
    job: time(body.job),
    recycle: time(body.recycle),
    noRoom: roles(body.noRoom),
    ...(resets.g5 || resets.g6 ? { resets } : {}),
    ...(noHost.length ? { noHost } : {}),
    ...(full.length ? { full } : {}),
    ...(atInstallationCap.length && installationCap
      ? { atInstallationCap, installationCap }
      : {}),
    ...(compactTroubleLoggedAt ? { compactTroubleLoggedAt } : {}),
    ...(supervisorDown ? { supervisorDown } : {}),
    ...(supervisorTroubleLoggedAt ? { supervisorTroubleLoggedAt } : {}),
  };
}

export function writeDispatch(paths: Pick<Paths, 'root'>, value: Dispatch) {
  writePrivate(file(paths), JSON.stringify(value) + '\n');
}

/** A round the lead granted (review-grants.ts), as the queue lines name it. */
const grantBrief = (row: ReviewRequest) =>
  row.grant ? `, round granted by ${row.grant.by}` : '';

const clock = (time: number) =>
  `${new Date(time).toISOString().slice(11, 19)}Z`;

/** Whether neither the review job nor the recycle pass has dispatched recently. */
function dispatchStuck(dispatch: Dispatch, now: number): boolean {
  return (
    !(now - Date.parse(dispatch.job ?? '') <= JOB_DOWN_MS) &&
    !(now - Date.parse(dispatch.recycle ?? '') <= RECYCLE_DOWN_MS)
  );
}

function nextPass(dispatch: Dispatch, now: number): string {
  const job = Date.parse(dispatch.job ?? '');
  const recycle = Date.parse(dispatch.recycle ?? '');
  if (now - job <= JOB_DOWN_MS)
    return `Next review dispatch: by ${clock(Math.max(now, job + REVIEW_JOB_SECONDS * 1000))} (review job, every ${REVIEW_JOB_SECONDS} s)`;
  const down = dispatch.job
    ? `the review job has not run since ${clock(job)}`
    : 'the review job has never run';
  if (now - recycle <= RECYCLE_DOWN_MS)
    return `Next review dispatch: about ${clock(Math.max(now, recycle + RECYCLE_MS))} (recycle pass; ${down})`;
  const last = Math.max(job || 0, recycle || 0);
  return `Next review dispatch: STUCK, ${last ? `no pass since ${clock(last)}` : 'no pass recorded'}; tell the desk`;
}

/** Why a gate's queued reviews wait. */
export type QueueWait =
  | { reason: 'supervisor' }
  | { reason: 'slots'; limit: number }
  | { reason: 'cap'; running: number; limit: number }
  | { reason: 'hosts' }
  | { reason: 'accounts' };

/**
 * Why the queued reviews of one gate wait: the runtime's supervisor is not
 * running, which holds every start, else every slot is in use, else what the
 * last pass recorded for the gate, the installation's session cap and then no
 * account or host with room, in the order the pass checks them (review-runner.ts).
 * `crewmill status` passes `full` from the rows as they stand; by default it
 * is what the last pass found, so a slot a verdict frees between two passes
 * is not read as a new reason before a pass has acted on it.
 */
export function queueWait(
  reviewer: Reviewer,
  dispatch: Dispatch,
  limits: Pick<ReviewSessionSettings, 'g5' | 'g6'> = REVIEW_SESSION_LIMITS,
  full = dispatch.full?.includes(reviewer) ?? false,
): QueueWait | undefined {
  if (dispatch.supervisorDown) return { reason: 'supervisor' };
  if (full) return { reason: 'slots', limit: limits[reviewer] };
  if (
    dispatch.atInstallationCap?.includes(reviewer) &&
    dispatch.installationCap
  )
    return { reason: 'cap', ...dispatch.installationCap };
  if (dispatch.noHost?.includes(reviewer)) return { reason: 'hosts' };
  if (dispatch.noRoom?.includes(reviewer)) return { reason: 'accounts' };
  return undefined;
}

/** What one watch pass reads of a queued request's wait. */
export interface QueuedReading {
  reason: ReviewQueuedReason;
  /** The slot limit for `slots`, `<running>/<limit>` for `cap`. */
  detail?: string;
}

/**
 * Why each queued final review request waits, as the last dispatch pass saw
 * it: no pass recently (`dispatch`), its gate's recorded wait, a start that
 * failed and was waiting for its retry at that pass (`retry`), else no reason
 * (`unknown`). A proof-plan row is never started, only retired, so it is left
 * out.
 */
export function queuedReadings(
  rows: readonly ReviewRequest[],
  dispatch: Dispatch,
  now: Date,
  limits: Pick<ReviewSessionSettings, 'g5' | 'g6'> = REVIEW_SESSION_LIMITS,
): { row: ReviewRequest; reading: QueuedReading }[] {
  const at = now.getTime();
  const stuck = dispatchStuck(dispatch, at);
  const pass = Math.max(
    Date.parse(dispatch.job ?? '') || 0,
    Date.parse(dispatch.recycle ?? '') || 0,
  );
  return rows
    .filter(
      (row) => !row.archivedAt && row.status === 'queued' && !row.proofPlan,
    )
    .map((row) => {
      if (stuck) return { row, reading: { reason: 'dispatch' as const } };
      const wait = queueWait(row.reviewer, dispatch, limits);
      if (wait?.reason === 'slots')
        return {
          row,
          reading: { reason: 'slots', detail: String(wait.limit) },
        };
      if (wait?.reason === 'cap')
        return {
          row,
          reading: { reason: 'cap', detail: `${wait.running}/${wait.limit}` },
        };
      if (wait) return { row, reading: { reason: wait.reason } };
      return {
        row,
        reading: {
          reason: Date.parse(row.retryAt ?? '') > pass ? 'retry' : 'unknown',
        },
      };
    });
}

/**
 * How long a new reading must last, over at least two watch passes (every
 * 2 minutes), before it is a request's reason. A reading that lasts one pass
 * is a moment between dispatch passes (a pass skipped on a busy lock, a Mac
 * waking before the review job), not a change to tell the lead about.
 */
export const REASON_SETTLE_MS = 90_000;

/** A request's reading since when, and the reason it settled on. */
export interface Settled extends QueuedReading {
  since: string;
  settled?: QueuedReading;
}

/**
 * The next settled state from this pass's readings: a reading that has lasted
 * REASON_SETTLE_MS becomes the request's reason, and until then the reason it
 * settled on before stands. A request no longer queued drops out.
 */
export function settleReadings(
  previous: Readonly<Record<string, Settled>>,
  readings: readonly { row: ReviewRequest; reading: QueuedReading }[],
  now: Date,
): Record<string, Settled> {
  const next: Record<string, Settled> = {};
  for (const { row, reading } of readings) {
    const before = Object.hasOwn(previous, row.id)
      ? previous[row.id]
      : undefined;
    const since =
      before?.reason === reading.reason ? before.since : now.toISOString();
    const settled =
      now.getTime() - Date.parse(since) >= REASON_SETTLE_MS
        ? reading
        : before?.settled?.reason === reading.reason
          ? reading
          : before?.settled;
    next[row.id] = { ...reading, since, ...(settled ? { settled } : {}) };
  }
  return next;
}

/**
 * The `review-queued` watch lines (review-queued.ts): one for each final
 * review request queued for at least `thresholdMin` minutes since it was
 * asked, with the reason it settled on. A threshold of 0 turns the notice off.
 */
export function reviewQueuedLines(
  rows: readonly ReviewRequest[],
  settled: Readonly<Record<string, Settled>>,
  now: Date,
  thresholdMin: number,
): string[] {
  if (!(thresholdMin > 0)) return [];
  return rows.flatMap((row) => {
    const reason = Object.hasOwn(settled, row.id)
      ? settled[row.id]!.settled
      : undefined;
    const minutes = Math.floor(
      (now.getTime() - Date.parse(row.requestedAt)) / 60_000,
    );
    if (!reason || row.status !== 'queued' || !(minutes >= thresholdMin))
      return [];
    return [
      reviewQueuedLine({
        id: row.id,
        ...reason,
        minutes,
        reviewer: row.reviewer,
        repo: row.repo,
        number: row.number,
        head: row.head,
      }),
    ];
  });
}

const settledFile = (paths: Pick<Paths, 'root'>) =>
  join(paths.root, 'review-queued.json');

const READING =
  /^(?:slots|cap|accounts|hosts|supervisor|retry|dispatch|unknown)$/;
const DETAIL = /^\d{1,4}(?:\/\d{1,4})?$/;

function readReading(value: unknown): QueuedReading | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const { reason, detail } = value as Record<string, unknown>;
  if (typeof reason !== 'string' || !READING.test(reason)) return undefined;
  if (
    detail !== undefined &&
    (typeof detail !== 'string' || !DETAIL.test(detail))
  )
    return undefined;
  return {
    reason: reason as ReviewQueuedReason,
    ...(detail ? { detail } : {}),
  };
}

/** The settled state the last watch pass kept; null when it cannot be read. */
function readSettled(
  paths: Pick<Paths, 'root'>,
): Record<string, Settled> | null {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(settledFile(paths), 'utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const kept: Record<string, Settled> = {};
  for (const [id, raw] of Object.entries(body)) {
    const reading = readReading(raw);
    const { since, settled } = (raw ?? {}) as Record<string, unknown>;
    if (
      !UUID.test(id) ||
      !reading ||
      typeof since !== 'string' ||
      !Number.isFinite(Date.parse(since))
    )
      continue;
    const before = settled === undefined ? undefined : readReading(settled);
    kept[id] = { ...reading, since, ...(before ? { settled: before } : {}) };
  }
  return kept;
}

/**
 * The watch's `review-queued` lines from the factory home, with the readings
 * settled across passes in `review-queued.json` (kept only when `persist`,
 * the routed job's pass). `incomplete` when the queue or the settled state
 * cannot be read, so the watch keeps what it already sent.
 */
export function reviewQueuedWatch(
  paths: Paths,
  now: Date,
  thresholdMin: number,
  persist: boolean,
  limits: Pick<ReviewSessionSettings, 'g5' | 'g6'> = REVIEW_SESSION_LIMITS,
): { lines: string[]; incomplete: boolean } {
  if (!(thresholdMin > 0)) return { lines: [], incomplete: false };
  let rows: ReviewRequest[];
  try {
    rows = readReviews(paths);
  } catch {
    return { lines: [], incomplete: true };
  }
  const previous = readSettled(paths);
  const settled = settleReadings(
    previous ?? {},
    queuedReadings(rows, readDispatch(paths), now, limits),
    now,
  );
  if (persist) writePrivate(settledFile(paths), JSON.stringify(settled) + '\n');
  return {
    lines: reviewQueuedLines(rows, settled, now, thresholdMin),
    incomplete: previous === null,
  };
}

/**
 * For each reviewer: the requests waiting, each one's place in the order they
 * start in and why they wait, then the reviews its sessions are doing; then,
 * with any request waiting, when the next pass is. Each review says whether it
 * is a delta or a full one (review-scope.ts).
 */
export function reviewQueueLines(
  rows: readonly ReviewRequest[],
  dispatch: Dispatch,
  now: Date,
  limits: Pick<ReviewSessionSettings, 'g5' | 'g6'> = REVIEW_SESSION_LIMITS,
  state?: FactoryState,
): string[] {
  const at = now.getTime();
  const lines: string[] = [];
  let waiting = false;
  for (const reviewer of ['g5', 'g6'] as const) {
    const role = rows.filter(
      (row) => row.reviewer === reviewer && !row.archivedAt,
    );
    const queued = startOrder(
      role.filter((row) => row.status === 'queued'),
      (row) => (state ? pullUrgency(state, row) : 0),
    );
    const running = role.filter(
      (row) => row.status === 'starting' || row.status === 'active',
    );
    const reviewing = running.length
      ? [
          `  ${reviewer.toUpperCase()} reviewing: ${running.map((row) => `${row.repo.slice(row.repo.indexOf('/') + 1)}#${row.number} (${scopeBrief(row.scope)}${grantBrief(row)})`).join(', ')}`,
        ]
      : [];
    if (!queued.length) {
      lines.push(...reviewing);
      continue;
    }
    waiting = true;
    const wait = queueWait(
      reviewer,
      dispatch,
      limits,
      role.filter(occupiesSlot).length >= limits[reviewer],
    );
    const reset = dispatch.resets?.[reviewer];
    const why =
      wait?.reason === 'slots'
        ? ` (waiting: all ${wait.limit} slots in use)`
        : wait?.reason === 'cap'
          ? ` (waiting: installation session cap ${wait.running}/${wait.limit} reached)`
          : wait?.reason === 'hosts'
            ? ' (waiting: no reachable review host has a free slot for its provider)'
            : wait?.reason === 'accounts'
              ? ` (waiting: no provider account has room${reset ? ', next reset ' + reset : ''})`
              : wait?.reason === 'supervisor'
                ? ` (waiting: the standalone supervisor is not running, first found down at ${clock(Date.parse(dispatch.supervisorDown!))})`
                : '';
    const places = queued.map((row, index) => {
      const age = Math.max(
        0,
        Math.floor((at - Date.parse(row.requestedAt)) / 60_000),
      );
      const retry =
        Date.parse(row.retryAt ?? '') > at
          ? `, start failed, retries ${clock(Date.parse(row.retryAt!))}`
          : '';
      return `${index + 1}. ${row.repo.slice(row.repo.indexOf('/') + 1)}#${row.number} (${age} min, ${scopeBrief(row.scope)}${grantBrief(row)}${retry})`;
    });
    lines.push(
      `  ${reviewer.toUpperCase()} queue${why}: ${places.join(', ')}`,
      ...reviewing,
    );
  }
  return waiting ? [...lines, `  ${nextPass(dispatch, at)}`] : lines;
}

/**
 * The reviews in the order they start: the most urgent pull request's first,
 * each level in asked order (issue 505, item 7: a priority revert
 * waited in line like any other). The urgency is asked only when there is a
 * choice.
 */
export function startOrder<T>(
  rows: readonly T[],
  urgency: (row: T) => number,
): T[] {
  if (rows.length < 2) return [...rows];
  return rows
    .map((row, index) => ({ row, index, rank: urgency(row) }))
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .map(({ row }) => row);
}

/**
 * A product pull request's urgency from its labels, as `issueUrgency` ranks
 * issues (claims.ts): release-critical 2, train-priority 1, else 0.
 */
export function pullUrgency(
  state: FactoryState,
  row: Pick<ReviewRequest, 'repo' | 'number'>,
): number {
  if (row.repo !== PRODUCT.repo) return 0;
  const labels = state.subjects[`pr:${row.number}`]?.fields.labels;
  if (!Array.isArray(labels)) return 0;
  return labels.includes(PRODUCT.labels.releaseCritical)
    ? 2
    : priorityLabelled(labels)
      ? 1
      : 0;
}
