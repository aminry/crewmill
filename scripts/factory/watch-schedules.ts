import { publishHistory, readHistory } from './watch-history.ts';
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
  const previous = new Map<string, Observation>();
  const saved = readHistory(file);
  if (!Array.isArray(saved)) throw new Error('invalid schedule history');
  for (const entry of saved) {
    if (
      Array.isArray(entry) &&
      typeof entry[0] === 'string' &&
      Number.isFinite(entry[1]?.since)
    )
      previous.set(entry[0], entry[1]);
  }
  if (!Object.keys(expected).length && !previous.size) return [];
  const rows = Object.keys(expected).length ? list() : [];
  const next = new Map<string, Observation>();
  const lines: string[] = [];
  const time = now.getTime();
  for (const [name, minutes] of Object.entries(expected)) {
    const exact = rows.find((item) => item.id === name);
    const matches = exact ? [exact] : rows.filter((item) => item.name === name);
    const prior = previous.get(name);
    const since = prior && prior.since <= time ? prior.since : time;
    let last =
      prior?.last && Number.isFinite(prior.last) && prior.last <= time
        ? prior.last
        : 0;
    for (const record of matches) {
      const run = Date.parse(record.lastRunAt ?? '');
      if (run > last && run <= time) last = run;
    }
    next.set(name, { since, last });
    const elapsed = time - (last || since);
    if (elapsed > 2 * minutes * 60_000) {
      lines.push(
        `INCIDENT schedule-missing schedule:${name} stale ${Math.floor(elapsed / 60_000)} last run: ${last ? new Date(last).toISOString() : 'never observed'} (${matches.length ? 'overdue' : 'missing'})`,
      );
    }
  }
  if (persist) {
    try {
      publishHistory(file, [...next]);
    } catch {
      process.stderr.write('watch: could not save runtime schedule history\n');
    }
  }
  return lines;
}
