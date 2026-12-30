import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivate } from './seat-state.ts';

export const REFRESH_SHA = /^[a-f0-9]{40}(?![\s\S])/;
export const PR_WORKFLOW_PATH =
  /^\.github\/workflows\/[^/\p{Cc}]+\.ya?ml(?![\s\S])/u;
export const CLOSE_WINDOW_MS = 30_000;
const MAX_CLOCK_SKEW_MS = 5_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isSha = (value: unknown) =>
  typeof value === 'string' && REFRESH_SHA.test(value);
const isTimestamp = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
  Number.isFinite(Date.parse(value));

export interface RefreshClose {
  head: string;
  requestedAt: number;
  actor: number;
  closedAt?: string;
}

export interface RefreshWork {
  /** A source landing shares the reopen. Its label request verifies the deciding run. */
  source?: true;
  number: number;
  workflows: string[];
  /** A stale run already spent the first reopen on this head. */
  retry?: { head: string; run: number };
  close?: RefreshClose;
  notice?: { kind: 'conflicts' | 'reopened'; head: string };
  /** The base change that queued the work (`before..after`), for the log and for the workflows' old triggers. */
  range?: { before: string; after: string };
  /** The Draft checks run the refresh waits on, so the wait is logged once. */
  waiting?: number;
  /**
   * The head of a draft the refresh leaves alone (logged once): a push to the
   * draft picks up the new workflow, so a new head drops the work.
   */
  draft?: string;
  /** The head of a fast-lane revert the refresh leaves alone (logged once). */
  lane?: string;
}

/**
 * Keep real reopen and rerun times for matching GitHub runs. Subtract only
 * completed pauses from elapsed time, counting a current pause on release.
 */
export interface PrequeueVerify {
  head: string;
  at: number;
  merge?: {
    workflows: string[];
    base: string;
    retry?: number;
    checkedRun?: number;
    stale?: string;
  };
  checked?: number;
  escalated?: true;
  pausedAt?: number;
  pausedMs?: number;
  rerun?: {
    run: number;
    job?: number;
    at: number;
    pausedMs?: number;
    failed?: true;
  };
}

interface RefreshState {
  /** Last source PR whose merge parents we read. */
  sourceCursor?: number;
  base?: string;
  work: RefreshWork[];
  closed: Record<string, RefreshClose>;
  verify?: Record<string, PrequeueVerify>;
}

const isTime = (value: unknown) =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  Number.isFinite(new Date(value).getTime());

function validWorkflows(paths: unknown): paths is string[] {
  return (
    Array.isArray(paths) &&
    paths.length > 0 &&
    paths.every(
      (path) => typeof path === 'string' && PR_WORKFLOW_PATH.test(path),
    )
  );
}

function validVerify(verify: unknown): boolean {
  if (verify === undefined) return true;
  if (!isRecord(verify)) return false;
  return Object.entries(verify).every(
    ([number, row]) =>
      /^[1-9]\d*$/.test(number) &&
      isId(Number(number)) &&
      isRecord(row) &&
      isSha(row.head) &&
      isTime(row.at) &&
      (row.merge === undefined ||
        (isRecord(row.merge) &&
          isSha(row.merge.base) &&
          validWorkflows(row.merge.workflows) &&
          (row.merge.retry === undefined || isId(row.merge.retry)) &&
          (row.merge.checkedRun === undefined || isId(row.merge.checkedRun)) &&
          (row.merge.stale === undefined || isSha(row.merge.stale)))) &&
      (row.escalated === undefined || row.escalated === true) &&
      (row.checked === undefined || isTime(row.checked)) &&
      (row.pausedAt === undefined || isTime(row.pausedAt)) &&
      (row.pausedMs === undefined || isTime(row.pausedMs)) &&
      (row.rerun === undefined ||
        (isRecord(row.rerun) &&
          isId(row.rerun.run) &&
          (row.rerun.job === undefined || isId(row.rerun.job)) &&
          (row.rerun.failed === undefined || row.rerun.failed === true) &&
          (row.rerun.pausedMs === undefined || isTime(row.rerun.pausedMs)) &&
          isTime(row.rerun.at))),
  );
}

function validClose(close: unknown): close is RefreshClose {
  return (
    isRecord(close) &&
    isSha(close.head) &&
    isId(close.actor) &&
    typeof close.requestedAt === 'number' &&
    Number.isSafeInteger(close.requestedAt) &&
    close.requestedAt >= 0 &&
    Number.isFinite(new Date(close.requestedAt).getTime()) &&
    (close.closedAt === undefined || isTimestamp(close.closedAt))
  );
}

function validWork(work: unknown): work is RefreshWork {
  if (
    !isRecord(work) ||
    !isId(work.number) ||
    !validWorkflows(work.workflows) ||
    (work.source !== undefined && (work.source !== true || !work.retry)) ||
    (work.retry !== undefined &&
      (!isRecord(work.retry) ||
        !isSha(work.retry.head) ||
        !isId(work.retry.run))) ||
    (work.close !== undefined && !validClose(work.close)) ||
    (work.range !== undefined &&
      (!isRecord(work.range) ||
        !isSha(work.range.before) ||
        !isSha(work.range.after))) ||
    (work.waiting !== undefined && !isId(work.waiting)) ||
    (work.draft !== undefined && !isSha(work.draft)) ||
    (work.lane !== undefined && !isSha(work.lane))
  )
    return false;
  const { notice } = work;
  return (
    notice === undefined ||
    (isRecord(notice) &&
      (notice.kind === 'conflicts' || notice.kind === 'reopened') &&
      isSha(notice.head))
  );
}

export function readRefreshState(root: string): RefreshState {
  try {
    const state: unknown = JSON.parse(
      readFileSync(join(root, 'workflow-refresh.json'), 'utf8'),
    );
    if (
      !isRecord(state) ||
      (state.sourceCursor !== undefined && !isId(state.sourceCursor)) ||
      (state.base !== undefined && !isSha(state.base)) ||
      !Array.isArray(state.work) ||
      !state.work.every(validWork) ||
      new Set(state.work.map(({ number }) => number)).size !==
        state.work.length ||
      !isRecord(state.closed) ||
      !validVerify(state.verify) ||
      (state.base === undefined &&
        (state.work.length > 0 || Object.keys(state.closed).length > 0)) ||
      !Object.entries(state.closed).every(
        ([number, close]) =>
          /^[1-9]\d*$/.test(number) &&
          isId(Number(number)) &&
          validClose(close) &&
          close.closedAt,
      )
    )
      throw new Error('invalid workflow refresh state');
    return state as unknown as RefreshState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { work: [], closed: {} };
  }
}

export function refreshQueueHold(root: string, number: number, head: string) {
  const state = readRefreshState(root);
  if (
    state.work.some(
      (work) =>
        work.number === number && (work.close || work.retry?.head === head),
    )
  )
    return `#${number} is being reopened to refresh Draft checks; wait for the refresh notice`;
  const pending = state.verify?.[number];
  if (pending?.head === head && pending.escalated)
    return `#${number} at ${head}: the factory escalated the workflow refresh to the lead. A successful Pre-queue checks job, a push, closure or 24 hours of active verification clears the queue hold.`;
  if (pending?.head === head)
    return `#${number} at ${head} is waiting for Pre-queue checks after the workflow refresh`;
  return null;
}

export function writeRefreshState(root: string, state: RefreshState) {
  writePrivate(join(root, 'workflow-refresh.json'), JSON.stringify(state));
}

export interface PullClosure {
  number: number;
  state?: string;
  head: { sha: string };
  closed_at?: string | null;
  merged?: boolean;
  merged_at?: string | null;
}

export function closedTimestamp(pull: PullClosure) {
  return pull.state === 'closed' &&
    !pull.merged &&
    !pull.merged_at &&
    isTimestamp(pull.closed_at)
    ? pull.closed_at
    : undefined;
}

/** A plausible lost receipt keeps the claim until recovery checks GitHub's actor. */
export function matchesRefreshClose(
  close: RefreshClose | undefined,
  pull: PullClosure,
): boolean {
  const timestamp = closedTimestamp(pull);
  if (!close || !timestamp) return false;
  if (close.closedAt) return close.closedAt === timestamp;
  const at = Date.parse(timestamp);
  // The clock can be ahead of GitHub, whose timestamps are rounded to seconds.
  return (
    at >= close.requestedAt - MAX_CLOCK_SKEW_MS &&
    at <= close.requestedAt + CLOSE_WINDOW_MS
  );
}

/** Keep the collector's open observation through the close/reopen, even across a restart. */
export function isRefreshClosure(root: string, pull: PullClosure): boolean {
  const { work, closed } = readRefreshState(root);
  return (
    matchesRefreshClose(
      work.find(({ number }) => number === pull.number)?.close,
      pull,
    ) || matchesRefreshClose(closed[pull.number], pull)
  );
}
