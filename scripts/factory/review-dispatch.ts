// When queued reviews are dispatched: the review job's short passes, with the
// recycle pass as the fallback, and what `crewmill status` says about the queue.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Paths } from './log.ts';
import {
  MAX_REVIEWS_PER_ROLE,
  occupiesSlot,
  type ReviewRequest,
  type Reviewer,
} from './review-request.ts';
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

/** The last pass of each source, and the roles that pass found no account for. */
export interface Dispatch {
  job?: string;
  recycle?: string;
  noRoom?: Reviewer[];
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
  return {
    job: time(body.job),
    recycle: time(body.recycle),
    noRoom: Array.isArray(body.noRoom)
      ? (['g5', 'g6'] as const).filter((one) =>
          (body.noRoom as unknown[]).includes(one),
        )
      : [],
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
 * For each reviewer with requests waiting: each one's place in the order they
 * start in and why they wait, then when the next pass is.
 */
export function reviewQueueLines(
  rows: readonly ReviewRequest[],
  dispatch: Dispatch,
  now: Date,
): string[] {
  const at = now.getTime();
  const lines: string[] = [];
  for (const reviewer of ['g5', 'g6'] as const) {
    const role = rows.filter(
      (row) => row.reviewer === reviewer && !row.archivedAt,
    );
    const queued = role.filter((row) => row.status === 'queued');
    if (!queued.length) continue;
    const busy = role.filter(occupiesSlot).length;
    const why =
      busy >= MAX_REVIEWS_PER_ROLE
        ? ` (waiting: all ${MAX_REVIEWS_PER_ROLE} slots in use)`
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
      return `${index + 1}. ${row.repo.slice(row.repo.indexOf('/') + 1)}#${row.number}${row.proofPlan ? ' proof plan' : ''} (${age} min${retry})`;
    });
    lines.push(`  ${reviewer.toUpperCase()} queue${why}: ${places.join(', ')}`);
  }
  return lines.length ? [...lines, `  ${nextPass(dispatch, at)}`] : [];
}
