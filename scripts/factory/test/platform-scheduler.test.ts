// The scheduler interface (platform/): launchd's property lists and records,
// systemd's units and records, and the installers' command line, without a
// real launchd or systemd.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  createScheduler,
  jobDefinitionPath,
  jobTempDir,
  schedulerKind,
  type JobDefinition,
} from '../platform/index.ts';
import {
  launchdScheduler,
  parseLaunchctlPrint,
  renderPlist,
} from '../platform/launchd.ts';
import { parseInstall } from '../platform/scheduler-cli.ts';
import {
  exitRecordPath,
  parseExitRecord,
  parseSystemctlShow,
  renderUnit,
  systemdScheduler,
  unitWords,
} from '../platform/systemd.ts';
import type { Runner, RunResult } from '../runner.ts';

const ok: RunResult = { code: 0, stdout: '', stderr: '' };

const watchJob: JobDefinition = {
  label: 'io.github.crewmill.watch',
  command: ['/bin/bash', '/srv/crewmill/app/scripts/factory/watch/tick.sh'],
  schedule: { every: 120 },
  env: [
    ['PATH', '/opt/bin:/usr/bin:/bin:/usr/sbin:/sbin'],
    ['FACTORY_HOME', '/srv/crewmill'],
    ['FACTORY_PRODUCT_DIR', '/srv/crewmill/product'],
  ],
  log: '/srv/crewmill/watch.log',
};

/** A runner that records each command and answers from `answer`. */
function recorder(
  answer: (command: string, args: string[]) => RunResult = () => ok,
) {
  const calls: string[] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  const run: Runner = (command, args, options) => {
    calls.push([command, ...args].join(' '));
    envs.push(options?.env);
    return answer(command, args);
  };
  return { run, calls, envs };
}

describe('schedulerKind', () => {
  test('is launchd on macOS and systemd on Linux, unless FACTORY_SCHEDULER names one', () => {
    expect(schedulerKind({}, 'darwin')).toBe('launchd');
    expect(schedulerKind({}, 'linux')).toBe('systemd');
    expect(schedulerKind({ FACTORY_SCHEDULER: 'systemd' }, 'darwin')).toBe(
      'systemd',
    );
    expect(schedulerKind({ FACTORY_SCHEDULER: 'launchd' }, 'linux')).toBe(
      'launchd',
    );
    expect(() => schedulerKind({ FACTORY_SCHEDULER: 'cron' }, 'linux')).toThrow(
      /FACTORY_SCHEDULER is "cron": use launchd or systemd/,
    );
    expect(() => schedulerKind({}, 'win32')).toThrow(/not win32/);
  });

  test('names each job definition where its scheduler keeps it', () => {
    expect(
      jobDefinitionPath('/srv/user', 'io.example.collect', {
        FACTORY_SCHEDULER: 'launchd',
      }),
    ).toBe('/srv/user/Library/LaunchAgents/io.example.collect.plist');
    expect(
      jobDefinitionPath('/srv/user', 'io.example.collect', {
        FACTORY_SCHEDULER: 'systemd',
      }),
    ).toBe('/srv/user/.config/systemd/user/io.example.collect.service');
    expect(
      jobDefinitionPath('/srv/user', 'io.example.collect', {
        FACTORY_SCHEDULER: 'systemd',
        XDG_CONFIG_HOME: '/cfg',
      }),
    ).toBe('/cfg/systemd/user/io.example.collect.service');
    expect(() =>
      jobDefinitionPath('/srv/user', '../x', { FACTORY_SCHEDULER: 'systemd' }),
    ).toThrow(/not valid/);
  });

  test("gives a launchd job macOS's per-user temporary folder, and a systemd job /tmp", () => {
    const { run, calls } = recorder(() => ({
      ...ok,
      stdout: '/var/folders/x/T/\n',
    }));
    expect(jobTempDir(run, 'launchd')).toBe('/var/folders/x/T/');
    expect(calls).toEqual(['getconf DARWIN_USER_TEMP_DIR']);
    expect(jobTempDir(run, 'systemd')).toBe('/tmp');
    expect(calls).toHaveLength(1);
  });
});

describe('launchd', () => {
  test('writes the property list the installers always wrote', () => {
    expect(renderPlist(watchJob)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>io.github.crewmill.watch</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>/srv/crewmill/app/scripts/factory/watch/tick.sh</string></array>
  <key>StartInterval</key><integer>120</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>FACTORY_HOME</key><string>/srv/crewmill</string>
    <key>FACTORY_PRODUCT_DIR</key><string>/srv/crewmill/product</string>
  </dict>
  <key>StandardOutPath</key><string>/srv/crewmill/watch.log</string>
  <key>StandardErrorPath</key><string>/srv/crewmill/watch.log</string>
</dict>
</plist>
`);
  });

  test('keeps a kept-alive job running from its folder, and escapes what XML would read', () => {
    const text = renderPlist({
      label: 'io.example.agents',
      command: ['/opt/node', '--flag', '/a&b/<main>.ts'],
      schedule: { keepAlive: { throttle: 10 } },
      env: [['NAME', 'a "quoted" & <tagged> value']],
      log: '/h/agents.log',
      workingDirectory: '/h',
    });
    expect(text).toContain(
      '  <array>\n    <string>/opt/node</string>\n    <string>--flag</string>\n    <string>/a&amp;b/&lt;main&gt;.ts</string>\n  </array>',
    );
    expect(text).toContain('  <key>WorkingDirectory</key><string>/h</string>');
    expect(text).toContain(
      '  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>10</integer>',
    );
    expect(text).not.toContain('StartInterval');
    expect(text).toContain(
      '<key>NAME</key><string>a &quot;quoted&quot; &amp; &lt;tagged&gt; value</string>',
    );
  });

  test('refuses a job it could not write faithfully', () => {
    expect(() => renderPlist({ ...watchJob, label: 'bad label' })).toThrow(
      /not valid/,
    );
    expect(() => renderPlist({ ...watchJob, command: ['bash'] })).toThrow(
      /absolute path/,
    );
    expect(() => renderPlist({ ...watchJob, schedule: { every: 0 } })).toThrow(
      /seconds/,
    );
    expect(() => renderPlist({ ...watchJob, env: [['A', 'x\ny']] })).toThrow(
      /line break/,
    );
    expect(() =>
      renderPlist({
        ...watchJob,
        env: [
          ['A', '1'],
          ['A', '2'],
        ],
      }),
    ).toThrow(/given twice/);
  });

  test("reads launchd's record of a job's runs", () => {
    expect(
      parseLaunchctlPrint(
        '\tstate = running\n\tpid = 42\n\truns = 7\n\tlast exit code = 78: EX_CONFIG\n\tstdout path = /h/x.log\n\tproperties = keepalive | runatload\n',
      ),
    ).toEqual({
      runs: 7,
      lastExit: 78,
      signal: false,
      running: true,
      pid: '42',
      keepAlive: true,
      log: '/h/x.log',
    });
    expect(
      parseLaunchctlPrint(
        '\tstate = not running\n\truns = 2\n\tlast terminating signal = Killed: 9\n',
      ),
    ).toMatchObject({
      runs: 2,
      lastExit: null,
      signal: true,
      running: false,
      pid: undefined,
    });
    expect(parseLaunchctlPrint('')).toMatchObject({
      runs: null,
      lastExit: null,
      running: false,
    });
  });

  test('installs by booting the old job out and loading the new plist, retrying while bootout finishes', () => {
    const userHome = testTempDir('launchd-');
    let refusals = 2;
    const { run, calls } = recorder((command, args) =>
      command === 'launchctl' && args[0] === 'bootstrap' && refusals-- > 0
        ? {
            code: 5,
            stdout: '',
            stderr: 'Bootstrap failed: 5: Input/output error',
          }
        : ok,
    );
    const slept: number[] = [];
    const scheduler = launchdScheduler({
      run,
      userHome,
      uid: 501,
      sleep: (ms) => slept.push(ms),
    });
    scheduler.install(watchJob);
    const plist = join(
      userHome,
      'Library/LaunchAgents/io.github.crewmill.watch.plist',
    );
    expect(readFileSync(plist, 'utf8')).toBe(renderPlist(watchJob));
    expect(calls).toEqual([
      `plutil -lint -s ${plist}`,
      'launchctl bootout gui/501/io.github.crewmill.watch',
      `launchctl bootstrap gui/501 ${plist}`,
      `launchctl bootstrap gui/501 ${plist}`,
      `launchctl bootstrap gui/501 ${plist}`,
    ]);
    expect(slept).toEqual([1000, 1000]);
    expect(scheduler.env('io.github.crewmill.watch', 'FACTORY_HOME')).toBe(
      '/srv/crewmill',
    );
    expect(scheduler.labels()).toEqual(['io.github.crewmill.watch']);
  });

  test('removing a job that stays loaded fails and keeps its plist', () => {
    const userHome = testTempDir('launchd-');
    const { run } = recorder();
    const scheduler = launchdScheduler({
      run,
      userHome,
      uid: 501,
      sleep: () => {},
    });
    scheduler.install(watchJob);
    expect(() => scheduler.remove(watchJob.label)).toThrow(
      /could not unload io.github.crewmill.watch/,
    );
    expect(scheduler.defined(watchJob.label)).toBe(true);
  });
});

describe('systemd', () => {
  const record = '/srv/state/crewmill/jobs/io.github.crewmill.watch.exit';

  test('writes a service systemd restarts the interval after each pass', () => {
    expect(renderUnit(watchJob, record))
      .toBe(`# The factory job io.github.crewmill.watch, written by its installer: run the installer again to change it.
[Unit]
Description=io.github.crewmill.watch
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart="/bin/bash" "/srv/crewmill/app/scripts/factory/watch/tick.sh"
WorkingDirectory=/
Environment="PATH=/opt/bin:/usr/bin:/bin:/usr/sbin:/sbin"
Environment="FACTORY_HOME=/srv/crewmill"
Environment="FACTORY_PRODUCT_DIR=/srv/crewmill/product"
StandardOutput=append:/srv/crewmill/watch.log
StandardError=append:/srv/crewmill/watch.log
Restart=always
RestartSec=120
KillMode=process
ExecStopPost=/bin/sh -c 'printf "%%s %%s\\n" "$$EXIT_CODE" "$$EXIT_STATUS" > "$$1"' sh "${record}"

[X-Crewmill]
Interval=120
ExitRecord=${record}

[Install]
WantedBy=default.target
`);
  });

  test('quotes what systemd would expand, and reads the same values back', () => {
    const tricky = 'a "b" \\c 50% $HOME ${X}';
    const text = renderUnit(
      {
        label: 'io.example.agents',
        command: ['/opt/node', tricky],
        schedule: { keepAlive: { throttle: 10 } },
        env: [['TRICKY', tricky]],
        log: '/h/a%b.log',
        workingDirectory: '/h/w%d',
      },
      '/r/x.exit',
    );
    expect(text).toContain(
      'ExecStart="/opt/node" "a \\"b\\" \\\\c 50%% $$HOME $${X}"',
    );
    expect(text).toContain(
      'Environment="TRICKY=a \\"b\\" \\\\c 50%% $HOME ${X}"',
    );
    expect(text).toContain('WorkingDirectory=/h/w%%d');
    expect(text).toContain('StandardOutput=append:/h/a%%b.log');
    expect(text).toContain('[X-Crewmill]\nKeepAlive=10\n');
    expect(text).toContain('RestartSec=10');
    expect(unitWords('"TRICKY=a \\"b\\" \\\\c 50%% $HOME ${X}"')).toEqual([
      `TRICKY=${tricky}`,
    ]);
    expect(unitWords(`"A=b c" X=%%y 'q r'`)).toEqual(['A=b c', 'X=%y', 'q r']);
  });

  test('refuses an exit record that would end its setting and start another', () => {
    expect(() =>
      renderUnit(watchJob, '/srv/state/x.exit\nExecStartPre=/bin/evil'),
    ).toThrow(/one absolute path/);
    expect(() => renderUnit(watchJob, 'state/x.exit')).toThrow(
      /one absolute path/,
    );
  });

  test("reads systemd's record of a pass, and the last exit from the record while a pass runs", () => {
    const show = (fields: Record<string, string>) =>
      Object.entries({
        LoadState: 'loaded',
        ActiveState: 'active',
        SubState: 'running',
        MainPID: '0',
        NRestarts: '0',
        ExecMainCode: '0',
        ExecMainStatus: '0',
        ExecMainStartTimestampMonotonic: '0',
        ...fields,
      })
        .map(([key, value]) => `${key}=${value}`)
        .join('\n');
    const unit = { keepAlive: false, log: '/h/w.log' };
    // The fourth pass runs; the third exited 3.
    expect(
      parseSystemctlShow(
        show({
          MainPID: '77',
          NRestarts: '3',
          ExecMainStartTimestampMonotonic: '99',
        }),
        'exited 3\n',
        unit,
      ),
    ).toEqual({
      runs: 4,
      lastExit: 3,
      signal: false,
      running: true,
      pid: '77',
      keepAlive: false,
      log: '/h/w.log',
    });
    // Waiting for the next pass, systemd itself has the exit.
    expect(
      parseSystemctlShow(
        show({
          ActiveState: 'activating',
          SubState: 'auto-restart',
          NRestarts: '1',
          ExecMainCode: '1',
          ExecMainStatus: '0',
          ExecMainStartTimestampMonotonic: '99',
        }),
        'exited 3\n',
        unit,
      ),
    ).toMatchObject({
      runs: 2,
      lastExit: 0,
      signal: false,
      running: false,
      pid: undefined,
    });
    // Killed by a signal.
    expect(
      parseSystemctlShow(
        show({
          ActiveState: 'activating',
          SubState: 'auto-restart',
          ExecMainCode: '2',
          ExecMainStatus: '9',
          ExecMainStartTimestampMonotonic: '99',
        }),
        null,
        unit,
      ),
    ).toMatchObject({ runs: 1, lastExit: 9, signal: true });
    // Loaded, not started yet.
    expect(
      parseSystemctlShow(
        show({ ActiveState: 'activating', SubState: 'start' }),
        null,
        unit,
      ),
    ).toMatchObject({
      runs: 0,
      lastExit: null,
    });
    // Not loaded: stopped, or no such unit.
    expect(
      parseSystemctlShow(
        show({ ActiveState: 'inactive', SubState: 'dead' }),
        null,
        unit,
      ),
    ).toBeNull();
    expect(
      parseSystemctlShow(
        show({ LoadState: 'not-found', ActiveState: 'inactive' }),
        null,
        unit,
      ),
    ).toBeNull();
    expect(parseExitRecord('killed TERM\n')).toEqual({
      lastExit: 15,
      signal: true,
    });
    expect(parseExitRecord('dumped 11')).toEqual({
      lastExit: 11,
      signal: true,
    });
    expect(parseExitRecord('nonsense')).toBeNull();
  });

  test('installs by reloading systemd, enabling the unit, and starting it fresh without the last record', () => {
    const userHome = testTempDir('systemd-');
    const recordFile = exitRecordPath(userHome, watchJob.label);
    mkdirSync(join(userHome, '.local/state/crewmill/jobs'), {
      recursive: true,
    });
    writeFileSync(recordFile, 'exited 1\n');
    const { run, calls, envs } = recorder((command, args) => {
      // The stop's own ExecStopPost writes a record, which goes before the start.
      if (args[1] === 'stop') writeFileSync(recordFile, 'killed TERM\n');
      if (args[1] === 'start') expect(existsSync(recordFile)).toBe(false);
      return ok;
    });
    const scheduler = systemdScheduler({
      run,
      userHome,
      uid: 1000,
      env: { HOME: userHome },
    });
    scheduler.install(watchJob);
    const unit = join(
      userHome,
      '.config/systemd/user/io.github.crewmill.watch.service',
    );
    expect(readFileSync(unit, 'utf8')).toBe(renderUnit(watchJob, recordFile));
    expect(calls).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable io.github.crewmill.watch.service',
      'systemctl --user stop io.github.crewmill.watch.service',
      'systemctl --user start io.github.crewmill.watch.service',
    ]);
    // systemctl finds the user's systemd without the session's XDG_RUNTIME_DIR.
    expect(envs[0]?.XDG_RUNTIME_DIR).toBe('/run/user/1000');
    expect(scheduler.env(watchJob.label, 'FACTORY_HOME')).toBe('/srv/crewmill');
    expect(scheduler.env(watchJob.label, 'MISSING')).toBeNull();
    expect(scheduler.interval(watchJob.label)).toBe(120);
    expect(scheduler.labels()).toEqual(['io.github.crewmill.watch']);
    expect(scheduler.loadCommand(watchJob.label)).toBe(
      'systemctl --user enable --now io.github.crewmill.watch.service',
    );
  });

  test('a failed start fails the install with systemctl reason', () => {
    const userHome = testTempDir('systemd-');
    const { run } = recorder((command, args) =>
      args[1] === 'start'
        ? { code: 1, stdout: '', stderr: 'Job for x failed.\nSee more' }
        : ok,
    );
    expect(() =>
      systemdScheduler({ run, userHome, uid: 1000, env: {} }).install(watchJob),
    ).toThrow(
      'systemctl --user start io.github.crewmill.watch.service failed: Job for x failed.',
    );
  });

  test('reads a loaded job, its log and its last exit, and removes it with its record', () => {
    const userHome = testTempDir('systemd-');
    let active = true;
    const { run, calls } = recorder((command, args) => {
      if (args[1] === 'stop') active = false;
      if (args[1] !== 'show') return ok;
      return {
        ...ok,
        stdout: active
          ? 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=55\nNRestarts=2\nExecMainCode=0\nExecMainStatus=0\nExecMainStartTimestampMonotonic=12\n'
          : 'LoadState=loaded\nActiveState=inactive\nSubState=dead\n',
      };
    });
    const scheduler = systemdScheduler({
      run,
      userHome,
      uid: 1000,
      env: { XDG_RUNTIME_DIR: '/run/user/1000' },
      sleep: () => {},
    });
    scheduler.install(watchJob);
    active = true;
    writeFileSync(exitRecordPath(userHome, watchJob.label), 'exited 0\n');
    expect(scheduler.read(watchJob.label)).toEqual({
      ok: true,
      state: {
        runs: 3,
        lastExit: 0,
        signal: false,
        running: true,
        pid: '55',
        keepAlive: false,
        log: '/srv/crewmill/watch.log',
      },
    });
    expect(scheduler.loaded(watchJob.label)).toBe(true);
    calls.length = 0;
    scheduler.remove(watchJob.label);
    expect(calls.slice(0, 3)).toEqual([
      'systemctl --user stop io.github.crewmill.watch.service',
      'systemctl --user disable io.github.crewmill.watch.service',
      expect.stringMatching(
        /^systemctl --user show io.github.crewmill.watch.service --property=LoadState/,
      ),
    ]);
    expect(calls.at(-1)).toBe('systemctl --user daemon-reload');
    expect(scheduler.defined(watchJob.label)).toBe(false);
    expect(existsSync(exitRecordPath(userHome, watchJob.label))).toBe(false);
    expect(scheduler.read(watchJob.label)).toEqual({
      ok: false,
      error: 'io.github.crewmill.watch.service is not loaded',
    });
  });

  test.each([
    [
      'stays loaded',
      {
        ...ok,
        stdout: 'LoadState=loaded\nActiveState=active\nSubState=running\n',
      },
      /^could not unload io.github.crewmill.watch$/,
    ],
    [
      'cannot be asked about',
      {
        code: 1,
        stdout: '',
        stderr: 'Failed to connect to bus: No medium found',
      },
      /could not unload io.github.crewmill.watch: systemctl --user show failed: Failed to connect to bus/,
    ],
  ])(
    'removing a job that %s fails and keeps its unit and its record',
    (_, shown, error) => {
      const userHome = testTempDir('systemd-');
      const { run, calls } = recorder((command, args) =>
        args[1] === 'show' ? shown : ok,
      );
      const slept: number[] = [];
      const scheduler = systemdScheduler({
        run,
        userHome,
        uid: 1000,
        env: {},
        sleep: (ms) => slept.push(ms),
      });
      scheduler.install(watchJob);
      const record = exitRecordPath(userHome, watchJob.label);
      writeFileSync(record, 'exited 0\n');
      calls.length = 0;
      expect(() => scheduler.remove(watchJob.label)).toThrow(error);
      expect(scheduler.defined(watchJob.label)).toBe(true);
      expect(existsSync(record)).toBe(true);
      expect(calls).not.toContain('systemctl --user daemon-reload');
      // Only a job that answers "loaded" is asked again.
      expect(slept).toHaveLength(shown.code === 0 ? 9 : 0);
    },
  );

  test('a removal deletes only its own exit record, never a file the unit names', () => {
    const userHome = testTempDir('systemd-');
    const units = join(userHome, '.config/systemd/user');
    mkdirSync(units, { recursive: true });
    const elsewhere = join(userHome, 'keep.txt');
    writeFileSync(elsewhere, 'kept\n');
    writeFileSync(
      join(units, 'io.github.crewmill.watch.service'),
      renderUnit(watchJob, elsewhere),
    );
    const { run } = recorder((command, args) =>
      args[1] === 'show'
        ? { ...ok, stdout: 'LoadState=not-found\nActiveState=inactive\n' }
        : ok,
    );
    const scheduler = systemdScheduler({ run, userHome, uid: 1000, env: {} });
    // A reader takes the record the unit names.
    expect(scheduler.read(watchJob.label)).toEqual({
      ok: false,
      error: 'io.github.crewmill.watch.service is not loaded',
    });
    scheduler.remove(watchJob.label);
    expect(scheduler.defined(watchJob.label)).toBe(false);
    expect(readFileSync(elsewhere, 'utf8')).toBe('kept\n');
  });

  test('createScheduler picks the scheduler FACTORY_SCHEDULER names', () => {
    const { run } = recorder();
    expect(
      createScheduler({
        run,
        userHome: '/h',
        uid: 1,
        env: { FACTORY_SCHEDULER: 'systemd' },
      }).kind,
    ).toBe('systemd');
    expect(
      createScheduler({
        run,
        userHome: '/h',
        uid: 1,
        env: { FACTORY_SCHEDULER: 'launchd' },
      }).dir,
    ).toBe('/h/Library/LaunchAgents');
  });
});

describe('scheduler-cli.ts install', () => {
  test('reads a job from the command line, in order, passing a set variable on', () => {
    expect(
      parseInstall(
        [
          'io.example.watch',
          '--every',
          '120',
          '--log',
          '/h/watch.log',
          '--env',
          'PATH=/bin:/usr/bin',
          '--env-if-set',
          'FACTORY_INSTALLATION',
          '--env-if-set',
          'UNSET_ONE',
          '--env',
          'EMPTY=',
          '--',
          '/bin/bash',
          '/h/tick.sh',
          '--every',
        ],
        { FACTORY_INSTALLATION: 'demo' },
      ),
    ).toEqual({
      label: 'io.example.watch',
      command: ['/bin/bash', '/h/tick.sh', '--every'],
      schedule: { every: 120 },
      env: [
        ['PATH', '/bin:/usr/bin'],
        ['FACTORY_INSTALLATION', 'demo'],
        ['EMPTY', ''],
      ],
      log: '/h/watch.log',
    });
    expect(
      parseInstall(
        ['x', '--keep-alive', '10', '--log', '/l', '--cwd', '/w', '--', '/n'],
        {},
      ),
    ).toMatchObject({
      schedule: { keepAlive: { throttle: 10 } },
      workingDirectory: '/w',
    });
  });

  test('refuses a job without a schedule, a log or a program', () => {
    expect(() => parseInstall(['x', '--log', '/l', '--', '/n'], {})).toThrow(
      /--every or --keep-alive/,
    );
    expect(() => parseInstall(['x', '--every', '5', '--', '/n'], {})).toThrow(
      /--log/,
    );
    expect(() =>
      parseInstall(['x', '--every', '5', '--log', '/l'], {}),
    ).toThrow(/after --/);
    expect(() =>
      parseInstall(['x', '--every', 'soon', '--log', '/l', '--', '/n'], {}),
    ).toThrow(/whole number/);
    expect(() =>
      parseInstall(
        ['x', '--every', '5', '--keep-alive', '5', '--log', '/l', '--', '/n'],
        {},
      ),
    ).toThrow(/one of/);
    expect(() =>
      parseInstall(
        ['x', '--env', 'NOVALUE', '--every', '5', '--log', '/l', '--', '/n'],
        {},
      ),
    ).toThrow(/NAME=value/);
  });
});

test('runner resource limits are validated before rendering', () => {
  const job: JobDefinition = {
    label: 'crewmill.runner.test',
    command: ['/bin/node', 'serve', 'test'],
    schedule: { keepAlive: { throttle: 10 } },
    env: [],
    log: '/scratch/runner.log',
    limits: { nice: 5, cpuQuotaPct: 150, memoryMaxGb: 4 },
  };
  const unit = renderUnit(job, '/scratch/exit');
  for (const line of [
    'CPUQuota=150%',
    'MemoryMax=4G',
    'Nice=5',
    'KillMode=process',
  ])
    expect(unit).toContain(line);
  expect(renderPlist(job)).toMatch(/<key>Nice<\/key>\s*<integer>5<\/integer>/);
  for (const limits of [
    { nice: 20 },
    { cpuQuotaPct: 0 },
    { memoryMaxGb: -1 },
    { typo: 1, nice: 1 },
  ]) {
    expect(() => renderUnit({ ...job, limits }, '/scratch/exit')).toThrow();
  }
});
