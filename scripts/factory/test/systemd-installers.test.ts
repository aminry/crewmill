import { FACTORY_JOBS } from '../platform/jobs.ts';
// The real installers on Linux: every job goes in as a systemd user unit, with
// stand-ins for systemctl and loginctl, and comes out again.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { install, stub } from './product-pin-fixture.ts';

vi.setConfig({ testTimeout: 180_000 });

test('every job installer writes, loads and removes a systemd user unit', () => {
  const { env, factory, root, bin, run } = install();
  const home = env.FACTORY_HOME;
  const log = join(root, 'systemctl.log');
  // A unit is loaded from its start to its stop, as systemd has it.
  const loaded = join(root, 'loaded');
  mkdirSync(loaded);
  stub(
    bin,
    'systemctl',
    [
      `echo "$*" >> '${log}'`,
      'unit=${3:-}',
      'case $2 in',
      `  start) touch '${loaded}'/"$unit" ;;`,
      `  stop) rm -f '${loaded}'/"$unit" ;;`,
      `  show) if [ -e '${loaded}'/"$unit" ]; then printf 'LoadState=loaded\\nActiveState=active\\nSubState=running\\nMainPID=4242\\nNRestarts=0\\nExecMainCode=0\\nExecMainStatus=0\\nExecMainStartTimestampMonotonic=5\\n'; else printf 'LoadState=loaded\\nActiveState=inactive\\nSubState=dead\\n'; fi ;;`,
      'esac',
    ].join('\n'),
  );
  stub(bin, 'loginctl', 'echo Linger=no');
  stub(bin, 'claude', 'exit 0');
  // getconf DARWIN_USER_TEMP_DIR does not exist on Linux.
  stub(bin, 'getconf', 'exit 1');
  const systemd = { ...env, FACTORY_SCHEDULER: 'systemd' };
  Object.assign(env, systemd);
  const units = join(env.HOME, '.config/systemd/user');
  const unit = (name: string) =>
    join(units, `io.github.crewmill.${name}.service`);
  const product = join(root, 'product-source');
  const bash = (script: string, ...args: string[]) =>
    spawnSync('bash', [join(factory, 'scripts/factory', script), ...args], {
      env: { ...systemd, FACTORY_PRODUCT_DIR: product },
      encoding: 'utf8',
      timeout: 60_000,
    });
  let read = 0;
  /** What systemctl was asked since the last read, without its reads. */
  const asked = () => {
    const all = existsSync(log)
      ? readFileSync(log, 'utf8').split('\n').filter(Boolean)
      : [];
    const fresh = all
      .slice(read)
      .filter((line) => !line.startsWith('--user show'));
    read = all.length;
    return fresh;
  };
  const loads = (name: string) => [
    '--user daemon-reload',
    `--user enable io.github.crewmill.${name}.service`,
    `--user stop io.github.crewmill.${name}.service`,
    `--user start io.github.crewmill.${name}.service`,
  ];
  const removes = (name: string) => [
    `--user stop io.github.crewmill.${name}.service`,
    `--user disable io.github.crewmill.${name}.service`,
    '--user daemon-reload',
  ];

  // A job the project retired goes, if it is there, before the collect job loads.
  const retired = [
    '--user stop com.example.shop-notify.service',
    '--user disable com.example.shop-notify.service',
  ];
  // The collect job, from the top-level installer.
  run('scripts/factory/install.sh');
  expect(asked()).toEqual([...retired, ...loads('collect')]);
  const collect = readFileSync(unit('collect'), 'utf8');
  expect(collect).toContain(
    `ExecStart="/bin/bash" "${home}/app/scripts/factory/tick.sh"`,
  );
  expect(collect).toContain('RestartSec=120');
  expect(collect).toContain('Environment="TMPDIR=/tmp"');
  expect(collect).toContain(`Environment="FACTORY_HOME=${home}"`);
  expect(collect).toContain(`StandardOutput=append:${home}/collect.log`);
  expect(existsSync(join(env.HOME, 'Library'))).toBe(false);

  const watch = bash('watch/install.sh');
  expect([watch.status, watch.stdout]).toEqual([
    0,
    expect.stringContaining(
      'direct watch sends: io.github.crewmill.watch every 2 minutes',
    ),
  ]);
  // A user who does not linger loses the jobs at logout, and is told.
  expect(watch.stderr).toContain('loginctl enable-linger');
  expect(asked()).toEqual(loads('watch'));
  expect(readFileSync(unit('watch'), 'utf8')).toContain(
    '[X-Crewmill]\nInterval=120\n',
  );

  expect(bash('recycle/install.sh', 'on').status).toBe(0);
  expect(asked()).toEqual([...loads('recycle'), ...loads('reviews')]);
  expect(readFileSync(unit('reviews'), 'utf8')).toContain(
    'Environment="FACTORY_RECYCLE=on"',
  );
  expect(readFileSync(unit('reviews'), 'utf8')).toContain('RestartSec=20');
  expect(bash('recycle/install.sh', 'dry').status).toBe(0);
  expect(asked()).toEqual([...removes('reviews'), ...loads('recycle')]);
  expect(existsSync(unit('reviews'))).toBe(false);
  expect(readFileSync(unit('recycle'), 'utf8')).toContain(
    'Environment="FACTORY_RECYCLE=dry"',
  );

  for (const [script, name, mode, seconds] of [
    ['sweep/install.sh', 'sweep', 'on', 3600],
    ['workspace-sweep/install.sh', 'workspace-sweep', 'dry', 3600],
    ['cost/install.sh', 'cost', '', 3600],
    ['backup/install.sh', 'backup', 'on', 3600],
    ['contract-runs/install.sh', 'contract-runs', 'on', 60],
  ] as const) {
    const done = bash(script, ...(mode ? [mode] : []));
    expect([script, done.status, done.stderr]).toEqual([
      script,
      0,
      expect.any(String),
    ]);
    expect(asked()).toEqual(loads(name));
    expect(readFileSync(unit(name), 'utf8')).toContain(
      `RestartSec=${seconds}\n`,
    );
  }

  // The session retention pass runs in the workspace-sweep job's ticks: off
  // unless the installer is given its mode, and only a known one.
  expect(readFileSync(unit('workspace-sweep'), 'utf8')).not.toContain(
    'FACTORY_SESSION_RETENTION',
  );
  const retention = (mode: string) =>
    spawnSync(
      'bash',
      [join(factory, 'scripts/factory/workspace-sweep/install.sh'), 'dry'],
      {
        env: {
          ...systemd,
          FACTORY_PRODUCT_DIR: product,
          FACTORY_SESSION_RETENTION: mode,
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
  expect(retention('dry').status).toBe(0);
  expect(asked()).toEqual(loads('workspace-sweep'));
  expect(readFileSync(unit('workspace-sweep'), 'utf8')).toContain(
    'Environment="FACTORY_SESSION_RETENTION=dry"',
  );
  expect(retention('yes')).toMatchObject({
    status: 2,
    stderr: expect.stringContaining(
      'FACTORY_SESSION_RETENTION is off, dry or on',
    ),
  });
  expect(asked()).toEqual([]);

  // The kept-alive jobs: the supervisor and the dashboard run from their folders.
  const supervisor = join(
    home,
    'app/scripts/factory/runtime/standalone/supervisor-main.ts',
  );
  mkdirSync(join(supervisor, '..'), { recursive: true });
  writeFileSync(supervisor, '');
  expect(bash('agents/install.sh', 'on').status).toBe(0);
  expect(asked()).toEqual(loads('agents'));
  const agents = readFileSync(unit('agents'), 'utf8');
  expect(agents).toContain(`WorkingDirectory=${home}\n`);
  expect(agents).toContain('[X-Crewmill]\nKeepAlive=10\n');
  expect(agents).toContain(`"${supervisor}"`);
  const dashboard = bash('dashboard/install.sh');
  expect([dashboard.status, dashboard.stderr]).toEqual([0, expect.any(String)]);
  expect(asked()).toEqual([...loads('dashboard'), ...loads('truth')]);
  // The setup page's plan checks the tools the collect job runs, so the
  // dashboard finds every one of them where the collect job does.
  const pathOf = (name: string) =>
    new Set(
      /PATH=([^"\n]*)/.exec(readFileSync(unit(name), 'utf8'))![1]!.split(':'),
    );
  const dashboardPath = pathOf('dashboard');
  for (const dir of pathOf('collect')) expect(dashboardPath).toContain(dir);
  expect(readFileSync(unit('dashboard'), 'utf8')).toContain('KeepAlive=10');
  expect(readFileSync(unit('truth'), 'utf8')).toContain('Interval=900');

  // Each comes out again, and the top-level uninstall takes collect.
  for (const [script, arg, names] of [
    ['watch/install.sh', '--uninstall', ['watch']],
    ['recycle/install.sh', 'off', ['recycle', 'reviews']],
    ['sweep/install.sh', 'off', ['sweep']],
    ['workspace-sweep/install.sh', 'off', ['workspace-sweep']],
    ['cost/install.sh', '--uninstall', ['cost']],
    ['backup/install.sh', 'off', ['backup']],
    ['contract-runs/install.sh', 'off', ['contract-runs']],
    ['agents/install.sh', 'off', ['agents']],
    ['dashboard/install.sh', '--uninstall', ['dashboard', 'truth']],
    [
      'install.sh',
      '--uninstall',
      FACTORY_JOBS.flatMap((job) => job.agents.map((agent) => agent.name)),
    ],
  ] as const) {
    const done = bash(script, arg);
    expect([script, done.status, done.stderr]).toEqual([script, 0, '']);
    // The dry task runner has no review job: there is no unit to reload systemd for.
    const absent =
      script === 'install.sh'
        ? names.filter((name) => name !== 'collect')
        : script === 'recycle/install.sh'
          ? ['reviews']
          : [];
    expect(asked()).toEqual([
      ...names.flatMap((name) =>
        absent.includes(name) ? removes(name).slice(0, 2) : removes(name),
      ),
      ...(script === 'install.sh' ? retired : []),
    ]);
    for (const name of names) expect(existsSync(unit(name))).toBe(false);
  }
});
