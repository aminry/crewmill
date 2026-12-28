// What the standalone runtime's turns say about tokens and quota
// (docs/plans/easy-setup-and-runtimes.md, "Cost and usage"): the supervisor
// keeps each session's tokens by billing class per UTC day and the account's
// last quota reading in its record, and the factory reads them back here as
// the quota readings routing uses. The cost report prices the tokens
// (tokens.ts) and the limit readers read the refusals (limit-resume.ts).
//
// Nothing here loads a project file or the price table: the supervisor
// imports it.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { accountOf } from '../../model-routes.ts';
import {
  USAGE_ACCOUNT_NAMES,
  type AccountUsage,
  type UsageAccountName,
  type UsageWindowName,
} from '../runtime.ts';
import type { SessionRecord, SessionStore } from './store.ts';

/**
 * One model's tokens by billing class and its cost, as the CLI counts them for
 * the provider session so far (`modelUsage`): like the session's cost, after
 * `--resume` they count every earlier turn too, a stopped one's included.
 */
export interface ModelTotals {
  /** Uncached input. */
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
  /** The CLI's own price of them, at list price, when it reports one. */
  costUsd?: number;
}

/** One quota window as the provider reported it during a turn. */
export interface QuotaWindow {
  window: UsageWindowName;
  /** 0 to 100. */
  usedPct: number;
  resetsAt: string;
}

/** The provider's last word on the account's quota in a turn (Claude Code's `rate_limit_event`). */
export interface QuotaReading {
  /** When the provider said it; the turn's end when the output does not say. */
  observedAt?: string;
  windows: QuotaWindow[];
  /** The provider refused the turn at a usage limit, which resets then when it says. */
  rejected?: { resetsAt?: string };
}

/**
 * How far a reported dollar total may come out under the last one and still
 * be the same total: the totals are float sums, so the same total may come
 * back in other last digits. Only a larger drop is a restart.
 */
export const COST_NOISE_USD = 1e-9;

/** What a reported dollar total grew by since `before`: all of it after a restart. */
export function costGrowth(before: number, total: number): number {
  const grew = total - before;
  return grew >= -COST_NOISE_USD ? Math.max(0, grew) : total;
}

const CLASSES = [
  'input',
  'cacheWrite5m',
  'cacheWrite1h',
  'cacheRead',
  'output',
] as const;

/**
 * What one turn added to the provider session's tokens, by model: the CLI
 * reports the session's totals, so a turn counts what they grew by since the
 * last result, which also counts a stopped turn's (it has no result of its
 * own). A model whose totals went down started again: all of them are new.
 */
export function turnTokens(
  before: Record<string, ModelTotals> | undefined,
  after: Record<string, ModelTotals>,
): Record<string, ModelTotals> {
  const added: Record<string, ModelTotals> = {};
  for (const [model, now] of Object.entries(after)) {
    const was =
      before && Object.hasOwn(before, model) ? before[model] : undefined;
    const restarted =
      !was ||
      CLASSES.some((name) => now[name] < was[name]) ||
      (now.costUsd !== undefined &&
        was.costUsd !== undefined &&
        now.costUsd < was.costUsd - COST_NOISE_USD);
    const base = restarted ? undefined : was;
    const delta: ModelTotals = {
      input: now.input - (base?.input ?? 0),
      cacheWrite5m: now.cacheWrite5m - (base?.cacheWrite5m ?? 0),
      cacheWrite1h: now.cacheWrite1h - (base?.cacheWrite1h ?? 0),
      cacheRead: now.cacheRead - (base?.cacheRead ?? 0),
      output: now.output - (base?.output ?? 0),
    };
    // A cost counts only from a known start: otherwise the price table prices it.
    if (now.costUsd !== undefined && (!base || base.costUsd !== undefined))
      delta.costUsd = Math.max(0, now.costUsd - (base?.costUsd ?? 0));
    if (CLASSES.some((name) => delta[name] > 0) || (delta.costUsd ?? 0) > 0)
      added[model] = delta;
  }
  return added;
}

/** Add one turn's tokens to a day's, by model; a cost stays known only while every part's is. */
export function addTokens(
  into: Record<string, ModelTotals> = {},
  from: Record<string, ModelTotals>,
): Record<string, ModelTotals> {
  const sum: Record<string, ModelTotals> = { ...into };
  for (const [model, add] of Object.entries(from)) {
    const had = Object.hasOwn(sum, model) ? sum[model] : undefined;
    const next: ModelTotals = {
      input: (had?.input ?? 0) + add.input,
      cacheWrite5m: (had?.cacheWrite5m ?? 0) + add.cacheWrite5m,
      cacheWrite1h: (had?.cacheWrite1h ?? 0) + add.cacheWrite1h,
      cacheRead: (had?.cacheRead ?? 0) + add.cacheRead,
      output: (had?.output ?? 0) + add.output,
    };
    if (add.costUsd !== undefined && (!had || had.costUsd !== undefined))
      next.costUsd = (had?.costUsd ?? 0) + add.costUsd;
    sum[model] = next;
  }
  return sum;
}

/** The usage account a session's turns draw on, or null when the factory routes none by that name. */
export function sessionAccount(
  record: Pick<SessionRecord, 'entry'>,
): UsageAccountName | null {
  const account = accountOf(record.entry.provider, record.entry.model ?? null);
  return USAGE_ACCOUNT_NAMES.find((name) => name === account) ?? null;
}

const isTime = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

/** Whether a record's counts for a model are whole: each a count, the cost a price. */
export function wholeTotals(value: unknown): value is ModelTotals {
  if (typeof value !== 'object' || value === null) return false;
  const totals = value as Record<string, unknown>;
  return (
    CLASSES.every(
      (name) =>
        typeof totals[name] === 'number' &&
        Number.isFinite(totals[name]) &&
        totals[name] >= 0,
    ) &&
    (totals.costUsd === undefined ||
      (typeof totals.costUsd === 'number' &&
        Number.isFinite(totals.costUsd) &&
        totals.costUsd >= 0))
  );
}

/** A record older than this holds no reading or limit still in force: a weekly window is the longest. */
export const RECORD_MAX_AGE_MS = 8 * 24 * 60 * 60_000;

/** The records changed within RECORD_MAX_AGE_MS of `now`; one that cannot be read is skipped. */
export function recentRecords(store: SessionStore, now: Date): SessionRecord[] {
  const since = now.getTime() - RECORD_MAX_AGE_MS;
  return store.ids().flatMap((id) => {
    try {
      if (statSync(join(store.root, `${id}.json`)).mtimeMs < since) return [];
      return [store.read(id)];
    } catch {
      return [];
    }
  });
}

/**
 * Each account's quota windows as the newest turn read them: one reading per
 * account and window, from the sessions' records. A window that has reset
 * since it was read is left out, since its use is no longer known.
 */
export function quotaReadings(store: SessionStore, now: Date): AccountUsage[] {
  const newest = new Map<string, AccountUsage>();
  for (const record of recentRecords(store, now)) {
    const account = sessionAccount(record);
    const quota = record.quota;
    if (!account || !quota || !isTime(quota.observedAt)) continue;
    for (const window of Array.isArray(quota.windows) ? quota.windows : []) {
      // A reading the record does not hold whole is no reading.
      if (
        (window?.window !== '5-hour' && window?.window !== 'weekly') ||
        typeof window.usedPct !== 'number' ||
        !(window.usedPct >= 0 && window.usedPct <= 100) ||
        !isTime(window.resetsAt) ||
        Date.parse(window.resetsAt) <= now.getTime()
      )
        continue;
      const key = `${account} ${window.window}`;
      const had = newest.get(key);
      if (had && had.observedAt >= quota.observedAt) continue;
      newest.set(key, {
        account,
        window: window.window,
        usedPct: window.usedPct,
        resetsAt: window.resetsAt,
        host: record.host ?? 'local',
        observedAt: quota.observedAt,
      });
    }
  }
  return [...newest.values()].sort((a, b) =>
    `${a.account} ${a.window}`.localeCompare(`${b.account} ${b.window}`),
  );
}
