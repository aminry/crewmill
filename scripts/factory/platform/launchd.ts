// The scheduler on macOS: launchd agents in the user's GUI domain, one
// property list per job in ~/Library/LaunchAgents.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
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

const LOAD_ATTEMPTS = 5;
const UNLOAD_CHECKS = 10;

const escapeXml = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where a launchd agent's property list goes. */
export function launchdPlistPath(userHome: string, label: string) {
  return join(
    userHome,
    'Library',
    'LaunchAgents',
    `${checkLabel(label)}.plist`,
  );
}

/** Read one string key from a launchd XML plist's EnvironmentVariables. */
export function readPlistEnv(plistText: string, key: string): string | null {
  const withoutComments = plistText.replace(/<!--[\s\S]*?-->/g, '');
  const match = new RegExp(
    `<key>${escapeRegex(key)}</key>\\s*<string>([^<]*)</string>`,
  ).exec(withoutComments);
  return match ? match[1]!.trim() || null : null;
}

/** A job's property list, in the form the factory's installers always wrote. */
export function renderPlist(job: JobDefinition): string {
  checkJob(job);
  const string = (text: string) => `<string>${escapeXml(text)}</string>`;
  // A shell script and its path fit on one line; a longer command gets one line per argument.
  const program =
    job.command.length <= 2
      ? `  <array>${job.command.map(string).join('')}</array>`
      : [
          '  <array>',
          ...job.command.map((arg) => `    ${string(arg)}`),
          '  </array>',
        ].join('\n');
  const schedule =
    'every' in job.schedule
      ? [
          `  <key>StartInterval</key><integer>${job.schedule.every}</integer>`,
          '  <key>RunAtLoad</key><true/>',
        ]
      : [
          '  <key>RunAtLoad</key><true/>',
          '  <key>KeepAlive</key><true/>',
          `  <key>ThrottleInterval</key><integer>${job.schedule.keepAlive.throttle}</integer>`,
        ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>${string(job.label)}`,
    ...(job.limits?.nice
      ? [`  <key>Nice</key><integer>${job.limits.nice}</integer>`]
      : []),
    '  <key>ProgramArguments</key>',
    program,
    ...(job.workingDirectory === undefined
      ? []
      : [`  <key>WorkingDirectory</key>${string(job.workingDirectory)}`]),
    ...schedule,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...job.env.map(([name, value]) => `    <key>${name}</key>${string(value)}`),
    '  </dict>',
    `  <key>StandardOutPath</key>${string(job.log)}`,
    `  <key>StandardErrorPath</key>${string(job.log)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** launchd's record of a job's runs, from `launchctl print`. */
export function parseLaunchctlPrint(text: string): JobState {
  const runs = /^\truns = (\d+)\s*$/m.exec(text);
  const exit = /^\tlast exit code = (-?\d+)\b/m.exec(text);
  const running = /^\tstate = running\s*$/m.test(text);
  const properties = /^\tproperties = (.+)$/m.exec(text)?.[1];
  return {
    runs: runs ? Number(runs[1]) : null,
    lastExit: exit ? Number(exit[1]) : null,
    signal: /^\tlast terminating signal = \S/m.test(text),
    running,
    pid: running ? /^\tpid = ([1-9]\d*)\s*$/m.exec(text)?.[1] : undefined,
    keepAlive: properties?.split(' | ').includes('keepalive') ?? false,
    log: /^\tstdout path = (.+)$/m.exec(text)?.[1],
  };
}

export function launchdScheduler(deps: SchedulerDeps): Scheduler {
  const dir = join(deps.userHome, 'Library', 'LaunchAgents');
  const domain = `gui/${deps.uid}`;
  const sleep = deps.sleep ?? sleepSync;
  const run = (args: string[], timeoutMs?: number) =>
    deps.run('launchctl', args, {
      ...(deps.env ? { env: deps.env } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    });
  const path = (label: string) => launchdPlistPath(deps.userHome, label);
  const print = (label: string) =>
    run(['print', `${domain}/${checkLabel(label)}`], 2000);

  return {
    kind: 'launchd',
    dir,
    noun: 'launchd agent',
    definitionPath: path,
    defined: (label) => isRegularFile(path(label)),
    labels: () => labelsIn(dir, '.plist'),
    render: renderPlist,

    install(job) {
      const plist = path(job.label);
      writeDefinition(plist, renderPlist(job));
      const lint = deps.run(
        'plutil',
        ['-lint', '-s', plist],
        deps.env ? { env: deps.env } : undefined,
      );
      if (lint.code !== 0)
        throw new Error(
          `${plist} is not a valid property list: ${reason(lint)}`,
        );
      // An agent loaded from an older plist keeps it until it is booted out.
      run(['bootout', `${domain}/${job.label}`]);
      // bootout finishes in the background, so a bootstrap right after it can fail for a moment.
      for (let attempt = 1; ; attempt += 1) {
        const loaded = run(['bootstrap', domain, plist]);
        if (loaded.code === 0) return;
        if (attempt >= LOAD_ATTEMPTS)
          throw new Error(
            `launchctl bootstrap ${domain} ${plist} failed: ${reason(loaded)}`,
          );
        sleep(1000);
      }
    },

    remove(label) {
      run(['bootout', `${domain}/${checkLabel(label)}`]);
      for (let check = 1; print(label).code === 0; check += 1) {
        if (check >= UNLOAD_CHECKS)
          throw new Error(`could not unload ${label}`);
        sleep(500);
      }
      rmSync(path(label), { force: true });
    },

    loaded: (label) => print(label).code === 0,

    read(label): JobRead {
      const printed = print(label);
      if (printed.code !== 0) return { ok: false, error: reason(printed) };
      return { ok: true, state: parseLaunchctlPrint(printed.stdout) };
    },

    env(label, key) {
      const text = readDefinition(path(label));
      return text === null ? null : readPlistEnv(text, key);
    },

    interval(label) {
      const interval = deps.run(
        '/usr/bin/plutil',
        ['-extract', 'StartInterval', 'raw', path(label)],
        { timeoutMs: 2000 },
      );
      const seconds = Number(interval.stdout.trim());
      return interval.code === 0 && Number.isFinite(seconds) ? seconds : 0;
    },

    loadCommand: (label) => `launchctl bootstrap ${domain} ${path(label)}`,
    inspectCommand: (label) => `launchctl print ${domain}/${checkLabel(label)}`,
  };
}
