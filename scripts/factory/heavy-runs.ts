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
import { isId } from './release-ci.ts';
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

export interface Ledger {
  redUntil?: number;
  fixRunAt?: number;
  fixHold?: FixHold;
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

export const FIX_WINDOW = 12 * 3600000;
export interface FixHold {
  until: number;
  pulls: number[];
  reason: string;
  landed?: boolean;
  released?: boolean;
}
const isTime = (n: unknown, ahead = 0): n is number =>
  typeof n === 'number' &&
  Number.isSafeInteger(n) &&
  n > 0 &&
  n <= Date.now() + SKEW_MS + ahead;
export function validHold(h: FixHold) {
  const { until, pulls, reason } = h;
  if (!isTime(until, FIX_WINDOW) || until <= FIX_WINDOW) return false;
  if (
    typeof reason !== 'string' ||
    !reason.trim() ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason)
  )
    return false;
  if (
    !Array.isArray(pulls) ||
    !pulls.length ||
    pulls.length > 10 ||
    new Set(pulls).size !== pulls.length
  )
    return false;
  return (
    pulls.every(isId) &&
    [h.landed, h.released].every(
      (value) => value === undefined || typeof value === 'boolean',
    )
  );
}
function read(path: string, bad: () => void = () => {}): Ledger {
  if (!existsSync(path)) return { dispatched: {}, waiting: {} };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<
      string,
      unknown
    >;
    const hold = raw.fixHold as FixHold | undefined;
    const ledger: Ledger = {
      dispatched: times(raw.dispatched),
      waiting: times(raw.waiting),
    };
    if (hold !== undefined) {
      if (hold && validHold(hold)) ledger.fixHold = hold;
      else bad();
    }
    if (isTime(raw.fixRunAt)) ledger.fixRunAt = raw.fixRunAt;
    if (isTime(raw.redUntil, LISTING_LAG_MS)) ledger.redUntil = raw.redUntil;
    return ledger;
  } catch {
    bad();
    // An unreadable record holds nothing back; the run list still does.
    return { dispatched: {}, waiting: {} };
  }
}

/** Whether a recorded time is within `window` before `now`, or at most `SKEW_MS` after it. */
const recent = (at: number | undefined, now: number, window: number) =>
  at !== undefined && now - at < window && at - now <= SKEW_MS;

// Status can cover a registered project before its home has been created.
export function fixState(root: string): Ledger {
  if (!existsSync(join(root, FILE))) return { dispatched: {}, waiting: {} };
  return withHeavyRuns(root, (heavy) => heavy.record);
}
export interface HeavyRuns {
  readonly record: Ledger;
  /** A new base run or a confirmed dispatch consumes the current wait. */
  replaced(created: number): void;
  /** Why a run of this kind must wait for the other's dispatch or wait, or null. */
  hold(kind: HeavyKind, now: number): string | null;
  /** Reserve before dispatch, credit the replacement only after confirmation. */
  dispatched(kind: HeavyKind, now: number, confirmed?: boolean): void;
  confirmed(kind: HeavyKind, now: number): void;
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
      let changed = false;
      const ledger = read(path, () => {
        if (!changed)
          process.stderr.write(
            'ACTION main-safety: damaged heavy-runs.json, ignoring invalid hold.\n',
          );
        changed = true;
      });
      const before = JSON.stringify(ledger);
      const heavy: HeavyRuns = {
        record: ledger,
        replaced(at) {
          if (!ledger.fixHold || at < ledger.fixHold.until - FIX_WINDOW) return;
          ledger.fixRunAt = at;
          delete ledger.fixHold;
        },
        hold(kind, now) {
          const fix = ledger.fixHold;
          if (fix && !fix.released && fix.until > now)
            return 'lead hold for fixes';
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

        confirmed(kind, now) {
          if (ledger.dispatched[kind] === now) heavy.replaced(now);
        },
        dispatched(kind, now, confirmed = true) {
          if (confirmed && ledger.fixHold) heavy.replaced(now);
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
      if (changed || JSON.stringify(ledger) !== before) {
        writeFileSync(path + '.new', JSON.stringify(ledger), { mode: 0o600 });
        renameSync(path + '.new', path);
      }
      return result;
    },
    { timeoutMs: LOCK_WAIT_MS },
  );
}
