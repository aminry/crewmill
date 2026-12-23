import {
  appendFileSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { refuseRealFactoryHome } from './log.ts';
import { USAGE_POLICY } from './project.ts';
import type { Runner } from './runner.ts';

export const USAGE_ACCOUNTS = [
  'claude',
  'codex',
  'antigravity-gemini',
  'antigravity-claude',
] as const;
type Account = (typeof USAGE_ACCOUNTS)[number];
type Window = '5-hour' | 'weekly';

/** One quota window's reading: how much of it was used, when it resets and when it was read. */
export interface Reading {
  account: Account;
  window: Window;
  usedPct: number;
  resetsAt: string;
  observedAt: string;
}

interface UsageState {
  checkedAt: string | null;
  readings: Reading[];
  notified: Partial<Record<Account, string>>;
}

const FIVE_HOURS = 5 * 60 * 60;
const WEEK = 7 * 24 * 60 * 60;
/** How long the usage history keeps a poll: a whole weekly window and a day. */
export const HISTORY_KEEP_MS = 8 * 24 * 60 * 60_000;
const accountWindows = {
  session: '5-hour',
  five_hour: '5-hour',
  weekly: 'weekly',
} as const;
const antigravityWindows = {
  'gemini-5h': ['antigravity-gemini', '5-hour'],
  'gemini-weekly': ['antigravity-gemini', 'weekly'],
  '3p-5h': ['antigravity-claude', '5-hour'],
  '3p-weekly': ['antigravity-claude', 'weekly'],
} as const;

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function timestamp(value: unknown): string | null {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function parseReading(value: unknown): Reading | null {
  const { account, window, usedPct, resetsAt, observedAt } = asRecord(value);
  const reset = timestamp(resetsAt);
  const observed = timestamp(observedAt);
  const known = USAGE_ACCOUNTS.find((name) => name === account);
  if (
    !known ||
    (window !== '5-hour' && window !== 'weekly') ||
    typeof usedPct !== 'number' ||
    !Number.isFinite(usedPct) ||
    usedPct < 0 ||
    usedPct > 100 ||
    !reset ||
    !observed ||
    reset <= observed ||
    Date.parse(reset) - Date.parse(observed) >
      ((window === 'weekly' ? WEEK : FIVE_HOURS) + 60) * 1000
  )
    return null;
  return {
    account: known,
    window,
    usedPct,
    resetsAt: reset,
    observedAt: observed,
  };
}

/** Only the quota fields for the accounts and windows the factory routes. */
export function parseUsageReports(value: unknown): Reading[] {
  if (!Array.isArray(value)) return [];
  const readings: Reading[] = [];
  for (const item of value) {
    const { sourceId, successfulAt, report } = asRecord(item);
    const { status, windows } = asRecord(report);
    if (status !== 'available' || !Array.isArray(windows)) continue;
    for (const rawWindow of windows) {
      const { id, usedPct, resetsAt, durationSeconds } = asRecord(rawWindow);
      if (typeof id !== 'string') continue;
      let account: Account;
      let window: Window;
      if (sourceId === 'antigravity' && Object.hasOwn(antigravityWindows, id)) {
        [account, window] =
          antigravityWindows[id as keyof typeof antigravityWindows];
      } else if (
        (sourceId === 'claude' || sourceId === 'codex') &&
        Object.hasOwn(accountWindows, id)
      ) {
        account = sourceId;
        window = accountWindows[id as keyof typeof accountWindows];
      } else {
        continue;
      }
      if (durationSeconds !== (window === 'weekly' ? WEEK : FIVE_HOURS))
        continue;
      const reading = parseReading({
        account,
        window,
        usedPct,
        resetsAt,
        observedAt: successfulAt,
      });
      if (reading) readings.push(reading);
    }
  }
  return readings;
}

const usagePath = (root: string) => join(root, 'subscription-usage.json');

function readState(root: string): UsageState {
  const empty: UsageState = { checkedAt: null, readings: [], notified: {} };
  try {
    const { checkedAt, readings, notified } = asRecord(
      JSON.parse(readFileSync(usagePath(root), 'utf8')),
    );
    return {
      checkedAt: timestamp(checkedAt),
      readings: Array.isArray(readings)
        ? readings.map(parseReading).filter((reading) => reading !== null)
        : [],
      notified: Object.fromEntries(
        USAGE_ACCOUNTS.flatMap((account) => {
          const reset = timestamp(asRecord(notified)[account]);
          return reset ? [[account, reset]] : [];
        }),
      ),
    };
  } catch {
    return empty;
  }
}

function active(readings: readonly Reading[], now: Date): Reading[] {
  const at = now.toISOString();
  return readings.filter((one) => one.observedAt <= at && one.resetsAt > at);
}

export type UsageReadings = readonly Reading[];

export function readUsage(root: string, now: Date): UsageReadings {
  return active(readState(root).readings, now);
}

export function accountEndsAt(account: string): string | undefined {
  return USAGE_POLICY.accounts?.[account]?.endsAt;
}

function mergeReadings(
  kept: UsageReadings,
  read: UsageReadings,
  now: Date,
): Reading[] {
  const latest = new Map<string, Reading>();
  for (const one of active([...kept, ...read], now)) {
    const key = `${one.account}/${one.window}`;
    const old = latest.get(key);
    if (!old || one.observedAt > old.observedAt) latest.set(key, one);
  }
  return [...latest.values()];
}

export function usageLimit(
  readings: UsageReadings,
  account: string,
  now: Date,
  /** Percentage points kept free under each limit, for work that can wait. */
  margin = 0,
  /**
   * Whether weekly use over the pace line counts as a limit. The headroom
   * router (router.ts) judges the week by its projection instead, so it asks
   * for the hard limits alone.
   */
  pace = true,
): string | null {
  const endsAt = accountEndsAt(account);
  const paced = pace && (!endsAt || Date.parse(endsAt) <= now.getTime());
  let until: string | null = null;
  for (const one of active(readings, now)) {
    if (one.account !== account) continue;
    const elapsedPct = Math.max(
      0,
      100 * (1 - (Date.parse(one.resetsAt) - now.getTime()) / (WEEK * 1000)),
    );
    const limited =
      one.window === '5-hour'
        ? one.usedPct >= USAGE_POLICY.sessionPct - margin
        : one.usedPct >= USAGE_POLICY.weeklyPct - margin ||
          (paced &&
            one.usedPct >
              elapsedPct + USAGE_POLICY.weeklyPaceMarginPct - margin);
    if (limited && (!until || one.resetsAt > until)) until = one.resetsAt;
  }
  return until;
}

/**
 * Whether any active quota window (5-hour or weekly) of the account has
 * reached 100% current usage (less `margin` percentage points for second
 * sessions). Ignores softer `sessionPct`, `weeklyPct` and pace thresholds so
 * the router refuses an account on readings only when current usage is
 * actually exhausted.
 */
export function usageExhausted(
  readings: UsageReadings,
  account: string,
  now: Date,
  margin = 0,
): string | null {
  const limit = 100 - margin;
  let until: string | null = null;
  for (const one of active(readings, now)) {
    if (one.account !== account) continue;
    if (one.usedPct >= limit && (!until || one.resetsAt > until))
      until = one.resetsAt;
  }
  return until;
}

const percentText = (percent: number) => String(Number(percent.toFixed(2)));

export function usageText(
  readings: UsageReadings,
  account: string,
  now: Date,
): string {
  return active(readings, now)
    .filter((one) => one.account === account)
    .sort((a, b) => a.window.localeCompare(b.window))
    .map(
      (one) =>
        `${one.window} ${percentText(one.usedPct)}% used, resets ${one.resetsAt} (read ${one.observedAt})`,
    )
    .join(' | ');
}

function writeState(root: string, state: UsageState): void {
  const path = usagePath(root);
  const staged = `${path}.${process.pid}.tmp`;
  writeFileSync(staged, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(staged, path);
}

/**
 * The factory's live working sessions on each quota account, by Paseo role
 * label, each named by the first 8 characters of its id: what was open at a
 * poll, running or idle. Only the installation's own
 * teams are listed, and standing seats (the desk, standing gates) are left out
 * (capacity.ts, factorySessions); polls recorded before then list every
 * labelled session.
 */
export type FactorySessions = Record<string, Record<string, string[]>>;

/**
 * One usage poll as the history keeps it: when it ran, the readings it got
 * (none when Paseo's reports were unavailable) and the factory sessions then
 * live, or null when they could not be listed (which is not none).
 */
export interface HistoryEntry {
  at: string;
  readings: Reading[];
  sessions: FactorySessions | null;
}

const historyPath = (root: string) => join(root, 'usage-history.jsonl');
const LABEL = /^[a-z][a-z0-9-]{0,63}$/;
const SHORT_ID = /^[0-9a-f]{8}$/;

function parseSessions(value: unknown): FactorySessions | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return null;
  const sessions: FactorySessions = {};
  for (const [account, roles] of Object.entries(value)) {
    if (!LABEL.test(account)) return null;
    const byRole: Record<string, string[]> = {};
    for (const [role, ids] of Object.entries(asRecord(roles))) {
      if (
        !LABEL.test(role) ||
        !Array.isArray(ids) ||
        !ids.every((id) => typeof id === 'string' && SHORT_ID.test(id))
      )
        return null;
      byRole[role] = ids as string[];
    }
    sessions[account] = byRole;
  }
  return sessions;
}

function parseEntry(line: string): HistoryEntry | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const { at, readings, sessions } = asRecord(value);
  const time = timestamp(at);
  if (!time || !Array.isArray(readings)) return null;
  const parsed = sessions === null ? null : parseSessions(sessions);
  if (sessions !== null && !parsed) return null;
  return {
    at: time,
    readings: readings.map(parseReading).filter((one) => one !== null),
    sessions: parsed,
  };
}

/** How far past the kept window a poll may be before the file is trimmed. */
const TRIM_MS = 60 * 60_000;

const kept = (entry: HistoryEntry, now: Date) =>
  Date.parse(entry.at) > now.getTime() - HISTORY_KEEP_MS &&
  Date.parse(entry.at) <= now.getTime();

/** The file's polls, and whether every line of it is one (the file is whole). */
function readHistoryFile(root: string): {
  entries: HistoryEntry[];
  whole: boolean;
} {
  let text: string;
  try {
    text = readFileSync(historyPath(root), 'utf8');
  } catch {
    return { entries: [], whole: true };
  }
  const lines = text.split('\n').filter((line) => line.trim());
  const entries = lines.map(parseEntry).filter((entry) => entry !== null);
  return {
    entries,
    whole:
      entries.length === lines.length && (!text.length || text.endsWith('\n')),
  };
}

/**
 * The usage polls kept in the factory home, oldest first, within the kept
 * window. A line that is not a poll (a torn write, an edit) is left out.
 */
export function readUsageHistory(root: string, now: Date): HistoryEntry[] {
  return readHistoryFile(root)
    .entries.filter((entry) => kept(entry, now))
    .sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * Add a poll to the history. The file is rewritten instead once a poll is
 * `TRIM_MS` past the kept window, or when a line is not a poll, so a torn last
 * line cannot swallow the next one.
 */
function appendHistory(root: string, entry: HistoryEntry, now: Date): void {
  const path = historyPath(root);
  const line = `${JSON.stringify(entry)}\n`;
  const { entries, whole } = readHistoryFile(root);
  // Old polls are dropped an hour at a time, so a full history is appended
  // to, not rewritten, on most polls. A poll dated after `now` (the clock
  // stepped back) is kept on disk and only left out when read.
  const fresh = entries.filter(
    (one) => Date.parse(one.at) > now.getTime() - HISTORY_KEEP_MS,
  );
  const due = entries.some(
    (one) => Date.parse(one.at) <= now.getTime() - HISTORY_KEEP_MS - TRIM_MS,
  );
  if (whole && !due) {
    appendFileSync(path, line, { mode: 0o600 });
    return;
  }
  const staged = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(
      staged,
      fresh.map((one) => `${JSON.stringify(one)}\n`).join('') + line,
      { mode: 0o600 },
    );
    renameSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}

/** The collect tick owns the quota poll and the once-per-window desk notice. */
export function collectUsage(
  root: string,
  run: Runner,
  now: () => Date,
  tellDesk: (message: string) => boolean,
  out: (message: string) => void,
  /** The factory sessions live now, for the history; null when unreadable. */
  sessions: () => FactorySessions | null = () => null,
): void {
  refuseRealFactoryHome(root);
  withLock(join(root, 'subscription-usage.lock'), () => {
    const state = readState(root);
    const started = now();
    const age = state.checkedAt
      ? started.getTime() - Date.parse(state.checkedAt)
      : Infinity;
    if (age >= 0 && age < USAGE_POLICY.pollMs) return;

    const result = run('paseo', ['usage', 'ls', '--refresh', '--json'], {
      timeoutMs: 15_000,
    });
    const at = now();
    let read: Reading[] = [];
    let value: unknown;
    if (result.code === 0) {
      try {
        value = JSON.parse(result.stdout);
      } catch {
        // Paseo diagnostics can contain account details. Only log a fixed line.
      }
    }
    if (Array.isArray(value)) read = parseUsageReports(value);
    else
      out(
        'subscription usage: keeping readings until their resets because Paseo reports are unavailable',
      );
    state.checkedAt = started.toISOString();
    state.readings = mergeReadings(state.readings, read, at);
    writeState(root, state);
    let live: FactorySessions | null = null;
    try {
      live = parseSessions(sessions());
    } catch {
      // A failed listing is recorded as unknown, never as no sessions.
    }
    try {
      appendHistory(
        root,
        { at: started.toISOString(), readings: read, sessions: live },
        at,
      );
    } catch {
      // The history only informs the projection: the snapshot and the desk
      // notice go on without it.
      out('subscription usage: could not add this poll to the usage history');
    }

    const due = state.readings.filter(
      (one) =>
        one.window === 'weekly' &&
        one.usedPct >= USAGE_POLICY.weeklyPct &&
        (state.notified[one.account] ?? '') <= at.toISOString(),
    );
    if (!due.length) return;
    const message = due
      .map(
        (one) =>
          `USAGE: ${one.account} weekly window is ${percentText(one.usedPct)}% used and resets at ${one.resetsAt}.`,
      )
      .join('\n');
    if (tellDesk(message)) {
      for (const one of due) state.notified[one.account] = one.resetsAt;
      writeState(root, state);
    }
  });
}
