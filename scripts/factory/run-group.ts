// `node run-group.ts <timeout ms> <command> [args]...`: runs a command in a
// process group of its own and, when it exits or runs out of time, kills the
// whole group and waits for it to drain, so no grandchild (a test worker, an
// install script) outlives it still running or tearing down (runner.ts,
// `group`). Its output goes straight to this process's own. Exits with the
// command's status, 124 when it ran out of time, or 128 plus the signal that
// ended it.
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import process from 'node:process';
import { isEntryPoint } from './entry-point.ts';

export const DRAIN_TIMEOUT_MS = 5_000;
export const DRAIN_POLL_MS = 10;

export interface DrainOptions {
  /** Sends a signal to the process group; defaults to `process.kill`. */
  kill?: (pid: number, signal: NodeJS.Signals | number) => void;
  /** Monotonic clock in milliseconds; defaults to `performance.now`. */
  now?: () => number;
  /** Maximum time to wait for the group to drain before giving up. */
  timeoutMs?: number;
  /** Interval between probes while the group is still draining. */
  pollMs?: number;
}

const isProcessGroupId = (pgid: number | undefined): pgid is number =>
  pgid !== undefined && Number.isInteger(pgid) && pgid > 1;

/**
 * Send SIGKILL to `-pgid` and report whether the process group is gone.
 * Only `ESRCH` proves every member has exited and been reaped: on macOS,
 * `kill(-pgid, ...)` throws `EPERM` while only zombies remain in the group.
 */
export function killGroupOnce(
  pgid: number,
  kill: (pid: number, signal: NodeJS.Signals | number) => void = process.kill,
): 'gone' | 'present' {
  if (!isProcessGroupId(pgid)) return 'gone';
  try {
    kill(-pgid, 'SIGKILL');
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
      ? 'gone'
      : 'present';
  }
}

/**
 * Kill `-pgid` and wait until the process group drains (`ESRCH`) or the
 * bounded deadline elapses, so killed grandchildren are torn down and reaped
 * before this process exits.
 */
export function drainGroup(
  pgid: number | undefined,
  options: DrainOptions = {},
): Promise<'gone' | 'timed-out'> {
  if (!isProcessGroupId(pgid)) return Promise.resolve('gone');
  const kill = options.kill ?? process.kill;
  const now = options.now ?? (() => performance.now());
  const timeoutMs = options.timeoutMs ?? DRAIN_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DRAIN_POLL_MS;
  if (killGroupOnce(pgid, kill) === 'gone') return Promise.resolve('gone');
  const deadline = now() + timeoutMs;
  return new Promise((resolve) => {
    const schedule = () => {
      const remaining = deadline - now();
      if (remaining <= 0) {
        resolve('timed-out');
        return;
      }
      setTimeout(
        () => {
          if (killGroupOnce(pgid, kill) === 'gone') {
            resolve('gone');
            return;
          }
          schedule();
        },
        Math.min(pollMs, remaining),
      );
    };
    schedule();
  });
}

function main() {
  const [timeoutText = '', command, ...args] = process.argv.slice(2);
  const timeoutMs = Number(timeoutText);
  if (!command || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    process.stderr.write(
      'usage: run-group.ts <timeout ms> <command> [args]...\n',
    );
    process.exit(2);
  }
  const child = spawn(command, args, { detached: true, stdio: 'inherit' });
  let timedOut = false;
  let exiting = false;
  const finish = (code: number, message?: string) => {
    if (exiting) return;
    exiting = true;
    clearTimeout(timer);
    // What it left behind in its group goes with it, and finishes tearing down.
    void drainGroup(child.pid).then(() => {
      if (message) process.stderr.write(message);
      process.exit(code);
    });
  };
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) killGroupOnce(child.pid);
  }, timeoutMs);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
    process.on(signal, () => {
      finish(128 + constants.signals[signal]);
    });
  child.on('error', (error) => {
    finish(127, `${command}: ${error.message}\n`);
  });
  child.on('exit', (code, signal) => {
    if (timedOut) {
      finish(124, `${command}: timed out after ${timeoutMs} ms\n`);
      return;
    }
    finish(code ?? 128 + (signal ? constants.signals[signal] : 0));
  });
}

if (isEntryPoint(import.meta.url)) main();
