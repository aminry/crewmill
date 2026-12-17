// Watch loaded factory LaunchAgents on the factory Mac. Scheduled jobs can
// exit successfully without writing a log (for example, a sweep with no work).
// A new run with a clean previous exit is progress as much as new log output.
import { escapeRegExp, FACTORY_JOB_PREFIX } from './project.ts';
import {
  readFileSync,
  readdirSync,
  renameSync,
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
const RESTART_WINDOW = 10 * MINUTE;

interface Progress {
  runs: number;
  at: number;
  crashes?: number[];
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
    const exit = Number(
      /^\tlast exit code = (-?\d+)$/m.exec(status.stdout)?.[1],
    );
    const signal = /^\tlast terminating signal = \S/m.test(status.stdout);
    const prior = before[label];
    const subject = `job:${label}`;
    const failedExit = (Number.isSafeInteger(exit) && exit !== 0) || signal;
    const exitLine = `INCIDENT job-failing ${subject} exit ${signal ? 'signal' : exit}`;
    const properties = /^\tproperties = (.+)$/m.exec(status.stdout)?.[1];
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
      const live =
        /^\tstate = running$/m.test(status.stdout) &&
        /^\tpid = [1-9]\d*$/m.test(status.stdout);
      if (!live) {
        lines.push(
          failedExit ? exitLine : `INCIDENT job-failing ${subject} no live PID`,
        );
      } else if (crashes.length >= 2) {
        lines.push(`INCIDENT job-failing ${subject} repeated restarts`);
      }
      continue;
    }
    const freshRun =
      Number.isFinite(exit) && exit === 0 && !signal && runs !== prior?.runs;
    const at =
      !prior || !Number.isFinite(prior.at) || freshRun ? now : prior.at;
    progress[label] = { runs: freshRun || !prior ? runs : prior.runs, at };
    if (failedExit) {
      lines.push(exitLine);
      continue;
    }
    const interval = deps.run(
      '/usr/bin/plutil',
      ['-extract', 'StartInterval', 'raw', join(deps.agents, plist)],
      { timeoutMs: 2000 },
    );
    const seconds = interval.code === 0 ? Number(interval.stdout.trim()) : 0;
    // Long-lived services need no periodic output while running.
    if (!(seconds > 0) && /^\tstate = running$/m.test(status.stdout)) continue;
    const staleMin =
      seconds > 0
        ? Math.max(DEFAULT_STALE_MIN, (seconds * 3) / 60)
        : DEFAULT_STALE_MIN;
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
