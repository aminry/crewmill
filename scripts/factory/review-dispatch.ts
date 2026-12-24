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
  type ReviewRequest,
  type Reviewer,
} from './review-request.ts';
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
  atInstallationCap?: Reviewer[];
  installationCap?: InstallationCapWait;
  /** When a pass last logged that the review archive could not be compacted. */
  compactTroubleLoggedAt?: string;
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
  const atInstallationCap = roles(body.atInstallationCap);
  const compactTroubleLoggedAt = time(body.compactTroubleLoggedAt);
  return {
    job: time(body.job),
    recycle: time(body.recycle),
    noRoom: roles(body.noRoom),
    ...(atInstallationCap.length && installationCap
      ? { atInstallationCap, installationCap }
      : {}),
    ...(compactTroubleLoggedAt ? { compactTroubleLoggedAt } : {}),
  };
}

export function writeDispatch(paths: Pick<Paths, 'root'>, value: Dispatch) {
  writePrivate(file(paths), JSON.stringify(value) + '\n');
}

const clock = (time: number) =>
  `${new Date(time).toISOString().slice(11, 19)}Z`;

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
          `  ${reviewer.toUpperCase()} reviewing: ${running.map((row) => `${row.repo.slice(row.repo.indexOf('/') + 1)}#${row.number} (${scopeBrief(row.scope)})`).join(', ')}`,
        ]
      : [];
    if (!queued.length) {
      lines.push(...reviewing);
      continue;
    }
    waiting = true;
    const busy = role.filter(occupiesSlot).length;
    const limit = limits[reviewer];
    const why =
      busy >= limit
        ? ` (waiting: all ${limit} slots in use)`
        : dispatch.atInstallationCap?.includes(reviewer) &&
            dispatch.installationCap
          ? ` (waiting: installation session cap ${dispatch.installationCap.running}/${dispatch.installationCap.limit} reached)`
          : dispatch.noRoom?.includes(reviewer)
            ? ' (waiting: no provider account has room)'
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
      return `${index + 1}. ${row.repo.slice(row.repo.indexOf('/') + 1)}#${row.number} (${age} min, ${scopeBrief(row.scope)}${retry})`;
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
