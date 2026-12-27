import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RuntimeSchedule } from './runtime/runtime.ts';

type Observation = { since: number; last?: number };

/** The project owns the expectation even after the runtime drops the record. */
export function scheduleLines(
  root: string,
  now: Date,
  expected: Record<string, number>,
  list: () => RuntimeSchedule[],
  persist: boolean,
): string[] {
  const file = join(root, 'watch-schedules.json');
  let previous = new Map<string, Observation>();
  try {
    previous = new Map(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    // Begin the grace period at the first observation without history.
  }
  if (!Object.keys(expected).length && !previous.size) return [];
  const rows = Object.keys(expected).length ? list() : [];
  const next = new Map<string, Observation>();
  const lines: string[] = [];
  const time = now.getTime();
  for (const [name, minutes] of Object.entries(expected)) {
    const row =
      rows.find((item) => item.id === name) ??
      rows.find((item) => item.name === name);
    const prior = previous.get(name);
    const since = prior && Number.isFinite(prior.since) ? prior.since : time;
    const run = Date.parse(row?.lastRunAt ?? '');
    const last = Math.max(prior?.last ?? 0, run <= time ? run : 0);
    next.set(name, { since, last });
    const elapsed = time - (last || since);
    if (elapsed > 2 * minutes * 60_000) {
      lines.push(
        `INCIDENT schedule-missing schedule:${name} stale ${Math.floor(elapsed / 60_000)} last run: ${last ? new Date(last).toISOString() : 'never observed'} (${row ? 'overdue' : 'missing'})`,
      );
    }
  }
  if (persist) {
    const temp = file + '.' + process.pid + '.tmp';
    writeFileSync(temp, JSON.stringify([...next]), { mode: 0o600 });
    renameSync(temp, file);
  }
  return lines;
}
