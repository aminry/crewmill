// Watch loaded factory LaunchAgents on the factory Mac. Scheduled jobs can
// exit successfully without writing a log (for example, a sweep with no work).
// A new run with a clean previous exit is progress as much as new log output.
import { escapeRegExp, FACTORY_JOB_PREFIX } from './project.ts';
import {
  chmodSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Runner } from './runner.ts';

const FACTORY_JOB = new RegExp(
  String.raw`^(${escapeRegExp(FACTORY_JOB_PREFIX)}[a-z0-9-]{1,60})\.plist$`,
);
const WATCH = `${FACTORY_JOB_PREFIX}watch`;
const MINUTE = 60_000;
const DEFAULT_STALE_MIN = 10;
const LIVE_RUN_CEILING_MIN = 30;
const RECYCLE_LIVE_CEILING_MIN = 33;
const RESTART_WINDOW = 10 * MINUTE;

interface Progress {
  runs: number;
  at: number;
  crashes?: number[];
  live?: { pid: string; runs: number; at: number };
}

export interface JobDeps {
  run: Runner;
  now: Date;
  uid: number;
  agents: string;
  root: string;
  /** The collector watches the watch job, using its own state. */
  scope: 'watch' | 'other' | 'all';
}

function readProgress(file: string): Record<string, Progress> {
  try {
    return (
      (JSON.parse(readFileSync(file, 'utf8')) as Record<
        string,
        Progress
      > | null) ?? {}
    );
  } catch {
    return {};
  }
}

function mtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** BSD ps prints elapsed time as [[days-]hours:]minutes:seconds. */
function elapsedMs(run: Runner, pid: string): number | undefined {
  const result = run('/bin/ps', ['-o', 'etime=', '-p', pid], {
    timeoutMs: 2000,
  });
  if (result.code !== 0) return undefined;
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d{2}):(\d{2})$/.exec(
    result.stdout.trim(),
  );
  if (!match) return undefined;
  const [, days = '0', hours = '0', minutes, seconds] = match;
  const elapsed =
    (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 +
      Number(seconds)) *
    1000;
  return Number.isSafeInteger(elapsed) ? elapsed : undefined;
}

function intervalSeconds(run: Runner, plist: string): number {
  const interval = run(
    '/usr/bin/plutil',
    ['-extract', 'StartInterval', 'raw', plist],
    {
      timeoutMs: 2000,
    },
  );
  const seconds = Number(interval.stdout.trim());
  return interval.code === 0 && Number.isFinite(seconds) ? seconds : 0;
}

function liveRunCeilingMs(label: string, seconds: number): number {
  return Math.max(
    seconds * 3 * 1000,
    (label === `${FACTORY_JOB_PREFIX}recycle`
      ? RECYCLE_LIVE_CEILING_MIN
      : LIVE_RUN_CEILING_MIN) * MINUTE,
  );
}

function exitStatus(stdout: string) {
  const exit = Number(/^\tlast exit code = (-?\d+)$/m.exec(stdout)?.[1]);
  const signal = /^\tlast terminating signal = \S/m.test(stdout);
  return {
    exit,
    signal,
    failedExit: (Number.isSafeInteger(exit) && exit !== 0) || signal,
  };
}

interface RestartHold {
  runs: number;
  startedAt: number;
  pid?: string;
}

export interface RestartHoldOptions {
  /** Separate per-job state file suffix so concurrent collect/watch readers never clobber each other. */
  kind?: 'collect' | 'watch';
  /** Latest known successful activity timestamp (ms) for this job; activity after `startedAt` proves recovery. */
  lastActivityMs?: number;
  /** Whether to persist new restart timestamps to disk (false for read-only callers like `status`). */
  persist?: boolean;
}

const restartHoldFile = (root: string, kind: 'collect' | 'watch') =>
  join(root, `watch-restart-hold-${kind}.json`);

function readRestartHold(file: string): RestartHold | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null;
    const { runs, startedAt, pid } = parsed as Record<string, unknown>;
    if (
      typeof runs !== 'number' ||
      !Number.isSafeInteger(runs) ||
      runs < 0 ||
      typeof startedAt !== 'number' ||
      !Number.isFinite(startedAt) ||
      (pid !== undefined &&
        (typeof pid !== 'string' || !/^[1-9]\d*$/.test(pid)))
    )
      return null;
    return { runs, startedAt, ...(pid ? { pid } : {}) };
  } catch {
    return null;
  }
}

function writeRestartHold(file: string, record: RestartHold): boolean {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup errors on unwritable roots.
    }
    return false;
  }
}

/** Whether a loaded job is still within `holdMin` minutes of its first tick after launchd start. */
function isFirstTickHeld(
  root: string,
  nowMs: number,
  stdout: string,
  holdMin: number,
  pid: string | undefined,
  getElapsed: () => number | undefined,
  options: RestartHoldOptions = {},
): boolean {
  if (!(holdMin > 0)) return false;
  const runs = Number(/^\truns = (\d+)$/m.exec(stdout)?.[1]);
  if (!Number.isSafeInteger(runs) || runs < 0) return false;
  const kind = options.kind ?? 'collect';
  const persist = options.persist ?? true;
  const lastActivityMs =
    options.lastActivityMs !== undefined &&
    Number.isFinite(options.lastActivityMs)
      ? options.lastActivityMs
      : undefined;
  const file = restartHoldFile(root, kind);
  const prior = readRestartHold(file);
  if (runs <= 1) {
    const recoveredAfterPrior =
      prior !== null &&
      lastActivityMs !== undefined &&
      lastActivityMs > prior.startedAt;
    const newLivePid =
      prior !== null &&
      pid !== undefined &&
      prior.pid !== undefined &&
      prior.pid !== pid;
    const reuse =
      prior !== null &&
      prior.runs <= 1 &&
      prior.runs <= runs &&
      prior.startedAt <= nowMs &&
      !recoveredAfterPrior &&
      !newLivePid;
    const elapsed = reuse && !(pid && !prior.pid) ? undefined : getElapsed();
    const measuredStart = elapsed !== undefined ? nowMs - elapsed : undefined;
    // A freshly launched live PID after a prior non-running record also begins a new launch window.
    const freshLiveAfterIdle =
      reuse &&
      pid !== undefined &&
      !prior.pid &&
      measuredStart !== undefined &&
      measuredStart > prior.startedAt + MINUTE;
    if (reuse && !freshLiveAfterIdle) {
      const next: RestartHold = {
        runs,
        startedAt: prior.startedAt,
        ...(pid ? { pid } : prior.pid ? { pid: prior.pid } : {}),
      };
      if (persist && (prior.runs !== next.runs || prior.pid !== next.pid))
        writeRestartHold(file, next);
      return nowMs - prior.startedAt < holdMin * MINUTE;
    }
    const startedAt = measuredStart ?? nowMs;
    const next: RestartHold = { runs, startedAt, ...(pid ? { pid } : {}) };
    const saved = persist ? writeRestartHold(file, next) : false;
    // Fail closed when there is no OS-measured live elapsed time and persistence did not succeed.
    if (measuredStart === undefined && !saved) return false;
    return nowMs - startedAt < holdMin * MINUTE;
  }
  if (persist && prior && prior.runs !== runs)
    writeRestartHold(file, { runs, startedAt: prior.startedAt });
  return false;
}

/** Whether a specific launchd job is within its post-restart grace hold. */
export function jobRestartHeld(
  deps: Pick<JobDeps, 'run' | 'uid' | 'root' | 'now'>,
  label: string,
  holdMin: number,
  options: RestartHoldOptions = {},
): boolean {
  if (!(holdMin > 0)) return false;
  const status = deps.run('launchctl', ['print', `gui/${deps.uid}/${label}`], {
    timeoutMs: 2000,
  });
  if (status.code !== 0 || exitStatus(status.stdout).failedExit) return false;
  const running = /^\tstate = running$/m.test(status.stdout);
  const pid = running
    ? /^\tpid = ([1-9]\d*)$/m.exec(status.stdout)?.[1]
    : undefined;
  return isFirstTickHeld(
    deps.root,
    deps.now.getTime(),
    status.stdout,
    holdMin,
    pid,
    () => (pid ? elapsedMs(deps.run, pid) : undefined),
    options,
  );
}

/** The installation's collect tick covers all its projects. A live run below its
 * ordinary ceiling defers collector-stale up to that ceiling, and the first tick
 * after a launchd start holds collector-stale for `restartHoldMin` minutes. */
export function collectTickCeilingMs(
  deps: Pick<JobDeps, 'run' | 'uid' | 'agents'> &
    Partial<Pick<JobDeps, 'root' | 'now'>>,
  prefix: string | undefined,
  restartHoldMin = 0,
  restartOptions: RestartHoldOptions = {},
): number | undefined {
  if (!prefix) return undefined;
  const label = `${prefix}collect`;
  const status = deps.run('launchctl', ['print', `gui/${deps.uid}/${label}`], {
    timeoutMs: 2000,
  });
  if (status.code !== 0 || exitStatus(status.stdout).failedExit)
    return undefined;
  const running = /^\tstate = running$/m.test(status.stdout);
  const pid = running
    ? /^\tpid = ([1-9]\d*)$/m.exec(status.stdout)?.[1]
    : undefined;
  let cachedElapsed: number | undefined | null = null;
  const getElapsed = () => {
    if (cachedElapsed === null)
      cachedElapsed = pid ? elapsedMs(deps.run, pid) : undefined;
    return cachedElapsed;
  };
  if (
    restartHoldMin > 0 &&
    deps.root &&
    deps.now &&
    isFirstTickHeld(
      deps.root,
      deps.now.getTime(),
      status.stdout,
      restartHoldMin,
      pid,
      getElapsed,
      { kind: 'collect', ...restartOptions },
    )
  )
    return Infinity;
  if (!running || !pid) return undefined;
  const seconds = intervalSeconds(
    deps.run,
    join(deps.agents, `${label}.plist`),
  );
  if (!(seconds > 0)) return undefined;
  const elapsed = getElapsed();
  const ceiling = liveRunCeilingMs(label, seconds);
  return elapsed !== undefined && elapsed < ceiling ? ceiling : undefined;
}

export function jobLines(deps: JobDeps): string[] {
  const file = join(deps.root, `watch-launch-jobs-${deps.scope}.json`);
  const before = readProgress(file);
  const progress: Record<string, Progress> = {};
  const lines: string[] = [];
  const now = deps.now.getTime();
  let plists: string[];
  try {
    plists = readdirSync(deps.agents);
  } catch {
    return lines;
  }
  for (const plist of plists) {
    const label = FACTORY_JOB.exec(plist)?.[1];
    if (
      !label ||
      (deps.scope !== 'all' && (label === WATCH) !== (deps.scope === 'watch'))
    )
      continue;
    const status = deps.run(
      'launchctl',
      ['print', `gui/${deps.uid}/${label}`],
      { timeoutMs: 2000 },
    );
    if (status.code !== 0) {
      // An uninstalled/disabled job is not evidence of failure. Keep progress
      // through an unreadable sample so intermittent reads do not reset age.
      if (before[label]) progress[label] = before[label];
      continue;
    }
    const runs = Number(/^\truns = (\d+)$/m.exec(status.stdout)?.[1]);
    if (!Number.isSafeInteger(runs)) continue;
    const { exit, signal, failedExit } = exitStatus(status.stdout);
    const prior = before[label];
    const subject = `job:${label}`;
    const exitLine = `INCIDENT job-failing ${subject} exit ${signal ? 'signal' : exit}`;
    const properties = /^\tproperties = (.+)$/m.exec(status.stdout)?.[1];
    const running = /^\tstate = running$/m.test(status.stdout);
    const pid = /^\tpid = ([1-9]\d*)$/m.exec(status.stdout)?.[1];
    if (properties?.split(' | ').includes('keepalive')) {
      // launchd reports only the latest exit alongside the replacement PID.
      // A clean exit (including a planned release change) is not a crash.
      // A run-count jump can include both, so record only the exit we saw.
      const recentSample =
        prior && now >= prior.at && now - prior.at < RESTART_WINDOW;
      const crashes =
        prior && runs >= prior.runs
          ? (prior.crashes ?? []).filter(
              (at) => at <= now && now - at < RESTART_WINDOW,
            )
          : [];
      if (recentSample && runs > prior.runs && failedExit) crashes.push(now);
      progress[label] = { runs, at: now, crashes: crashes.slice(-2) };
      const live = running && pid;
      if (!live) {
        lines.push(
          failedExit ? exitLine : `INCIDENT job-failing ${subject} no live PID`,
        );
      } else if (crashes.length >= 2) {
        lines.push(`INCIDENT job-failing ${subject} repeated restarts`);
      }
      continue;
    }
    // The counter can advance at launch, so a quiet pass that was live on
    // the previous sample is progress when we observe its successful exit.
    const freshRun =
      exit === 0 &&
      !signal &&
      (runs !== prior?.runs || (!!prior?.live && !running));
    const at =
      !prior || !Number.isFinite(prior.at) || freshRun ? now : prior.at;
    progress[label] = { runs: freshRun || !prior ? runs : prior.runs, at };
    if (failedExit) {
      lines.push(exitLine);
      continue;
    }
    const seconds = intervalSeconds(deps.run, join(deps.agents, plist));
    const staleMin =
      seconds > 0
        ? Math.max(DEFAULT_STALE_MIN, (seconds * 3) / 60)
        : DEFAULT_STALE_MIN;
    if (seconds > 0 && running && pid) {
      // A periodic pass can take longer than its scheduling interval. Use
      // the age of this process, including on the first watch sample. Retain
      // the observed start as a bound if ps cannot read the PID on a later tick.
      const live = prior?.live;
      const observedAt =
        live?.pid === pid && live.runs === runs && Number.isFinite(live.at)
          ? Math.min(now, live.at)
          : now;
      const elapsed = elapsedMs(deps.run, pid);
      const started = elapsed === undefined ? observedAt : now - elapsed;
      progress[label].live = { pid, runs, at: started };
      const age = now - started;
      if (age >= liveRunCeilingMs(label, seconds))
        lines.push(
          `INCIDENT job-failing ${subject} stale ${Math.floor(age / MINUTE)}`,
        );
      continue;
    }
    // Long-lived services need no periodic output while running.
    if (!(seconds > 0) && running) continue;
    const log = /^\tstdout path = (.+\.log)$/m.exec(status.stdout)?.[1];
    const updated = log?.startsWith(`${deps.root}/`) ? mtime(log) : 0;
    const age = Math.floor(
      (now - Math.max(at, updated <= now ? updated : 0)) / MINUTE,
    );
    if (age >= staleMin)
      lines.push(`INCIDENT job-failing ${subject} stale ${age}`);
  }
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(progress), { mode: 0o600 });
  renameSync(temp, file);
  return lines;
}
