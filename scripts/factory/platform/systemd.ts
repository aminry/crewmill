// The scheduler on Linux: systemd user units, one `<label>.service` per job in
// ~/.config/systemd/user, run by the user's own systemd (`systemctl --user`).
//
// A scheduled job is a service that systemd starts again `RestartSec` after
// each pass ends (`Restart=always`), so `NRestarts` counts its passes as
// launchd's `runs` does, where a timer keeps no count. launchd counts its
// interval from a pass's start, systemd from its end. A job that runs all the
// time is the same service with a short `RestartSec`. Each pass's exit is
// written to a small record by `ExecStopPost`, since systemd forgets the last
// exit as the next pass starts, and launchd keeps it.
//
// `KillMode=process` stops only the job's own process, as launchd does, so a
// session or a server a pass started in a process group of its own outlives
// the pass and a reinstall. User units stop at logout unless the user lingers
// (`loginctl enable-linger`), which the installer says.
import { constants } from 'node:os';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  checkJob,
  checkLabel,
  isRegularFile,
  labelsIn,
  readDefinition,
  reason,
  sleepSync,
  writeDefinition,
  type JobDefinition,
  type JobRead,
  type JobState,
  type Scheduler,
  type SchedulerDeps,
} from './scheduler.ts';

const UNLOAD_CHECKS = 10;
const SHOWN = [
  'LoadState',
  'ActiveState',
  'SubState',
  'MainPID',
  'NRestarts',
  'ExecMainCode',
  'ExecMainStatus',
  'ExecMainStartTimestampMonotonic',
];
/** systemd's `ExecMainCode`: how the last main process ended (CLD_* in waitid(2)). */
const EXITED = 1;
const KILLED = 2;
const DUMPED = 3;

export const unitName = (label: string) => `${checkLabel(label)}.service`;

/** Where a job's unit goes: the user's own systemd unit folder. */
export function systemdUnitDir(userHome: string, env: NodeJS.ProcessEnv = {}) {
  const config = env.XDG_CONFIG_HOME?.startsWith('/')
    ? env.XDG_CONFIG_HOME
    : join(userHome, '.config');
  return join(config, 'systemd', 'user');
}

/** Where a job's last exit is recorded. */
export function exitRecordPath(userHome: string, label: string) {
  return join(
    userHome,
    '.local',
    'state',
    'crewmill',
    'jobs',
    `${checkLabel(label)}.exit`,
  );
}

/** One word of a unit file: quoted, with specifiers (`%`) and, in a command, variables (`$`) left alone. */
function quote(text: string, command = false) {
  let escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%');
  if (command) escaped = escaped.replace(/\$/g, '$$$$');
  return `"${escaped}"`;
}

/** A path in a setting that takes one unquoted path. */
const path = (text: string) => text.replace(/%/g, '%%');

/** A job's service unit. */
export function renderUnit(job: JobDefinition, exitRecord: string): string {
  checkJob(job);
  // A line break would end the setting and start another.
  if (!exitRecord.startsWith('/') || /[\0\n\r]/.test(exitRecord))
    throw new Error(`${job.label}: the exit record must be one absolute path`);
  const keepAlive = 'keepAlive' in job.schedule;
  const seconds =
    'every' in job.schedule
      ? job.schedule.every
      : job.schedule.keepAlive.throttle;
  // ExecStopPost runs after every pass, with how it ended in EXIT_CODE and EXIT_STATUS.
  const record = `/bin/sh -c 'printf "%%s %%s\\n" "$$EXIT_CODE" "$$EXIT_STATUS" > "$$1"' sh ${quote(exitRecord, true)}`;
  return [
    `# The factory job ${job.label}, written by its installer: run the installer again to change it.`,
    '[Unit]',
    `Description=${job.label}`,
    // launchd never gives up on a job; neither does this.
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${job.command.map((arg) => quote(arg, true)).join(' ')}`,
    // launchd starts a job in /.
    `WorkingDirectory=${path(job.workingDirectory ?? '/')}`,
    ...job.env.map(
      ([name, value]) => `Environment=${quote(`${name}=${value}`)}`,
    ),
    `StandardOutput=append:${path(job.log)}`,
    `StandardError=append:${path(job.log)}`,
    'Restart=always',
    `RestartSec=${seconds}`,
    ...(job.limits?.cpuQuotaPct ? [`CPUQuota=${job.limits.cpuQuotaPct}%`] : []),
    ...(job.limits?.memoryMaxGb
      ? [`MemoryMax=${job.limits.memoryMaxGb}G`]
      : []),
    ...(job.limits?.nice ? [`Nice=${job.limits.nice}`] : []),
    'KillMode=process',
    `ExecStopPost=${record}`,
    '',
    '[X-Crewmill]',
    keepAlive ? `KeepAlive=${seconds}` : `Interval=${seconds}`,
    `ExitRecord=${exitRecord}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** The words of a unit file's value: quotes removed, escapes and `%%` undone. */
export function unitWords(value: string): string[] {
  const words: string[] = [];
  let index = 0;
  while (index < value.length) {
    while (value[index] === ' ' || value[index] === '\t') index += 1;
    if (index >= value.length) break;
    let word = '';
    const quoteChar =
      value[index] === '"' || value[index] === "'" ? value[index] : null;
    if (quoteChar) index += 1;
    for (; index < value.length; index += 1) {
      const char = value[index]!;
      if (quoteChar ? char === quoteChar : char === ' ' || char === '\t') {
        if (quoteChar) index += 1;
        break;
      }
      if (char === '\\' && index + 1 < value.length) {
        index += 1;
        word += value[index];
      } else if (char === '%' && value[index + 1] === '%') {
        index += 1;
        word += '%';
      } else word += char;
    }
    words.push(word);
  }
  return words;
}

/** The values a unit file gives `key` in `section`, in order. */
export function unitValues(
  text: string,
  section: string,
  key: string,
): string[] {
  const values: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed === '')
      continue;
    const heading = /^\[(.+)\]$/.exec(trimmed);
    if (heading) {
      current = heading[1]!;
      continue;
    }
    if (current !== section) continue;
    const at = trimmed.indexOf('=');
    if (at > 0 && trimmed.slice(0, at).trim() === key)
      values.push(trimmed.slice(at + 1).trim());
  }
  return values;
}

function parseShow(text: string): Record<string, string> {
  const shown: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) shown[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  return shown;
}

/** How the last pass ended, from the record ExecStopPost wrote: `exited 0`, `killed TERM`. */
export function parseExitRecord(
  text: string,
): Pick<JobState, 'lastExit' | 'signal'> | null {
  const match = /^(exited|killed|dumped) (\S+)\s*$/.exec(text.trim());
  if (!match) return null;
  if (match[1] === 'exited') {
    const code = Number(match[2]);
    return Number.isSafeInteger(code)
      ? { lastExit: code, signal: false }
      : null;
  }
  const name = match[2]!;
  const number = /^\d+$/.test(name)
    ? Number(name)
    : (constants.signals as Record<string, number>)[`SIG${name}`];
  return { lastExit: number ?? null, signal: true };
}

/** The runs systemd reports for a loaded unit, as launchd's are read. */
export function parseSystemctlShow(
  text: string,
  record: string | null,
  unit: Pick<JobState, 'keepAlive' | 'log'>,
): JobState | null {
  const shown = parseShow(text);
  if (
    shown.LoadState !== 'loaded' ||
    !shown.ActiveState ||
    shown.ActiveState === 'inactive'
  )
    return null;
  const started = Number(shown.ExecMainStartTimestampMonotonic) > 0;
  const restarts = Number(shown.NRestarts);
  const pid = /^[1-9]\d*$/.test(shown.MainPID ?? '')
    ? shown.MainPID
    : undefined;
  const running =
    shown.ActiveState === 'active' && shown.SubState === 'running' && !!pid;
  const code = Number(shown.ExecMainCode);
  const status = Number(shown.ExecMainStatus);
  // While a pass runs, systemd has forgotten the last one's exit; the record has it.
  const ended =
    code === EXITED && Number.isSafeInteger(status)
      ? { lastExit: status, signal: false }
      : (code === KILLED || code === DUMPED) && Number.isSafeInteger(status)
        ? { lastExit: status, signal: true }
        : record === null
          ? null
          : parseExitRecord(record);
  return {
    runs: !started ? 0 : Number.isSafeInteger(restarts) ? restarts + 1 : null,
    lastExit: ended?.lastExit ?? null,
    signal: ended?.signal ?? false,
    running,
    pid: running ? pid : undefined,
    ...unit,
  };
}

/** Whether the user's units keep running after they log out, or null when unknown. */
export function lingers(deps: SchedulerDeps): boolean | null {
  const user = deps.env?.USER ?? process.env.USER;
  const shown = deps.run(
    'loginctl',
    ['show-user', user || String(deps.uid), '--property=Linger'],
    { timeoutMs: 5000, ...(deps.env ? { env: deps.env } : {}) },
  );
  if (shown.code !== 0) return null;
  const linger = /^Linger=(yes|no)\s*$/m.exec(shown.stdout)?.[1];
  return linger === undefined ? null : linger === 'yes';
}

/**
 * The environment `systemctl --user` runs in. It finds the user's systemd
 * through XDG_RUNTIME_DIR, which a job's environment, a CI step and some
 * remote shells do not have, so a missing one is the user's own
 * `/run/user/<uid>`.
 */
export function systemctlEnv(
  env: NodeJS.ProcessEnv,
  uid: number,
): NodeJS.ProcessEnv {
  return env.XDG_RUNTIME_DIR
    ? env
    : { ...env, XDG_RUNTIME_DIR: `/run/user/${uid}` };
}

export function systemdScheduler(deps: SchedulerDeps): Scheduler {
  const env = deps.env ?? process.env;
  const dir = systemdUnitDir(deps.userHome, env);
  const sleep = deps.sleep ?? sleepSync;
  const userEnv = systemctlEnv(env, deps.uid);
  const systemctl = (args: string[]) =>
    deps.run('systemctl', ['--user', ...args], {
      timeoutMs: 30_000,
      env: userEnv,
    });
  const unitPath = (label: string) => join(dir, unitName(label));
  const unitText = (label: string) => readDefinition(unitPath(label));
  const exitRecord = (label: string) => {
    const text = unitText(label);
    const named =
      text === null
        ? undefined
        : unitValues(text, 'X-Crewmill', 'ExitRecord')[0];
    return named?.startsWith('/')
      ? named
      : exitRecordPath(deps.userHome, label);
  };
  const must = (args: string[]) => {
    const result = systemctl(args);
    if (result.code !== 0)
      throw new Error(
        `systemctl --user ${args.join(' ')} failed: ${reason(result)}`,
      );
  };

  // What systemd says of a job; `answered` is false when systemctl itself
  // failed (no user bus, a wrong XDG_RUNTIME_DIR), since `show` of a unit that
  // does not exist still exits 0.
  const probe = (
    label: string,
  ): { answered: false; error: string } | { answered: true; read: JobRead } => {
    const shown = systemctl([
      'show',
      unitName(label),
      ...SHOWN.map((name) => `--property=${name}`),
    ]);
    if (shown.code !== 0) return { answered: false, error: reason(shown) };
    return { answered: true, read: readShown(label, shown.stdout) };
  };

  const readShown = (label: string, shown: string): JobRead => {
    const text = unitText(label);
    const output =
      text === null
        ? undefined
        : unitValues(text, 'Service', 'StandardOutput')[0];
    const state = parseSystemctlShow(shown, readDefinition(exitRecord(label)), {
      keepAlive:
        text !== null && unitValues(text, 'X-Crewmill', 'KeepAlive').length > 0,
      log: output?.startsWith('append:')
        ? output.slice('append:'.length).replace(/%%/g, '%')
        : undefined,
    });
    return state
      ? { ok: true, state }
      : { ok: false, error: `${unitName(label)} is not loaded` };
  };

  const read = (label: string): JobRead => {
    const probed = probe(label);
    return probed.answered ? probed.read : { ok: false, error: probed.error };
  };

  return {
    kind: 'systemd',
    dir,
    noun: 'systemd user unit',
    definitionPath: unitPath,
    defined: (label) => isRegularFile(unitPath(label)),
    labels: () => labelsIn(dir, '.service'),
    render: (job) => renderUnit(job, exitRecordPath(deps.userHome, job.label)),

    install(job) {
      const record = exitRecordPath(deps.userHome, job.label);
      writeDefinition(unitPath(job.label), renderUnit(job, record));
      mkdirSync(dirname(record), { recursive: true, mode: 0o700 });
      must(['daemon-reload']);
      must(['enable', unitName(job.label)]);
      // Stopped first, so the record of the pass it stops goes before the new runs start.
      systemctl(['stop', unitName(job.label)]);
      rmSync(record, { force: true });
      must(['start', unitName(job.label)]);
    },

    remove(label) {
      const existed = isRegularFile(unitPath(label));
      systemctl(['stop', unitName(label)]);
      systemctl(['disable', unitName(label)]);
      for (let check = 1; ; check += 1) {
        const probed = probe(label);
        // A job systemd cannot be asked about may still be running: keep its unit.
        if (!probed.answered)
          throw new Error(
            `could not unload ${label}: systemctl --user show failed: ${probed.error}`,
          );
        if (!probed.read.ok) break;
        if (check >= UNLOAD_CHECKS)
          throw new Error(`could not unload ${label}`);
        sleep(500);
      }
      rmSync(unitPath(label), { force: true });
      // Only the record this scheduler writes, never a path a unit file names.
      rmSync(exitRecordPath(deps.userHome, label), { force: true });
      if (existed) systemctl(['daemon-reload']);
    },

    loaded: (label) => read(label).ok,
    read,

    env(label, key) {
      const text = unitText(label);
      if (text === null) return null;
      let found: string | null = null;
      for (const value of unitValues(text, 'Service', 'Environment'))
        for (const word of unitWords(value)) {
          const at = word.indexOf('=');
          if (at > 0 && word.slice(0, at) === key)
            found = word.slice(at + 1).trim() || null;
        }
      return found;
    },

    interval(label) {
      const text = unitText(label);
      const seconds = Number(
        text === null ? NaN : unitValues(text, 'X-Crewmill', 'Interval')[0],
      );
      return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
    },

    loadCommand: (label) => `systemctl --user enable --now ${unitName(label)}`,
    inspectCommand: (label) => `systemctl --user status ${unitName(label)}`,
  };
}
