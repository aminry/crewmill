// The capacity router's plumbing (product issue 3403): which provider
// account has room. The router that picks a role's entry from it is in
// router.ts (product issue 4865). On 2026-12-08 every Claude session sat at its limit from 10:48Z until a
// person woke them, while the other accounts had room.
//
// An account is limited until the reset its sessions' limit errors name
// (limit-resume.ts reads the wordings from Paseo's records). The factory keeps
// what it has seen in `capacity.json` in the factory home, so a limit stays
// known after the session that reported it is woken or archived; a limit is
// dropped once its reset has passed.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import { refuseRealFactoryHome } from './log.ts';
import type { SeenLimit } from './limit-resume.ts';
import { GATES, seatOf, USAGE_POLICY } from './project.ts';
import { accountEndsAt, type FactorySessions } from './usage.ts';

/** One way to run a role's session: the `paseo run` provider, model, thinking and mode. */
export interface Entry {
  provider: string;
  model: string;
  thinking: string;
  mode: string;
}

/** Each role's entries by Paseo role label, in the order they are tried. */
export type Routes = Readonly<Record<string, readonly Entry[]>>;

/** One provider account's usage limit: until when, when it was seen, and the session that reported it (8 characters). */
export interface Limit {
  until: string;
  seen: string;
  session: string;
}

/** The limits, keyed by quota account. */
export type Accounts = Record<string, Limit>;

export const ANTIGRAVITY_CLAUDE = 'antigravity-claude';
export const ANTIGRAVITY_GEMINI = 'antigravity-gemini';
/** The owner's accounts, each printed as limited or free. */
export const KNOWN_ACCOUNTS = [
  'claude',
  'codex',
  ANTIGRAVITY_CLAUDE,
  ANTIGRAVITY_GEMINI,
  'devin',
];

/** The quota account used by a Paseo provider and model. */
export function accountOf(provider: string, model: string | null): string {
  if (provider !== 'antigravity') return provider;
  if (model?.startsWith('claude-')) return ANTIGRAVITY_CLAUDE;
  if (model?.startsWith('gemini-')) return ANTIGRAVITY_GEMINI;
  return provider;
}

/**
 * The factory's live sessions by quota account and role, from `paseo ls
 * --json`: every session with a team and a role label that is not closed,
 * failed or archived, whatever project of the installation it works for,
 * since they all spend the same accounts.
 */
export function factorySessions(listing: unknown): FactorySessions | null {
  if (!Array.isArray(listing)) return null;
  const sessions: FactorySessions = {};
  for (const agent of listing) {
    const { id, provider, status, archivedAt, labels } = (agent ??
      {}) as Record<string, unknown>;
    const { team, role } = (labels ?? {}) as Record<string, unknown>;
    if (
      typeof team !== 'string' ||
      typeof role !== 'string' ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(role) ||
      typeof id !== 'string' ||
      !/^[0-9a-f]{8}/.test(id) ||
      typeof provider !== 'string' ||
      status === 'closed' ||
      status === 'error' ||
      archivedAt
    )
      continue;
    const [vendor, ...model] = provider.split('/');
    const account = accountOf(vendor!, model.join('/') || null);
    if (!ACCOUNT.test(account)) continue;
    ((sessions[account] ??= {})[role] ??= []).push(id.slice(0, 8));
  }
  return sessions;
}

/**
 * A session stuck at its limit with its reset further away than this is
 * replaced from its handover on another account; a nearer reset is the watch
 * job's to resume (limit-resume.ts).
 */
export const REPLACE_GAP_MS = 60 * 60_000;

/** G6 (security) never runs on Codex: the OpenAI cyber filter blocks security reviews. */
const NEVER: Readonly<Record<string, readonly string[]>> = {
  security: ['codex'],
};

/** The entries a role may run on: its list, less any provider it may never have. */
export function entriesOf(label: string, routes: Routes): Entry[] {
  // A seat's second session runs on its seat's routes.
  const own = Object.hasOwn(routes, label) ? label : seatOf(label);
  const list = Object.hasOwn(routes, own) ? routes[own]! : [];
  const never = Object.hasOwn(NEVER, label) ? NEVER[label]! : [];
  return list.filter((entry) => !never.includes(entry.provider));
}

const ACCOUNT = /^[a-z][a-z0-9-]{0,31}$/;
const SHORT = /^[0-9a-f]{8}$/;

export const capacityPath = (root: string) => join(root, 'capacity.json');

/** The limits kept in the factory home; anything that is not one is left out. */
export function readAccounts(root: string): Accounts {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(capacityPath(root), 'utf8'));
  } catch {
    return {};
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const kept: Accounts = {};
  for (const [provider, limit] of Object.entries(body)) {
    const { until, seen, session } = (limit ?? {}) as Record<string, unknown>;
    if (
      ACCOUNT.test(provider) &&
      typeof until === 'string' &&
      Number.isFinite(Date.parse(until)) &&
      typeof seen === 'string' &&
      Number.isFinite(Date.parse(seen)) &&
      typeof session === 'string' &&
      SHORT.test(session)
    )
      kept[provider] = { until, seen, session };
  }
  return kept;
}

/**
 * The limits in force at `now`: the kept ones and those just seen, the latest
 * reset for each account (a weekly limit outlasts a 5-hour one).
 */
export function mergeAccounts(
  kept: Accounts,
  seen: readonly SeenLimit[],
  now: Date,
): Accounts {
  const merged: Accounts = {};
  const add = (provider: string, limit: Limit) => {
    if (Date.parse(limit.until) <= now.getTime()) return;
    const have = merged[provider];
    if (!have || Date.parse(limit.until) > Date.parse(have.until))
      merged[provider] = limit;
  };
  for (const [account, limit] of Object.entries(kept)) {
    // Before the split, Antigravity routes only used Gemini.
    add(account === 'antigravity' ? ANTIGRAVITY_GEMINI : account, limit);
  }
  for (const one of seen)
    if (ACCOUNT.test(one.account))
      add(one.account, {
        until: one.until.toISOString(),
        seen: one.seen.toISOString(),
        session: one.session.slice(0, 8),
      });
  return Object.fromEntries(
    Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** Merge what was just seen into the kept limits and keep the result; the limits in force. */
export function refreshAccounts(
  root: string,
  seen: readonly SeenLimit[],
  now: Date,
): Accounts {
  refuseRealFactoryHome(root);
  // The projects of an installation share this file: one reads, merges and
  // replaces it at a time, or a limit another one just recorded is lost.
  return withLock(join(root, 'capacity.lock'), () => {
    const kept = readAccounts(root);
    const merged = mergeAccounts(kept, seen, now);
    if (JSON.stringify(merged) !== JSON.stringify(kept)) {
      const path = capacityPath(root);
      const temp = `${path}.${process.pid}.tmp`;
      try {
        writeFileSync(temp, `${JSON.stringify(merged, null, 2)}\n`, {
          mode: 0o600,
        });
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
    }
    return merged;
  });
}

/** Until when an account is limited at `now`, or null when it has room. */
export function limitedUntil(
  accounts: Accounts,
  provider: string,
  now: Date,
): string | null {
  const limit = Object.hasOwn(accounts, provider)
    ? accounts[provider]
    : undefined;
  return limit && Date.parse(limit.until) > now.getTime() ? limit.until : null;
}

/** Review roles remain active when the per-review runner replaces their seats. */
export function inactiveCapacityRoles(
  stopped: ReadonlySet<string>,
  reviewRunnerEnabled: boolean,
): ReadonlySet<string> {
  return reviewRunnerEnabled
    ? new Set(
        [...stopped].filter((role) => !GATES.some((gate) => gate === role)),
      )
    : stopped;
}

/** When the account's subscription ended, if it has. */
export function expiredAt(account: string, now: Date): string | undefined {
  const endsAt = accountEndsAt(account);
  return endsAt && Date.parse(endsAt) <= now.getTime() ? endsAt : undefined;
}

/** A subscription or reservation can forbid a new start regardless of quota. */
export function accountExclusion(
  account: string,
  role: string,
  now: Date,
  inactiveRoles?: ReadonlySet<string>,
): string | null {
  const ended = expiredAt(account, now);
  if (ended) return 'subscription ended at ' + ended;
  const reserved = USAGE_POLICY.reserved;
  if (!reserved || !Object.hasOwn(reserved, account)) return null;
  const roles = reserved[account]!;
  if (roles.includes(seatOf(role))) return null;
  const active = roles.filter((label) => !inactiveRoles?.has(label));
  return active.length ? 'reserved for ' + active.join(', ') : null;
}

/** `provider/model (thinking t, mode m)`. */
export const entryText = (entry: Entry) =>
  `${entry.provider}/${entry.model} (thinking ${entry.thinking}, mode ${entry.mode})`;
