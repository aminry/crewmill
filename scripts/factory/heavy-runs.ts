// The heavy full runs the factory itself dispatches on a project's base: the
// nightly (`crewmill nightly`) and the main CI safety net (the routed watch).
// They run in different jobs under different locks, and GitHub lists a
// dispatched run only some time after `gh workflow run` returns, so neither
// can rely on the run list alone to see the other's fresh dispatch. This file
// in the factory home, read and written under its own lock, is what each one
// records its dispatch in and checks before its own. The safety net goes
// before the nightly: while a due safety net waits on a hold, the nightly
// waits for it, so when both unblock together the safety net starts first.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';

export type HeavyKind = 'nightly' | 'safety-net';

/** How long a dispatch counts as in flight before GitHub may list it. */
export const LISTING_LAG_MS = 30 * 60_000;
/** How long a due safety net's wait keeps the nightly back after it was last seen. */
export const WAITING_MS = 15 * 60_000;

/**
 * How far a record may lie ahead of a caller's clock and still count: a caller
 * reads its time before slow GitHub and git reads, so a concurrent one may have
 * recorded a later time, and the clock may step back a little. A record further
 * ahead is taken as corrupt and holds nothing.
 */
export const SKEW_MS = 10 * 60_000;

const FILE = 'heavy-runs.json';
const LOCK = 'heavy-runs.lock';
const LOCK_WAIT_MS = 30_000;

interface Ledger {
  fixRunAt?: number;
  fixHold?: { id: number; until: number; pulls: number[]; issues?: number[] };
  dispatched: Partial<Record<HeavyKind, number>>;
  waiting: Partial<Record<HeavyKind, number>>;
}

const NAME: Record<HeavyKind, string> = {
  nightly: 'nightly full CI',
  'safety-net': 'main CI safety net',
};

function times(value: unknown): Partial<Record<HeavyKind, number>> {
  const out: Partial<Record<HeavyKind, number>> = {};
  if (typeof value !== 'object' || value === null) return out;
  for (const kind of ['nightly', 'safety-net'] as const) {
    const at = (value as Record<string, unknown>)[kind];
    if (typeof at === 'number' && Number.isFinite(at)) out[kind] = at;
  }
  return out;
}

function parseFixHold(raw: unknown) {
  if (!raw || typeof raw !== 'object') return;
  const value = raw as Partial<FixHold>;
  const id = (number: unknown) =>
    Number.isSafeInteger(number) && Number(number) > 0;
  if (
    id(value.id) &&
    typeof value.until === 'number' &&
    Number.isSafeInteger(value.until) &&
    Array.isArray(value.pulls) &&
    value.pulls.length &&
    value.pulls.every(id) &&
    (value.issues === undefined ||
      (Array.isArray(value.issues) && value.issues.every(id)))
  )
    return value as FixHold;
}

function read(path: string): Ledger {
  if (!existsSync(path)) return { dispatched: {}, waiting: {} };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<
      string,
      unknown
    >;
    return {
      dispatched: times(raw.dispatched),
      waiting: times(raw.waiting),
      fixHold: parseFixHold(raw.fixHold),
      fixRunAt:
        typeof raw.fixRunAt === 'number' && Number.isSafeInteger(raw.fixRunAt)
          ? raw.fixRunAt
          : undefined,
    };
  } catch {
    // An unreadable record holds nothing back; the run list still does.
    return { dispatched: {}, waiting: {} };
  }
}

/** Whether a recorded time is within `window` before `now`, or at most `SKEW_MS` after it. */
const recent = (at: number | undefined, now: number, window: number) =>
  at !== undefined && now - at < window && at - now <= SKEW_MS;

export type FixHold = NonNullable<Ledger['fixHold']>;

export function pendingFixes(root: string) {
  return read(join(root, FILE)).fixHold;
}

// A safety net that releases the hold may finish before today's nightly
// first polls. Its replacement still counts once the listing lag has elapsed.
export function fixRunAt(root: string) {
  return read(join(root, FILE)).fixRunAt;
}

export interface HeavyRuns {
  fixes(hold: FixHold | undefined): void;
  /** A newer full run on the base has appeared in Actions. */
  observed(red: number, created: number): void;
  /** Why a run of this kind must wait for the other's dispatch or wait, or null. */
  hold(kind: HeavyKind, now: number): string | null;
  /** Record that this kind was dispatched now. */
  dispatched(kind: HeavyKind, now: number): void;
  /** Consume a pending replacement only after GitHub accepts the reserved dispatch. */
  confirmed(kind: HeavyKind, now: number): void;
  /** A reservation covers listing lag even when a dispatch times out. */
  reserved(kind: HeavyKind, now: number): void;
  /** Record that a due run of this kind is waiting on a hold now. */
  waiting(kind: HeavyKind, now: number): void;
}

/** Run `body` with the record locked, and write back what it recorded. */
export function withHeavyRuns<T>(
  root: string,
  body: (heavy: HeavyRuns) => T,
): T {
  return withLock(
    join(root, LOCK),
    () => {
      const path = join(root, FILE);
      const ledger = read(path);
      let changed = false;
      const heavy: HeavyRuns = {
        fixes(hold) {
          if (!hold && !ledger.fixHold) return;
          ledger.fixHold = hold;
          changed = true;
        },
        hold(kind, now) {
          const other: HeavyKind =
            kind === 'nightly' ? 'safety-net' : 'nightly';
          const sent = ledger.dispatched[other];
          if (recent(sent, now, LISTING_LAG_MS))
            return `${NAME[other]} was dispatched at ${new Date(sent!).toISOString()}`;
          if (
            kind === 'nightly' &&
            recent(ledger.waiting['safety-net'], now, WAITING_MS)
          )
            return 'a due main CI safety net waits to go first';
          return null;
        },
        dispatched(kind, now) {
          heavy.reserved(kind, now);
          heavy.confirmed(kind, now);
        },
        confirmed(kind, now) {
          if (ledger.dispatched[kind] === now && ledger.fixHold)
            heavy.observed(ledger.fixHold.id, now);
        },
        observed(red, now) {
          if (ledger.fixHold?.id === red) {
            changed = true;
            ledger.fixRunAt = now;
            delete ledger.fixHold;
          }
        },
        reserved(kind, now) {
          ledger.dispatched[kind] = now;
          delete ledger.waiting[kind];
          changed = true;
        },
        waiting(kind, now) {
          ledger.waiting[kind] = now;
          changed = true;
        },
      };
      const result = body(heavy);
      if (changed) {
        writeFileSync(path + '.new', JSON.stringify(ledger), { mode: 0o600 });
        renameSync(path + '.new', path);
      }
      return result;
    },
    { timeoutMs: LOCK_WAIT_MS },
  );
}
