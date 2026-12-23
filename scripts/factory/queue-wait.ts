// What the queue gate costs and how it fails. The cost is
// the minutes from a head's last approval to its queue request: the lead set the
// limit, and with the median of a day above it the factory turns the gate off
// itself and says so. A hook that keeps failing holds every head back with only
// log lines, so the lead is told of that too.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBudget } from './actions-budget.ts';
import type { Paths } from './log.ts';
import {
  DEFAULT_MAX_CAPACITY_WAIT_MINUTES,
  queueMaxCapacityWaitMinutes,
  queueWaitLimitMinutes,
} from './project-operations.ts';
import { PROJECT_CONFIG } from './project.ts';
import { isQueueGateFaultReason, QUEUE_GATE_OFF } from './queue-gate.ts';
import {
  isQueueOutageIncident,
  mayWriteQueueOutageIncident,
  parseWriter,
} from './schema.ts';
import { writePrivate } from './seat-state.ts';
import { current } from './state.ts';

/** Fewer waits than this in a day say nothing of the gate. */
export const QUEUE_WAIT_SAMPLES = 10;
const DAY_MS = 24 * 60 * 60_000;
/** Long enough for the seven-day report. */
const KEEP_MS = 8 * DAY_MS;

export interface WaitInterval {
  start: number;
  end: number;
}

export interface QueueWait {
  at: string;
  number: number;
  head: string;
  minutes: number;
  /** Exact approval time. Older rows have only a rounded duration. */
  approvedAt?: number;
  /** Non-fault intervals (running proofs, or legacy excluded intervals) excluded from the trip. */
  excluded?: WaitInterval[];
  /** Capacity-wait intervals, excused only up to queueGate.maxCapacityWaitMinutes. */
  capacity?: WaitInterval[];
}

export interface PendingHead {
  number: number;
  head: string;
  since?: number;
  /** Non-fault intervals (running proofs) excluded from the trip. */
  excluded?: WaitInterval[];
  /** Capacity-wait intervals, excused only up to queueGate.maxCapacityWaitMinutes. */
  capacity?: WaitInterval[];
  /** Validated machine-readable fault reason reported by the hook, when any. */
  reason?: string;
}

const alertsFile = (paths: Paths) => join(paths.root, 'queue-gate-alerts.json');

/** Passes in a row with a failed gate call before the lead hears of it. */
export const QUEUE_GATE_FAILING_PASSES = 5;

const waitsFile = (paths: Paths) => join(paths.root, 'queue-waits.json');
const trippedFile = (paths: Paths) =>
  join(paths.root, 'queue-gate-tripped.json');
const failingFile = (paths: Paths) =>
  join(paths.root, 'queue-gate-failing.json');

const readJson = (file: string): unknown =>
  existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;

function readAlerts(paths: Paths): string[] {
  const alerts = readJson(alertsFile(paths)) ?? [];
  if (!Array.isArray(alerts)) throw new Error('invalid queue gate alerts');
  return alerts as string[];
}

/** Kept before what raised it is recorded, so no failed send loses it. */
const raiseAlert = (paths: Paths, message: string) =>
  writePrivate(
    alertsFile(paths),
    JSON.stringify([...readAlerts(paths), message]),
  );

/** Sends what the lead has not had; each stays until `send` takes it. */
export function sendQueueGateAlerts(
  paths: Paths,
  send: (message: string) => boolean,
): boolean {
  const alerts = readAlerts(paths);
  const unsent = alerts.filter((message) => !send(message));
  if (alerts.length) writePrivate(alertsFile(paths), JSON.stringify(unsent));
  return !unsent.length;
}

export function readQueueWaits(paths: Paths): QueueWait[] {
  const rows = readJson(waitsFile(paths)) ?? [];
  if (!Array.isArray(rows)) throw new Error('invalid queue wait state');
  return rows as QueueWait[];
}

export function recordQueueWait(paths: Paths, wait: QueueWait) {
  const since = Date.parse(wait.at) - KEEP_MS;
  writePrivate(
    waitsFile(paths),
    JSON.stringify([
      ...readQueueWaits(paths).filter(({ at }) => Date.parse(at) >= since),
      wait,
    ]),
  );
}

/** One incident per outage lets completed waits use the same record as live waits. */
function queueOutages(paths: Paths, now: number): WaitInterval[] {
  const recorded = Object.entries(current(paths).subjects).flatMap(
    ([key, { id, state, fields }]) => {
      if (
        !isQueueOutageIncident(key) ||
        typeof fields.detected !== 'string' ||
        typeof fields.outage_by !== 'string' ||
        (state !== 'open' && state !== 'mitigated' && state !== 'resolved')
      )
        return [];
      const writer = parseWriter(fields.outage_by, true);
      if (
        typeof writer === 'string' ||
        !mayWriteQueueOutageIncident(writer, id)
      )
        return [];
      const start = Date.parse(fields.detected);
      const end =
        state === 'resolved'
          ? typeof fields.resolved_at === 'string'
            ? Date.parse(fields.resolved_at)
            : NaN
          : now;
      return end > start ? [{ start, end }] : [];
    },
  );
  const budget = readBudget(paths.root);
  const automatic = (budget.outages ?? []).map(({ since, until }) => ({
    start: Date.parse(since),
    end: Date.parse(until),
  }));
  if (budget.incident)
    automatic.push({ start: Date.parse(budget.incident.since), end: now });
  return [...recorded, ...automatic]
    .filter(({ start, end }) => end > start)
    .sort((a, b) => a.start - b.start);
}

function validIntervals(raw: unknown): WaitInterval[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((entry) => {
      const { start, end } = (entry ?? {}) as {
        start?: unknown;
        end?: unknown;
      };
      return typeof start === 'number' &&
        typeof end === 'number' &&
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        end > start
        ? [{ start, end }]
        : [];
    })
    .sort((a, b) => a.start - b.start);
}

/** Clip each sorted interval to this wait and to time not already deducted. */
function remainingMs(
  since: number,
  end: number,
  intervals: readonly WaitInterval[],
): number {
  let cursor = since;
  let elapsed = Math.max(0, end - since);
  for (const interval of intervals) {
    const start = Math.max(cursor, interval.start);
    const stop = Math.min(end, interval.end);
    if (stop <= start) continue;
    elapsed -= stop - start;
    cursor = stop;
  }
  return elapsed;
}

/**
 * Fault minutes inside `[since, end]`: omits recorded outages, running proofs
 * (`excluded`), and up to `maxCapacityWaitMinutes` of capacity wait (`capacity`).
 * A wait spent entirely in an outage contributes no sample, while one spent
 * waiting on capacity within the bound contributes zero fault minutes.
 */
function availableMinutes(
  since: number,
  end: number,
  outages: readonly WaitInterval[],
  excluded: readonly WaitInterval[] = [],
  capacity: readonly WaitInterval[] = [],
  maxCapacityWaitMinutes = DEFAULT_MAX_CAPACITY_WAIT_MINUTES,
) {
  const afterOutages = remainingMs(since, end, outages);
  // A wait spent entirely in an outage contributes no sample.
  if (afterOutages === 0 && end > since) return undefined;
  const baseExcluded = excluded.length
    ? [...outages, ...excluded].sort((a, b) => a.start - b.start)
    : outages;
  const afterRunning = excluded.length
    ? remainingMs(since, end, baseExcluded)
    : afterOutages;
  if (!capacity.length) return afterRunning / 60_000;
  const withCapacity = [...baseExcluded, ...capacity].sort(
    (a, b) => a.start - b.start,
  );
  const afterCapacity = remainingMs(since, end, withCapacity);
  const capacityMs = afterRunning - afterCapacity;
  const earliestCapacity = capacity[0]!.start;
  const priorCapacityMs =
    earliestCapacity < since
      ? remainingMs(earliestCapacity, since, baseExcluded) -
        remainingMs(earliestCapacity, since, withCapacity)
      : 0;
  const remainingExcuseMs = Math.max(
    0,
    Math.max(0, maxCapacityWaitMinutes) * 60_000 - priorCapacityMs,
  );
  const excusedCapacityMs = Math.min(capacityMs, remainingExcuseMs);
  return (afterRunning - excusedCapacityMs) / 60_000;
}

/**
 * Turns the gate off when the last day's adjusted waits have a median above
 * the limit. Pending approvals above the limit count as well, so a gate that
 * never answers can trip it. Removing the off file starts a fresh window.
 */
export function judgeQueueWait(
  paths: Paths,
  pending: PendingHead[],
  now: Date,
  limit = queueWaitLimitMinutes(PROJECT_CONFIG),
  maxCapacityWaitMinutes = queueMaxCapacityWaitMinutes(PROJECT_CONFIG),
): void {
  const off = join(paths.root, QUEUE_GATE_OFF);
  if (existsSync(off)) return;
  const at = now.getTime();
  const tripped =
    (readJson(trippedFile(paths)) as { at?: number } | undefined)?.at ?? 0;
  const completed = readQueueWaits(paths).filter((wait) => {
    const end = Date.parse(wait.at);
    return end > tripped && end <= at && at - end <= DAY_MS;
  });
  if (completed.length + pending.length < QUEUE_WAIT_SAMPLES) return;
  const outages = queueOutages(paths, at);
  const minutes = [
    ...completed.map((wait) => {
      const end = Date.parse(wait.at);
      return availableMinutes(
        wait.approvedAt ?? end - wait.minutes * 60_000,
        end,
        outages,
        validIntervals(wait.excluded),
        validIntervals(wait.capacity),
        maxCapacityWaitMinutes,
      );
    }),
    ...pending.flatMap(({ since, excluded, capacity }) => {
      if (since === undefined || since <= tripped) return [];
      const wait = availableMinutes(
        since,
        at,
        outages,
        validIntervals(excluded),
        validIntervals(capacity),
        maxCapacityWaitMinutes,
      );
      return wait !== undefined && wait > limit ? [wait] : [];
    }),
  ]
    .filter((wait): wait is number => wait !== undefined)
    .sort((a, b) => a - b);
  if (minutes.length < QUEUE_WAIT_SAMPLES) return;
  const middle = minutes.length / 2;
  const median = Number.isInteger(middle)
    ? (minutes[middle - 1]! + minutes[middle]!) / 2
    : minutes[Math.floor(middle)]!;
  if (median <= limit) return;
  const heads = pending
    .map(({ number, head, reason }) =>
      isQueueGateFaultReason(reason)
        ? `#${number} at ${head} (${reason})`
        : `#${number} at ${head}`,
    )
    .join(', ');
  const affected = heads ? `Mid-gate: ${heads}.` : 'No heads are mid-gate.';
  const message = `BLOCKED: the queue gate's median wait from last approval to queued is ${Math.round(median)} min over the last day (${minutes.length} heads, limit ${limit}), so the factory turned it off (${off}). ${affected} Until it is turned back on, builders must check the required proof lanes on their current head and use the project's queue-proof commands to run missing proofs manually. Remove the file to turn the gate on again.`;
  raiseAlert(paths, message);
  writePrivate(trippedFile(paths), JSON.stringify({ at: now.getTime() }));
  writePrivate(off, `${now.toISOString()} ${message}\n`);
}

/** Consecutive failing gate passes currently recorded, or 0 when absent/unreadable. */
export function readQueueGateFailures(root: string): number {
  try {
    const state = readJson(join(root, 'queue-gate-failing.json')) as
      { passes?: unknown } | undefined;
    return typeof state?.passes === 'number' &&
      Number.isSafeInteger(state.passes) &&
      state.passes > 0
      ? state.passes
      : 0;
  } catch {
    return 0;
  }
}

/**
 * Counts the passes in a row in which a gate call failed, and raises an alert
 * for the lead the first time there are enough of them. `failure` is the last
 * error of this pass, or undefined when every call answered.
 */
export function judgeQueueGateFailures(
  paths: Paths,
  failure: string | undefined,
): void {
  const file = failingFile(paths);
  const state = (readJson(file) as
    { passes: number; told: boolean } | undefined) ?? {
    passes: 0,
    told: false,
  };
  if (!failure) {
    if (state.passes)
      writePrivate(file, JSON.stringify({ passes: 0, told: false }));
    return;
  }
  const passes = state.passes + 1;
  const tell = !state.told && passes >= QUEUE_GATE_FAILING_PASSES;
  if (tell)
    raiseAlert(
      paths,
      `BLOCKED: the queue gate hook has failed in ${passes} automatic queue passes in a row, so the heads it fails on are not queued and runs it should stop go on. Last error: ${failure}. \`touch ${join(paths.root, QUEUE_GATE_OFF)}\` queues without it.`,
    );
  writePrivate(file, JSON.stringify({ passes, told: state.told || tell }));
}
