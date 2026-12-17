// What the queue gate costs and how it fails (product issue 4835). The cost is
// the minutes from a head's last approval to its queue request: the lead set the
// limit, and with the median of a day above it the factory turns the gate off
// itself and says so. A hook that keeps failing holds every head back with only
// log lines, so the lead is told of that too.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Paths } from './log.ts';
import { QUEUE_GATE_OFF } from './queue-gate.ts';
import { writePrivate } from './seat-state.ts';

export const QUEUE_WAIT_LIMIT_MINUTES = 15;
/** Fewer waits than this in a day say nothing of the gate. */
export const QUEUE_WAIT_SAMPLES = 10;
const DAY_MS = 24 * 60 * 60_000;
/** Long enough for the seven-day report. */
const KEEP_MS = 8 * DAY_MS;

export interface QueueWait {
  at: string;
  number: number;
  head: string;
  minutes: number;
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

/**
 * Turns the gate off when the last day's waits have a median above the limit,
 * and raises an alert for the lead. `waiting` holds when each head that is
 * approved and still not queued was approved: those already above the limit
 * count, so a gate that never answers trips it too. What led to an earlier trip
 * does not count again, so removing the file turns the gate back on.
 */
export function judgeQueueWait(
  paths: Paths,
  waiting: number[],
  now: Date,
): void {
  const off = join(paths.root, QUEUE_GATE_OFF);
  if (existsSync(off)) return;
  const tripped =
    (readJson(trippedFile(paths)) as { at?: number } | undefined)?.at ?? 0;
  const minutes = [
    ...readQueueWaits(paths)
      .filter(({ at }) => {
        const when = Date.parse(at);
        return when > tripped && now.getTime() - when <= DAY_MS;
      })
      .map((wait) => wait.minutes),
    ...waiting
      .filter((since) => since > tripped)
      .map((since) => (now.getTime() - since) / 60_000)
      .filter((wait) => wait > QUEUE_WAIT_LIMIT_MINUTES),
  ].sort((a, b) => a - b);
  if (minutes.length < QUEUE_WAIT_SAMPLES) return;
  const middle = minutes.length / 2;
  const median = Number.isInteger(middle)
    ? (minutes[middle - 1]! + minutes[middle]!) / 2
    : minutes[Math.floor(middle)]!;
  if (median <= QUEUE_WAIT_LIMIT_MINUTES) return;
  const message = `BLOCKED: the queue gate's median wait from last approval to queued is ${Math.round(median)} min over the last day (${minutes.length} heads, limit ${QUEUE_WAIT_LIMIT_MINUTES}), so the factory turned it off (${off}). Remove the file to turn it on again; until then run by hand whatever of its lanes the project's checks require.`;
  raiseAlert(paths, message);
  writePrivate(trippedFile(paths), JSON.stringify({ at: now.getTime() }));
  writePrivate(off, `${now.toISOString()} ${message}\n`);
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
