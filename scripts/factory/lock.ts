// The event log's writer lock (step1-design.md section 1 and G5's lock points):
// a directory, as scripts/program/heavy.sh uses, because Node has no flock.
//
// - Taking it is one rename of a complete directory (holding `owner`, the pid
//   and its start time) onto the lock's name. rename() refuses a non-empty
//   target, so exactly one writer wins, and a waiter never sees a lock without
//   its owner.
// - A lock is stale only when its pid is gone, or alive with another start
//   time (the pid was reused). A live holder is waited for, up to a deadline,
//   and then the write fails closed: losing an event is better than two
//   writers interleaving.
// - Breaking a stale lock happens under a second lock, the breaker, after
//   reading the owner again, then renames the stale directory to a unique
//   name before removing it. Two waiters that judged the same dead holder
//   cannot both break it, and neither can break the lock the other just took.
//   The breaker itself lives for milliseconds; one left by a process killed
//   inside that window is broken by the same pid test, and only after reading
//   that the directory moved aside is still that dead breaker. What remains
//   is the instant between moving a live breaker aside and putting it back,
//   which needs a breaker to die and three waiters to race inside it.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { noteLock } from './tick-metrics.ts';

export interface Owner {
  pid: number;
  start: string;
}

export interface LockOptions {
  /** How long to wait for a live holder before failing, in milliseconds. */
  timeoutMs?: number;
  /** The start time of a process, or '' when it cannot be read. */
  startOf?: (pid: number) => string;
  /** Whether a process exists. */
  alive?: (pid: number) => boolean;
  /** This process, as the owner it writes. */
  self?: Owner;
}

/** A live holder kept the lock past the deadline: nothing was written. */
export class LockBusyError extends Error {}

/** A process's start time as `ps` prints it, or '' when ps cannot say. */
export function processStart(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let ownStart: string | undefined;
function selfOwner(): Owner {
  ownStart ??= processStart(process.pid);
  return { pid: process.pid, start: ownStart };
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function sleep(ms: number) {
  Atomics.wait(sleeper, 0, 0, ms);
}

let unique = 0;
function uniqueName(path: string, what: string, self: Owner) {
  unique += 1;
  return `${path}.${what}.${self.pid}.${Date.now()}.${unique}.${Math.random().toString(36).slice(2, 8)}`;
}

function readOwner(path: string): Owner | undefined {
  try {
    const owner = JSON.parse(
      readFileSync(join(path, 'owner'), 'utf8'),
    ) as Owner;
    return Number.isInteger(owner.pid) && typeof owner.start === 'string'
      ? owner
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Who holds the lock at `path`, read without taking it: `free` when no lock
 * is there, `unreadable` when one is there with no owner a waiter could read
 * (no writer can take it until it goes), else its owner and whether it still
 * runs, by the test a waiter calls a holder stale with: a pid that is gone,
 * or alive with another start time. A start time ps cannot read counts as
 * running, as a waiter waits for it.
 */
export type LockHolder =
  | { state: 'free' }
  | { state: 'unreadable' }
  | { state: 'held' | 'stale'; owner: Owner };

export function lockHolder(
  path: string,
  options: Pick<LockOptions, 'alive' | 'startOf'> = {},
): LockHolder {
  const alive = options.alive ?? processAlive;
  const startOf = options.startOf ?? processStart;
  const owner = readOwner(path);
  if (!owner)
    return existsSync(path) ? { state: 'unreadable' } : { state: 'free' };
  if (!alive(owner.pid)) return { state: 'stale', owner };
  const now = startOf(owner.pid);
  return {
    state:
      now !== '' && owner.start !== '' && now !== owner.start
        ? 'stale'
        : 'held',
    owner,
  };
}

const same = (a: Owner | undefined, b: Owner | undefined) =>
  !!a && !!b && a.pid === b.pid && a.start === b.start;

/** Take the directory lock at `path` once, or say who holds it. */
function tryTake(path: string, self: Owner): true | Owner | undefined {
  const staged = uniqueName(path, 'new', self);
  mkdirSync(staged, { mode: 0o700 });
  writeFileSync(join(staged, 'owner'), JSON.stringify(self), { mode: 0o600 });
  try {
    renameSync(staged, path);
    return true;
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
    return readOwner(path);
  }
}

function release(path: string, self: Owner) {
  // Only ever remove a lock this process holds.
  if (!same(readOwner(path), self)) return;
  const gone = uniqueName(path, 'released', self);
  renameSync(path, gone);
  rmSync(gone, { recursive: true, force: true });
}

/**
 * Remove the lock at `path` when `holder` holds it, for a supervisor whose
 * pass it killed (pass-watchdog.ts): the killed process runs no more code, so
 * nothing it guarded is written after this. A start time of '' matches any.
 */
export function releaseHeldBy(
  path: string,
  holder: Owner,
  self: Owner = selfOwner(),
): boolean {
  const held = (owner: Owner | undefined) =>
    !!owner &&
    owner.pid === holder.pid &&
    (holder.start === '' || owner.start === holder.start);
  if (!held(readOwner(path))) return false;
  // Under the breaker, as breakStale removes a dead holder's lock: a waiter
  // breaking the same lock, or taking it after, cannot lose its own to this.
  const breaker = `${path}.breaker`;
  if (tryTake(breaker, self) !== true) return false;
  try {
    if (!held(readOwner(path))) return false;
    const gone = uniqueName(path, 'released', self);
    renameSync(path, gone);
    rmSync(gone, { recursive: true, force: true });
    return true;
  } finally {
    release(breaker, self);
  }
}

function acquire(path: string, options: LockOptions): () => void {
  const started = performance.now();
  let contended = false;
  const startOf = options.startOf ?? processStart;
  const alive = options.alive ?? processAlive;
  const self = options.self ?? selfOwner();
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  // When a holder was last checked for pid reuse: `ps` is a process start, so
  // it runs once per holder, not on every turn of the wait.
  const checked = new Map<string, boolean>();
  const stale = (owner: Owner) => {
    if (!alive(owner.pid)) return true;
    const key = `${owner.pid}/${owner.start}`;
    if (!checked.has(key)) {
      const now = startOf(owner.pid);
      // A pid alive with another start time was reused. When ps cannot say,
      // the holder is taken as alive: waiting is the safe side.
      checked.set(key, now !== '' && owner.start !== '' && now !== owner.start);
    }
    return checked.get(key)!;
  };
  let wait = 2;
  for (;;) {
    const taken = tryTake(path, self);
    if (taken === true) break;
    contended = true;
    // Straight back only after removing something stale. A stale holder whose
    // breaker a live waiter holds is waited for like a live one: never a hot
    // loop, and never past the deadline.
    if (taken && stale(taken) && breakStale(path, taken, self, stale)) continue;
    if (Date.now() > deadline) {
      noteLock(performance.now() - started, contended);
      throw new LockBusyError(
        `the lock ${path} is held by ${taken ? `pid ${taken.pid} (started ${taken.start || 'unknown'})` : 'a writer still creating it'} after ${timeoutMs} ms; nothing was written`,
      );
    }
    sleep(wait + Math.random() * wait);
    wait = Math.min(wait * 2, 50);
  }
  noteLock(performance.now() - started, contended);
  return () => release(path, self);
}

/**
 * Take the lock at `path` and return its release, or throw LockBusyError when
 * the deadline expires: for a holder that must let go of one lock while it
 * keeps another (contract-runs.ts's turn).
 */
export function takeLock(path: string, options: LockOptions = {}): () => void {
  return acquire(path, options);
}

/** Run `body` under the lock, or throw when the lock deadline expires. */
export function withLock<T>(
  path: string,
  body: () => T,
  options: LockOptions = {},
): T {
  const unlock = acquire(path, options);
  try {
    return body();
  } finally {
    unlock();
  }
}

/** Keep the lock while an operation waits for a child process. */
export async function withAsyncLock<T>(
  path: string,
  body: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  const unlock = acquire(path, options);
  try {
    return await body();
  } finally {
    unlock();
  }
}

function breakStale(
  path: string,
  judged: Owner,
  self: Owner,
  stale: (owner: Owner) => boolean,
): boolean {
  const breaker = `${path}.breaker`;
  const took = tryTake(breaker, self);
  if (took !== true) {
    // Another waiter is breaking it, or died doing so.
    if (took && stale(took)) {
      const gone = uniqueName(breaker, 'stale', self);
      try {
        renameSync(breaker, gone);
      } catch {
        return false; // Someone else moved it first.
      }
      // Between judging it and the rename, another waiter may have removed
      // that dead breaker and taken the breaker itself (G5). Only the
      // directory judged dead is removed; anything else goes back. If a newer
      // breaker took the name meanwhile, the moved one is left where it is:
      // its owner's release finds it is no longer the breaker and leaves it.
      if (same(readOwner(gone), took)) {
        rmSync(gone, { recursive: true, force: true });
        return true;
      }
      try {
        renameSync(gone, breaker);
      } catch {
        // A newer breaker exists.
      }
    }
    return false;
  }
  try {
    // Only the holder judged stale is removed: the lock may have changed hands.
    if (!same(readOwner(path), judged)) return false;
    const gone = uniqueName(path, 'stale', self);
    renameSync(path, gone);
    rmSync(gone, { recursive: true, force: true });
    return true;
  } finally {
    release(breaker, self);
  }
}
