// Where each quota account is heading : its
// burn over the last 6 and 24 hours and its projected use at the weekly reset,
// with and without one more session of a role, from the usage history the
// collect tick keeps (usage.ts). On 2026-12-16 Codex stood at 47% of its week
// with five days to go while routing only asked "is it under its pace line?",
// so starts flapped back to it each time it dipped under.
//
// It works from the accounts' own readings, not from counts of the factory's
// sessions, because the owner also uses some accounts outside the factory. A
// value the history cannot support is null (unknown), never zero.
import { seatOf, USAGE_POLICY } from './project.ts';
import { routingSettings } from './project-operations.ts';
import {
  HISTORY_KEEP_MS,
  type HistoryEntry,
  type Reading,
  type UsageReadings,
} from './usage.ts';

const HOUR = 60 * 60_000;
const WEEK = 7 * 24 * HOUR;
/** Readings whose resets are this close are of the same weekly window (Paseo's resets jitter by under a second). */
const SAME_WINDOW_MS = 10 * 60_000;
/** A burn needs this much time behind it. */
const MIN_SPAN_MS = HOUR;
/** Two polls further apart than this teach nothing about a session-hour. */
const MAX_STEP_MS = 30 * 60_000;
/** Session-hours of history before a per-session-hour cost is trusted. */
const MIN_SESSION_HOURS = 10;
/** Ended sessions of a role before its usual length is trusted. */
const MIN_ENDED_SESSIONS = 3;

/** How old the latest reading may be before the account counts as unknown. */
export const staleAfterMs = () =>
  Math.max(30 * 60_000, 4 * USAGE_POLICY.pollMs);

/** One more session of a role on an account: its usual length, its cost and where it leaves the account at reset. */
export interface RoleCost {
  role: string;
  /** The role's usual session length in hours, from the factory's own ended sessions. */
  hours: number | null;
  /** Percentage points of the week one more session is expected to use. */
  pct: number | null;
  /** The projected use at reset with that session. */
  projectedPct: number | null;
}

export interface AccountProjection {
  account: string;
  /** The latest weekly reading, when it is fresh. */
  weekly: Reading | null;
  /** Why the weekly figures are unknown, when they are. */
  unknown: string | null;
  /** The share of the weekly window gone at `now`: an even burn's use. */
  evenPacePct: number | null;
  /** The routing pace line: the weekly limit, or even pace plus the margin when it is lower. */
  paceLinePct: number | null;
  /** Percentage points an hour over the last 6 and 24 hours, or since the reset when the window is younger. */
  burn6h: number | null;
  burn24h: number | null;
  /** The use expected at the reset if the account keeps burning as over the last 24 hours (or since the reset, when the history is thinner). */
  projectedPct: number | null;
  /** Percentage points one factory session-hour uses on this account, learned from the history. */
  perSessionHourPct: number | null;
  /** The factory sessions live on the account at the latest fresh poll, by role, standing seats left out; null when unknown. */
  sessions: Record<string, number> | null;
  roles: RoleCost[];
}

interface Point {
  at: number;
  used: number;
}

const sameWindow = (a: Reading, resetsAt: string) =>
  Math.abs(Date.parse(a.resetsAt) - Date.parse(resetsAt)) <= SAME_WINDOW_MS;

/** Every weekly reading of the account in the history and the current snapshot, oldest first, one per read time. */
function weeklyReadings(
  history: readonly HistoryEntry[],
  current: UsageReadings,
  account: string,
  now: Date,
): Reading[] {
  const byTime = new Map<string, Reading>();
  for (const one of [...history.flatMap((entry) => entry.readings), ...current])
    if (
      one.account === account &&
      one.window === 'weekly' &&
      Date.parse(one.observedAt) <= now.getTime()
    )
      byTime.set(one.observedAt, one);
  return [...byTime.values()].sort((a, b) =>
    a.observedAt.localeCompare(b.observedAt),
  );
}

/** The use at `at`, on the straight line between the readings around it. */
function useAt(points: readonly Point[], at: number): number {
  let before = points[0]!;
  for (const point of points) {
    if (point.at > at) {
      const span = point.at - before.at;
      return span <= 0
        ? point.used
        : before.used + ((point.used - before.used) * (at - before.at)) / span;
    }
    before = point;
  }
  return before.used;
}

/**
 * Percentage points an hour over the `lookback` before the latest reading.
 * The window's start counts as a reading of 0%. Unknown when the readings
 * around the lookback's start are further apart than a quarter of it, or less
 * than an hour of the window lies behind the latest reading.
 */
function burnOver(
  points: readonly Point[],
  start: number,
  lookback: number,
): number | null {
  const last = points.at(-1)!;
  const from = Math.max(last.at - lookback, start);
  if (last.at - from < MIN_SPAN_MS) return null;
  if (from > start) {
    const after = points.findIndex((point) => point.at > from);
    const before = points[after - 1]!;
    if (points[after]!.at - before.at > lookback / 4) return null;
  }
  return Math.max(
    0,
    (last.used - useAt(points, from)) / ((last.at - from) / HOUR),
  );
}

/**
 * Percentage points per factory session-hour on the account: the use between
 * consecutive polls of the same window, over the sessions live across them.
 * Polls with no factory session on the account are left out, so the owner's
 * own use then is not charged to the factory; use beside the factory's
 * sessions still is, which errs high. The listed sessions are the
 * installation's builder and review sessions, without its standing seats
 * (capacity.ts, factorySessions): a desk open all week and mostly idle would
 * add its hours to every poll and make one more builder session look cheaper.
 * A standing seat's use while builders work is charged to them, which also
 * errs high.
 */
function perSessionHour(
  history: readonly HistoryEntry[],
  account: string,
): number | null {
  let used = 0;
  let sessionHours = 0;
  let previous: { at: number; reading: Reading; live: number } | null = null;
  for (const entry of history) {
    const reading = entry.readings.find(
      (one) => one.account === account && one.window === 'weekly',
    );
    if (!reading || !entry.sessions) continue;
    const live = Object.values(entry.sessions[account] ?? {}).reduce(
      (sum, ids) => sum + ids.length,
      0,
    );
    const at = Date.parse(reading.observedAt);
    if (
      previous &&
      at > previous.at &&
      at - previous.at <= MAX_STEP_MS &&
      sameWindow(reading, previous.reading.resetsAt) &&
      (live > 0 || previous.live > 0)
    ) {
      used += Math.max(0, reading.usedPct - previous.reading.usedPct);
      sessionHours +=
        ((live + previous.live) / 2) * ((at - previous.at) / HOUR);
    }
    previous = { at, reading, live };
  }
  return sessionHours >= MIN_SESSION_HOURS ? used / sessionHours : null;
}

/**
 * Each role's usual session length in hours, by seat: the mean time ended
 * sessions were seen live. Sessions live at the first or the latest listing
 * are left out, since their start or end is not known.
 */
function sessionHours(history: readonly HistoryEntry[]): Map<string, number> {
  const listed = history.filter((entry) => entry.sessions);
  const seen = new Map<string, { role: string; first: number; last: number }>();
  listed.forEach((entry, index) => {
    for (const roles of Object.values(entry.sessions!))
      for (const [role, ids] of Object.entries(roles))
        for (const id of ids) {
          const one = seen.get(id);
          if (one) one.last = index;
          else seen.set(id, { role: seatOf(role), first: index, last: index });
        }
  });
  const lengths = new Map<string, number[]>();
  for (const { role, first, last } of seen.values()) {
    if (first === 0 || last === listed.length - 1) continue;
    const hours =
      (Date.parse(listed[last]!.at) - Date.parse(listed[first]!.at)) / HOUR;
    lengths.set(role, [...(lengths.get(role) ?? []), hours]);
  }
  return new Map(
    [...lengths]
      .filter(([, hours]) => hours.length >= MIN_ENDED_SESSIONS)
      .map(([role, hours]) => [
        role,
        hours.reduce((sum, one) => sum + one, 0) / hours.length,
      ]),
  );
}

/** The live factory sessions on the account at the latest poll, when that poll is fresh and listed them. */
function liveSessions(
  history: readonly HistoryEntry[],
  account: string,
  now: Date,
): Record<string, number> | null {
  const latest = history.at(-1);
  if (
    !latest?.sessions ||
    now.getTime() - Date.parse(latest.at) > staleAfterMs()
  )
    return null;
  return Object.fromEntries(
    Object.entries(latest.sessions[account] ?? {})
      .map(([role, ids]) => [role, ids.length] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

/**
 * Where each account stands and is heading at `now`. `roles` names, per
 * account, the roles whose routes can start on it, for the cost of one more
 * session. `paced` says whether the account's week is paced (an expiring
 * subscription's is not).
 */
export function projectUsage(
  history: readonly HistoryEntry[],
  current: UsageReadings,
  now: Date,
  accounts: readonly {
    account: string;
    roles: readonly string[];
    paced: boolean;
  }[],
): AccountProjection[] {
  const lengths = sessionHours(history);
  return accounts.map(({ account, roles, paced }) => {
    const rate = perSessionHour(history, account);
    const base = {
      account,
      perSessionHourPct: rate,
      sessions: liveSessions(history, account, now),
    };
    const unknownRoles = roles.map((role) => ({
      role,
      hours: lengths.get(seatOf(role)) ?? null,
      pct: null,
      projectedPct: null,
    }));
    const unknown = (why: string): AccountProjection => ({
      ...base,
      weekly: null,
      unknown: why,
      evenPacePct: null,
      paceLinePct: null,
      burn6h: null,
      burn24h: null,
      projectedPct: null,
      roles: unknownRoles,
    });
    const readings = weeklyReadings(history, current, account, now);
    const latest = readings.at(-1);
    if (!latest || Date.parse(latest.resetsAt) <= now.getTime())
      return unknown('no weekly reading');
    if (now.getTime() - Date.parse(latest.observedAt) > staleAfterMs())
      return unknown(`stale: last read ${latest.observedAt}`);

    const reset = Date.parse(latest.resetsAt);
    const start = reset - WEEK;
    const points: Point[] = [
      { at: start, used: 0 },
      ...readings
        .filter((one) => sameWindow(one, latest.resetsAt))
        .map((one) => ({ at: Date.parse(one.observedAt), used: one.usedPct }))
        .filter((one) => one.at >= start),
    ];
    const lastAt = points.at(-1)!.at;
    const burn6h = burnOver(points, start, 6 * HOUR);
    const burn24h = burnOver(points, start, 24 * HOUR);
    const sinceReset =
      lastAt - start >= MIN_SPAN_MS
        ? latest.usedPct / ((lastAt - start) / HOUR)
        : null;
    const burn = burn24h ?? sinceReset;
    const left = Math.max(0, (reset - lastAt) / HOUR);
    const projectedPct = burn === null ? null : latest.usedPct + burn * left;
    const evenPacePct = Math.min(
      100,
      Math.max(0, (100 * (now.getTime() - start)) / WEEK),
    );
    const target = routingSettings(USAGE_POLICY).targetPct;
    const paceLinePct = paced
      ? Math.min(target, evenPacePct + USAGE_POLICY.weeklyPaceMarginPct)
      : target;
    const hoursLeft = Math.max(0, (reset - now.getTime()) / HOUR);
    return {
      ...base,
      weekly: latest,
      unknown: null,
      evenPacePct,
      paceLinePct,
      burn6h,
      burn24h,
      projectedPct,
      roles: unknownRoles.map((one) => {
        const pct =
          rate === null || one.hours === null
            ? null
            : rate * Math.min(one.hours, hoursLeft);
        return {
          ...one,
          pct,
          projectedPct:
            pct === null || projectedPct === null ? null : projectedPct + pct,
        };
      }),
    };
  });
}

const percent = (value: number) => `${Math.round(value)}%`;
const known = (value: number | null, text: (value: number) => string) =>
  value === null ? 'unknown' : text(value);
const burnText = (value: number | null) =>
  known(value, (rate) => `${Number(rate.toFixed(2))}%/h`);

/** Replay the last forecast before the final day without using later readings. */
export function resetErrors(
  history: readonly HistoryEntry[],
  current: UsageReadings,
  account: string,
  now: Date,
): string[] {
  const readings = weeklyReadings(history, current, account, now).filter(
    (one) =>
      Number.isFinite(Date.parse(one.resetsAt)) &&
      Number.isFinite(Date.parse(one.observedAt)) &&
      Number.isFinite(one.usedPct),
  );
  const retainedFrom = now.getTime() - HISTORY_KEEP_MS;
  const lines: string[] = [];
  for (let end = 0; end < readings.length; end++) {
    const final = readings[end]!;
    const reset = Date.parse(final.resetsAt);
    if (
      reset > now.getTime() ||
      reset - 48 * HOUR <= retainedFrom ||
      readings.slice(end + 1).some((one) => sameWindow(one, final.resetsAt))
    )
      continue;
    const cutoff = reset - 24 * HOUR;
    const sample = readings
      .slice(0, end)
      .reverse()
      .find(
        (one) =>
          sameWindow(one, final.resetsAt) &&
          Date.parse(one.observedAt) <= cutoff,
      );
    // Allow six hours for the interpolation point before the 24-hour burn span.
    if (
      sample &&
      reset - WEEK <= retainedFrom &&
      Date.parse(sample.observedAt) - 30 * HOUR <= retainedFrom
    )
      continue;
    const forecast = sample
      ? projectUsage([], readings.slice(0, end), new Date(sample.observedAt), [
          { account, roles: [], paced: true },
        ])[0]?.projectedPct
      : null;
    const error =
      forecast == null || Date.parse(final.observedAt) <= cutoff
        ? 'unknown'
        : Number((forecast - final.usedPct).toFixed(2)) + ' pp';
    lines.push(
      `    reset ${final.resetsAt} forecast error (forecast minus last observed use at ${final.observedAt}): ${error}`,
    );
  }
  return lines;
}

/** The lines `crewmill capacity` prints under an account. */
export function projectionLines(
  projection: AccountProjection,
  target = routingSettings(USAGE_POLICY).targetPct,
): string[] {
  const { sessions } = projection;
  const count =
    sessions && Object.values(sessions).reduce((sum, one) => sum + one, 0);
  const sessionText =
    count === null
      ? 'open working sessions unknown'
      : `${count} open working session${count === 1 ? '' : 's'} (running or idle, standing seats not counted)`;
  const perHour = `cost per session-hour ${known(projection.perSessionHourPct, (rate) => `${Number(rate.toFixed(3))}%`)}`;
  if (projection.unknown)
    return [
      `    weekly unknown (${projection.unknown}) | ${sessionText} | ${perHour}`,
    ];
  const over =
    projection.projectedPct !== null && projection.projectedPct > target
      ? ` (over ${target}%)`
      : '';
  const lines = [
    `    weekly ${Number(projection.weekly!.usedPct.toFixed(2))}% used, pace line ${percent(projection.paceLinePct!)} (even pace ${percent(projection.evenPacePct!)}), burn ${burnText(projection.burn6h)} over 6 h and ${burnText(projection.burn24h)} over 24 h, projected ${known(projection.projectedPct, percent)} at reset${over} | ${sessionText} | ${perHour}`,
  ];
  if (!projection.roles.length) return lines;
  const costs: string[] = [];
  const unknown: string[] = [];
  for (const { role, hours, pct, projectedPct } of projection.roles) {
    if (pct === null || hours === null || projectedPct === null)
      unknown.push(role);
    else
      costs.push(
        `${role} +${Number(pct.toFixed(1))}% over ${Number(hours.toFixed(1))} h, ${percent(projectedPct)}`,
      );
  }
  if (!costs.length)
    lines.push('    one more session at reset: unknown for every role');
  else
    lines.push(
      `    one more session at reset: ${costs.join(', ')}${unknown.length ? `; unknown for ${unknown.join(', ')}` : ''}`,
    );
  return lines;
}
