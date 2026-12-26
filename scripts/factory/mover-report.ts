// `crewmill mover-report`: the pull request mover's measurement over the last
// days (issue 3): the GitHub requests its passes made against the shared
// hourly quota and the actions they took, from pr-mover.json, and the
// messages delivered to the lead by kind, from the lead-message ledger. The
// lead posts it on the design issue after a week.
import { readLeadMessages } from './lead-messages.ts';
import type { Paths } from './log.ts';
import { HOURS_KEPT, readMoverFile, type MoverHour } from './pr-mover.ts';

/** The GitHub REST requests one account has an hour, shared by every session. */
export const HOURLY_QUOTA = 5000;
/** The most days a report covers: the hours pr-mover.json keeps. */
export const REPORT_DAYS_MAX = Math.floor(HOURS_KEPT / 24);

const HOUR_MS = 60 * 60_000;
const hourKey = (ms: number) => new Date(ms).toISOString().slice(0, 13);

const percent = (part: number, whole: number) =>
  whole ? `${((100 * part) / whole).toFixed(2)}%` : '0.00%';

const counted = (counts: Map<string, number>) =>
  [...counts]
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([kind, count]) => `${kind} ${count}`)
    .join(', ') || 'none';

/** The report for the `days` whole hours before `now`'s hour. */
export function moverReport(
  paths: Pick<Paths, 'root'>,
  now: Date,
  days: number,
): string {
  const to = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const from = to - days * 24 * HOUR_MS;
  const { file } = readMoverFile(paths);
  const hours: [string, MoverHour][] = [];
  for (let at = from; at < to; at += HOUR_MS) {
    const bucket = file.hours[hourKey(at)];
    if (bucket) hours.push([hourKey(at), bucket]);
  }
  const passes = hours.reduce((sum, [, bucket]) => sum + bucket.passes, 0);
  const requests = hours.reduce((sum, [, bucket]) => sum + bucket.requests, 0);
  const busiest = hours.reduce<[string, MoverHour] | undefined>(
    (best, one) => (!best || one[1].requests > best[1].requests ? one : best),
    undefined,
  );
  const actions = new Map<string, number>();
  for (const [, bucket] of hours)
    for (const [kind, count] of Object.entries(bucket.actions ?? {}))
      actions.set(kind, (actions.get(kind) ?? 0) + count);
  const actionTotal = [...actions.values()].reduce((a, b) => a + b, 0);

  const messages = readLeadMessages(paths.root, new Date(from), new Date(to));
  const via = new Map<string, number>();
  const kinds = new Map<string, number>();
  const perDay = new Map<string, number>();
  // UTC days: the first and the last can be partial, since the window
  // follows whole hours.
  const DAY_MS = 24 * HOUR_MS;
  for (let day = Math.floor(from / DAY_MS) * DAY_MS; day < to; day += DAY_MS)
    perDay.set(new Date(day).toISOString().slice(0, 10), 0);
  for (const message of messages) {
    via.set(message.via, (via.get(message.via) ?? 0) + 1);
    for (const kind of message.kinds.length ? message.kinds : ['other'])
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    const day = message.at.slice(0, 10);
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  const span = days * 24;
  const lines = [
    `Pull request mover, ${hourKey(from)}:00Z to ${hourKey(to)}:00Z (${days} day${days === 1 ? '' : 's'})`,
    `Mover passes: ${passes}, in ${hours.length} of ${span} hours`,
    busiest
      ? `GitHub requests: ${requests}, ${(requests / span).toFixed(1)} an hour (${percent(requests / span, HOURLY_QUOTA)} of the ${HOURLY_QUOTA} an hour); at most ${busiest[1].requests} in ${busiest[0]}:00Z (${percent(busiest[1].requests, HOURLY_QUOTA)})`
      : 'GitHub requests: no pass recorded',
    `Mover actions: ${actionTotal} (${counted(actions)})`,
    `Lead messages: ${messages.length}, ${(messages.length / days).toFixed(1)} a day (watch ${via.get('watch') ?? 0}, crewmill send ${via.get('send') ?? 0})`,
    `Lead messages by UTC day (the first and last can be partial): ${[...perDay].map(([day, count]) => `${day} ${count}`).join(', ')}`,
    `Lead message lines by kind: ${counted(kinds)}`,
  ];
  return lines.join('\n') + '\n';
}
