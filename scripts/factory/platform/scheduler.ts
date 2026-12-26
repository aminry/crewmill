// The scheduler interface: how an installation's jobs are installed, removed
// and read, whatever runs them. launchd runs them on macOS (launchd.ts) and
// systemd user units on Linux (systemd.ts); every installer and every reader
// of a job's state goes through this, so neither names launchctl, systemctl,
// a property list or a unit file. `FACTORY_SCHEDULER` picks one by name, so a
// test or a rehearsal can run either on any machine.
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type { Runner } from '../runner.ts';

export const SCHEDULER_KINDS = ['launchd', 'systemd'] as const;
export type SchedulerKind = (typeof SCHEDULER_KINDS)[number];

/** A job's name: launchd's label, and systemd's unit name without `.service`. */
export const JOB_LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_DEFINITION_BYTES = 256 * 1024;

/**
 * The scheduler `FACTORY_SCHEDULER` names, else this machine's own: launchd on
 * macOS, systemd user units on Linux.
 */
export function schedulerKind(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SchedulerKind {
  const named = env.FACTORY_SCHEDULER?.trim();
  if (named) {
    if ((SCHEDULER_KINDS as readonly string[]).includes(named))
      return named as SchedulerKind;
    throw new Error(
      `FACTORY_SCHEDULER is ${JSON.stringify(named.slice(0, 40))}: use ${SCHEDULER_KINDS.join(' or ')}`,
    );
  }
  if (platform === 'darwin') return 'launchd';
  if (platform === 'linux') return 'systemd';
  throw new Error(
    `the factory's jobs run on macOS (launchd) or Linux (systemd), not ${platform}`,
  );
}

/** When a job runs. */
export type JobSchedule =
  /** A pass every `seconds`, the first as the job is loaded; never two at once. */
  | { every: number }
  /** Always running: started again `throttle` seconds after it exits. */
  | { keepAlive: { throttle: number } };

/** Everything a job is: what it runs, when, with what, and where it logs. */
export interface JobDefinition {
  limits?: { cpuQuotaPct?: number; memoryMaxGb?: number; nice?: number };
  label: string;
  /** The program, as an absolute path, and its arguments. */
  command: readonly string[];
  schedule: JobSchedule;
  /** Its whole environment, in order: nothing else is passed on. */
  env: readonly (readonly [string, string])[];
  /** Both output streams are appended here. */
  log: string;
  workingDirectory?: string;
}

/** What the scheduler knows of a loaded job's runs. */
export interface JobState {
  /** How many passes it started since it was loaded; null when unknown. */
  runs: number | null;
  /** The last pass's exit status, or its signal number; null before one ended. */
  lastExit: number | null;
  /** Whether the last pass that ended was ended by a signal. */
  signal: boolean;
  /** Whether a pass runs now. */
  running: boolean;
  /** The running pass's process ID. */
  pid: string | undefined;
  /** Whether the job is kept running rather than run on a schedule. */
  keepAlive: boolean;
  /** The file its output goes to. */
  log: string | undefined;
}

export type JobRead =
  { ok: true; state: JobState } | { ok: false; error: string };

export interface Scheduler {
  kind: SchedulerKind;
  /** The folder its job definitions are written to. */
  dir: string;
  /** What a job is called in messages: `launchd agent`, `systemd user unit`. */
  noun: string;
  /** The file that defines a job: its property list or its service unit. */
  definitionPath(label: string): string;
  /** Whether that file is there, as a regular file. */
  defined(label: string): boolean;
  /** The labels with a definition in `dir`. */
  labels(): string[];
  /** The definition's text, as it would be written. */
  render(job: JobDefinition): string;
  /** Writes the job's definition and (re)loads it, so it runs from it now. */
  install(job: JobDefinition): void;
  /** Unloads a job and deletes its definition; throws while it stays loaded. */
  remove(label: string): void;
  /** Whether the scheduler has the job loaded (running or waiting to run). */
  loaded(label: string): boolean;
  /** The loaded job's runs, or why the scheduler could not say. */
  read(label: string): JobRead;
  /** One variable of the environment its definition gives the job. */
  env(label: string, key: string): string | null;
  /** The seconds between passes its definition gives; 0 when it has none. */
  interval(label: string): number;
  /** The command that loads a job from its definition again. */
  loadCommand(label: string): string;
  /** The command that shows the scheduler's record of a job. */
  inspectCommand(label: string): string;
}

export interface SchedulerDeps {
  run: Runner;
  /** The user's home folder, under which the definitions are kept. */
  userHome: string;
  /** The user's ID: launchd's domain, and systemd's runtime folder. */
  uid: number;
  /** The environment the scheduler's own commands run with. */
  env?: NodeJS.ProcessEnv;
  /** Waits between load attempts; defaults to a blocking sleep. */
  sleep?: (ms: number) => void;
}

export function checkLabel(label: string): string {
  if (!JOB_LABEL.test(label))
    throw new Error(
      `job label ${JSON.stringify(label.slice(0, 60))} is not valid`,
    );
  return label;
}

/** Throws why a job's definition cannot be written. */
export function checkJob(job: JobDefinition) {
  for (const [name, value] of Object.entries(job.limits ?? {})) {
    if (
      !['nice', 'cpuQuotaPct', 'memoryMaxGb'].includes(name) ||
      (value !== undefined &&
        (!Number.isSafeInteger(value) ||
          value < (name === 'nice' ? 0 : 1) ||
          (name === 'nice' && value > 19)))
    )
      throw Error('invalid job limit ' + name);
  }
  checkLabel(job.label);
  if (job.command.length === 0 || !isAbsolute(job.command[0]!))
    throw new Error(`${job.label}: the program must be an absolute path`);
  if (!isAbsolute(job.log))
    throw new Error(`${job.label}: the log must be an absolute path`);
  if (job.workingDirectory !== undefined && !isAbsolute(job.workingDirectory))
    throw new Error(`${job.label}: the working directory must be absolute`);
  const seconds =
    'every' in job.schedule
      ? job.schedule.every
      : job.schedule.keepAlive.throttle;
  if (!Number.isSafeInteger(seconds) || seconds < 1)
    throw new Error(
      `${job.label}: ${seconds} is not a whole number of seconds`,
    );
  const seen = new Set<string>();
  for (const [name, value] of job.env) {
    if (!ENV_NAME.test(name))
      throw new Error(
        `${job.label}: ${JSON.stringify(name.slice(0, 40))} is not a variable name`,
      );
    if (seen.has(name)) throw new Error(`${job.label}: ${name} is given twice`);
    seen.add(name);
    if (/[\0\n\r]/.test(value))
      throw new Error(`${job.label}: ${name} has a line break`);
  }
  for (const text of [...job.command, job.log, job.workingDirectory ?? ''])
    if (/[\0\n\r]/.test(text))
      throw new Error(`${job.label}: a path or argument has a line break`);
}

/** Writes a file through a temporary name, so a reader never sees half of it. */
export function writeDefinition(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, content, { mode: 0o644, flag: 'wx' });
  chmodSync(temporary, 0o644);
  renameSync(temporary, path);
}

/** A definition's text, or null when it is not a regular file of a sane size. */
export function readDefinition(path: string): string | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_DEFINITION_BYTES) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

export function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The labels of the files in `dir` that end in `suffix`. */
export function labelsIn(dir: string, suffix: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(suffix))
    .map((name) => name.slice(0, -suffix.length))
    .filter((label) => JOB_LABEL.test(label))
    .sort();
}

export function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The first line a failed command gave, for a message. */
export function reason(result: ReturnType<Runner>): string {
  return (
    (result.stderr.trim() || result.stdout.trim()).split('\n')[0]?.trim() ||
    `exit ${result.code}`
  ).slice(0, 220);
}
