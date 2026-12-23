import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const COLLECT_START_FLOOR_MS = 400_000;
// A due start may wait one launchd interval, then need a full collect tick.
const OBSERVATION_GRACE_MS = 120_000 + 180_000;

export interface CollectSchedule {
  started: number;
  next: number;
}

export function parseCollectSchedule(text: string): CollectSchedule {
  const match = /^(\d{1,16}) (\d{1,16})$/.exec(text.trim());
  const started = Number(match?.[1]);
  const next = Number(match?.[2]);
  if (
    !Number.isSafeInteger(started) ||
    !Number.isSafeInteger(next) ||
    next - started < COLLECT_START_FLOOR_MS
  )
    throw new Error('invalid collect-start timestamp');
  return { started, next };
}

/** A project's most recent completed reservation, only for freshness readers. */
export function readCollectSchedule(home: string): CollectSchedule | undefined {
  try {
    return parseCollectSchedule(
      readFileSync(join(home, 'collect-schedule'), 'utf8'),
    );
  } catch {
    return undefined;
  }
}

/** Only an actual observation from the completed pass gets its next due date. */
export function observationDeadline(
  ts: string | null | undefined,
  staleAfter: number,
  schedule?: CollectSchedule,
): number {
  const observed = Date.parse(ts ?? '');
  const normal = observed + staleAfter;
  // Events are stamped to whole seconds, reservations to milliseconds.
  if (
    schedule &&
    observed >= Math.floor(schedule.started / 1000) * 1000 &&
    observed <= schedule.next
  )
    return Math.max(normal, schedule.next + OBSERVATION_GRACE_MS);
  return normal;
}
