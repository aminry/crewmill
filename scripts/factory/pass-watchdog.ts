// A time bound on a job's pass (issue 334, criterion 7). The review job's pass
// is synchronous from end to end: one read or call that never returns stops
// the process with no timer able to fire, launchd starts no next pass while it
// runs, and every queued review waits (a pass once hung 20 minutes with no
// child and no socket). So the job runs the pass as a child in its own process
// group and watches it from outside:
//
// - The pass names each step it enters on a pipe (`passSteps`), with that
//   step's bound. Only the innermost step's bound runs: an outer step's own
//   work is timed afresh from where an inner one returns, and the pass as a
//   whole has a total bound.
// - When either bound passes, the supervisor logs the step, kills the group
//   (a hung command of the pass included), removes the locks the pass held so
//   the next pass need not judge them stale, and the job exits 0: the next
//   pass starts on the job's interval.
import { spawn } from 'node:child_process';
import { readdirSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { processStart, releaseHeldBy, type Owner } from './lock.ts';
import type { Runner } from './runner.ts';

/** The environment variable naming the pipe a supervised pass reports on. */
export const PASS_STEP_FD = 'FACTORY_PASS_STEP_FD';
/** A pass as a whole, unless the job sets its own. */
export const PASS_LIMIT = 10 * 60_000;
/**
 * The review job's total bound: `FACTORY_REVIEWS_PASS_SECONDS` when it is a
 * whole number of seconds, or `PASS_LIMIT`.
 */
export function reviewPassLimit(env: NodeJS.ProcessEnv) {
  const set = Number(env.FACTORY_REVIEWS_PASS_SECONDS);
  return Number.isInteger(set) && set > 0 ? set * 1000 : PASS_LIMIT;
}
/** One step's own work between the steps inside it. */
export const STEP_LIMIT = 2 * 60_000;
/** A command's bound past its own timeout, for starting and ending it. */
export const COMMAND_GRACE = 30_000;
/** How long a killed pass has to exit before its locks are removed anyway. */
const KILL_WAIT = 5_000;
const STEP_LENGTH = 200;

export interface PassSteps {
  /** Run `body` as the step `name`, which may take `boundMs` of its own work. */
  during<T>(name: string, boundMs: number, body: () => T): T;
}

/** Steps outside a supervised pass: nothing is timed. */
export const untimedSteps: PassSteps = {
  during: (_name, _bound, body) => body(),
};

/** What the pass reports: the step it is now in and that step's bound. */
interface Mark {
  step: string;
  boundMs: number;
}

const clean = (name: string) =>
  // eslint-disable-next-line no-control-regex
  name.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, STEP_LENGTH);

/** The steps of this process's pass: reported when a supervisor reads them. */
export function passSteps(env: NodeJS.ProcessEnv = process.env): PassSteps {
  const fd = Number(env[PASS_STEP_FD]);
  if (!Number.isInteger(fd) || fd < 3) return untimedSteps;
  const stack: { name: string; boundMs: number }[] = [];
  let reporting = true;
  const report = () => {
    const top = stack.at(-1);
    if (!top || !reporting) return;
    const mark: Mark = {
      step: stack.map((one) => one.name).join(' > '),
      boundMs: top.boundMs,
    };
    try {
      // Synchronous, so the mark is out before the step can block.
      writeSync(fd, `${JSON.stringify(mark)}\n`);
    } catch {
      reporting = false; // The supervisor is gone: the pass goes on untimed.
    }
  };
  return {
    during(name, boundMs, body) {
      stack.push({ name: clean(name), boundMs });
      report();
      try {
        return body();
      } finally {
        stack.pop();
        report();
      }
    },
  };
}

/** Each command the pass runs as a step bounded by its own timeout. */
export function timedRunner(
  run: Runner,
  steps: PassSteps,
  defaultTimeoutMs: number,
): Runner {
  return (command, args, options) =>
    steps.during(
      [command, ...args.slice(0, 2)].join(' '),
      (options?.timeoutMs ?? defaultTimeoutMs) + COMMAND_GRACE,
      () => run(command, args, options),
    );
}

const readMark = (line: string): Mark | undefined => {
  try {
    const mark = JSON.parse(line) as Partial<Mark>;
    return typeof mark.step === 'string' && Number.isFinite(mark.boundMs)
      ? { step: clean(mark.step), boundMs: mark.boundMs! }
      : undefined;
  } catch {
    return undefined;
  }
};

/** Remove every lock in `roots` that `holder` holds; breakers first. */
export function releaseLocksOf(roots: readonly string[], holder: Owner) {
  const released: string[] = [];
  for (const root of new Set(roots)) {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    const locks = names
      .filter((name) => /\.lock(\.breaker)?$/.test(name))
      .sort(
        (a, b) =>
          Number(b.endsWith('.breaker')) - Number(a.endsWith('.breaker')),
      );
    for (const name of locks)
      try {
        if (releaseHeldBy(join(root, name), holder)) released.push(name);
      } catch {
        // Gone meanwhile, or unreadable: the next taker judges it.
      }
  }
  return released;
}

export interface Supervision {
  /** What the pass is called in the log line, such as `reviews pass`. */
  name: string;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** The pass's total bound. */
  limitMs: number;
  /** The folders whose locks the pass may hold. */
  lockRoots: readonly string[];
  out: (line: string) => void;
  now?: () => number;
  killWaitMs?: number;
  /** Signal the pass's process group: tests stand in a pass the kill does not end. */
  signal?: (group: number, signal: NodeJS.Signals) => void;
}

const seconds = (ms: number) =>
  `${ms < 10_000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)} s`;

/**
 * Run a pass under its bounds: the pass's own exit code when it ends, or 0
 * once a pass that overran was logged, killed and its locks removed.
 */
export function supervisePass(job: Supervision): Promise<number> {
  const now = job.now ?? (() => performance.now());
  const started = now();
  return new Promise((resolve) => {
    const child = spawn(job.command, job.args, {
      env: { ...job.env, [PASS_STEP_FD]: '3' },
      stdio: ['ignore', 'inherit', 'inherit', 'pipe'],
      // Its own group, so a kill also ends a command the pass is waiting for.
      detached: true,
    });
    /** The step the pass is in, timed from when its report arrived. */
    let mark: (Mark & { since: number }) | undefined;
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    let killing = false;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (job.signal) job.signal(child.pid!, signal);
        else process.kill(-child.pid!, signal);
      } catch {
        // Already gone, or never started.
      }
    };
    // A job stopped from outside stops its pass too.
    const forward = (signal: NodeJS.Signals) => {
      kill(signal);
      finish(1);
    };
    const finish = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.off('SIGTERM', forward);
      process.off('SIGINT', forward);
      // A pass that outlives its kill (stuck in the kernel) must not keep the
      // job running: launchd would start no next pass.
      child.unref();
      (
        child.stdio[3] as (NodeJS.ReadableStream & { destroy(): void }) | null
      )?.destroy();
      resolve(code);
    };
    process.on('SIGTERM', forward);
    process.on('SIGINT', forward);

    const overran = () => {
      if (done || killing) return;
      const at = now();
      if (at < deadline()) return arm();
      killing = true;
      const current = mark;
      const stepOver = !!current && at - current.since >= current.boundMs;
      const holder: Owner = {
        pid: child.pid!,
        start: processStart(child.pid!),
      };
      kill('SIGKILL');
      const step = current?.step || 'starting';
      const why = stepOver
        ? `step "${step}" ran ${seconds(at - current.since)} (bound ${seconds(current.boundMs)})`
        : `pass ran ${seconds(at - started)} (bound ${seconds(job.limitMs)}) in step "${step}"`;
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        const released = releaseLocksOf(job.lockRoots, holder);
        job.out(
          `REVIEW ACTION: ${job.name} hung: ${why}; killed pid ${holder.pid}, released ${
            released.length ? released.join(', ') : 'no locks'
          }`,
        );
        finish(0);
      };
      // A process stuck in the kernel dies only when its call returns: its
      // locks go anyway, since it runs no more of its own code.
      const wait = setTimeout(settle, job.killWaitMs ?? KILL_WAIT);
      child.once('exit', () => {
        clearTimeout(wait);
        settle();
      });
    };
    const deadline = () =>
      Math.min(
        started + job.limitMs,
        mark ? mark.since + mark.boundMs : Infinity,
      );
    function arm() {
      if (done || killing) return;
      clearTimeout(timer);
      timer = setTimeout(overran, Math.max(0, deadline() - now()));
    }

    let pending = '';
    const steps = child.stdio[3] as NodeJS.ReadableStream | null;
    steps?.setEncoding('utf8');
    steps?.on('data', (chunk: string) => {
      pending += chunk;
      let end: number;
      while ((end = pending.indexOf('\n')) >= 0) {
        const read = readMark(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (read) mark = { ...read, since: now() };
      }
      arm();
    });
    steps?.on('error', () => undefined);
    child.on('error', (error) => {
      if (killing) return;
      job.out(`REVIEW ACTION: ${job.name} could not start: ${error.message}`);
      finish(1);
    });
    child.on('exit', (code, signal) => {
      // A pass killed for overrunning is finished by `overran`.
      if (!killing) finish(code ?? (signal ? 1 : 0));
    });
    arm();
  });
}
