import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { get as httpGet } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { writeFixture } from '../dashboard/fixture.ts';
import { NOW } from '../dashboard/test/fixtures/tonight.ts';
import { FACTORY_JOB_PREFIX } from '../project.ts';
import { realRunner } from '../runner.ts';
import {
  collectTickCeilingMs,
  jobLines,
  jobRestartHeld,
} from '../watch-jobs.ts';
import { withoutRouted } from '../watch-notify.ts';
import { launchdScheduler } from '../platform/launchd.ts';
import type { Runner } from '../runner.ts';

const start = Date.parse('2026-12-10T12:00:00Z');
const cost = `${FACTORY_JOB_PREFIX}cost`;
const watch = `${FACTORY_JOB_PREFIX}watch`;
const dashboard = `${FACTORY_JOB_PREFIX}dashboard`;

function setup(periodic = cost) {
  const root = testTempDir('watch-jobs-');
  const agents = join(root, 'Library', 'LaunchAgents');
  mkdirSync(agents, { recursive: true });
  for (const label of [periodic, watch, dashboard, 'com.other-service'])
    writeFileSync(join(agents, `${label}.plist`), '');
  const log = join(root, 'cost.log');
  writeFileSync(log, '');
  utimesSync(log, start / 1000, start / 1000);
  let runs = 3;
  let exit = 0;
  let signal: string | null = null;
  let costSignal: string | null = null;
  let dashboardExit: number | null = 0;
  let dashboardPid: number | null = 42;
  let costPid: number | null = null;
  let elapsed = '';
  let interval = '3600';
  let responds = true;
  let dashboardAge = '';
  let probePort: string | undefined;
  const env: NodeJS.ProcessEnv = {
    FACTORY_DASHBOARD_CONFIG: join(root, 'dashboard.json'),
  };
  const run: Runner = (command, args, options) => {
    if (command === process.execPath) {
      probePort = args[2];
      expect(options?.env).toEqual({ NODE_V8_COVERAGE: '' });
      expect(args.join(' ')).toContain('/healthz');
      expect(options?.timeoutMs).toBe(2000);
      return { code: responds ? 0 : 1, stdout: '', stderr: '' };
    }
    const label = args[1]?.split('/').at(-1);
    let stdout: string;
    if (command === 'launchctl') {
      expect([periodic, watch, dashboard]).toContain(label);
      const livePid =
        label === dashboard
          ? dashboardPid
          : label === periodic
            ? costPid
            : null;
      const running = livePid !== null;
      const pid = running ? `\tpid = ${livePid}\n` : '';
      const properties =
        label === dashboard
          ? '\tproperties = keepalive | runatload | inferred program\n'
          : '';
      const exitCode = label === dashboard ? dashboardExit : exit;
      const terminatingSignal = label === dashboard ? signal : costSignal;
      const lastExit =
        terminatingSignal !== null
          ? `\tlast terminating signal = ${terminatingSignal}\n`
          : exitCode === null
            ? ''
            : `\tlast exit code = ${exitCode}\n`;
      stdout = `\tstate = ${running ? 'running' : 'not running'}\n${pid}\truns = ${runs}\n${lastExit}\tstdout path = ${log}\n${properties}`;
    } else if (command === '/bin/ps' && args.at(-1) === String(dashboardPid)) {
      stdout = dashboardAge;
    } else if (command === '/bin/ps') {
      expect(args).toEqual(['-o', 'etime=', '-p', String(costPid)]);
      stdout = elapsed;
    } else {
      expect(command).toBe('/usr/bin/plutil');
      stdout = args.at(-1)?.endsWith(`${periodic}.plist`) ? interval : '';
    }
    return { code: stdout ? 0 : 1, stdout, stderr: '' };
  };
  const scheduler = launchdScheduler({ run, userHome: root, uid: 501 });
  const collectCeiling = (prefix = FACTORY_JOB_PREFIX) =>
    collectTickCeilingMs({ run, scheduler }, prefix);
  return {
    root,
    collectCeiling,
    collectFresh: () => collectCeiling() !== undefined,
    read: (minutes: number, scope: 'watch' | 'other' | 'all' = 'other') =>
      jobLines({
        run,
        root,
        scope,
        env,
        userHome: root,
        scheduler,
        now: new Date(start + minutes * 60_000),
      }),
    probePort: () => probePort,
    env,
    hang: (age = '') => {
      dashboardAge = age;
      responds = false;
    },
    setDashboardPid: (pid: number | null) => {
      dashboardPid = pid;
    },
    setCostPid: (pid: number | null, age = '') => {
      costPid = pid;
      elapsed = age;
    },
    setInterval: (seconds: string) => {
      interval = seconds;
    },
    setRuns: (count: number) => {
      runs = count;
    },
    setExit: (code: number) => {
      exit = code;
      dashboardExit = code;
    },
    setDashboardExit: (code: number | null) => {
      dashboardExit = code;
    },
    setSignal: (name: string | null) => {
      signal = name;
    },
    setCostSignal: (name: string | null) => {
      costSignal = name;
    },
    ran: (count = 1) => {
      runs += count;
    },
    wrote: (minutes: number) =>
      utimesSync(log, start / 1000 + minutes * 60, start / 1000 + minutes * 60),
  };
}

test('reports nonzero exits and monitors the watch separately', () => {
  const t = setup();
  t.setExit(2);
  t.setDashboardPid(null);
  expect(t.read(0)).toEqual([
    `INCIDENT job-failing job:${cost} exit 2`,
    `INCIDENT job-failing job:${dashboard} exit 2`,
  ]);
  expect(t.read(0, 'watch')).toEqual([
    `INCIDENT job-failing job:${watch} exit 2`,
  ]);
  t.setExit(0);
  t.setDashboardPid(42);
  expect(t.read(2, 'all')).toEqual([]);
});

test('an hourly job is stale only past two intervals without output or a new run', () => {
  const t = setup();
  expect(t.read(0)).toEqual([]);
  expect(t.read(120)).toEqual([]);
  expect(t.read(120 + 1 / 60)).toEqual([
    expect.stringContaining('stale 120 last run observed:'),
  ]);
  expect(t.read(121)).toEqual([
    `INCIDENT job-failing job:${cost} stale 121 last run observed: 2026-12-10T12:00:00.000Z`,
  ]);
  t.ran();
  expect(t.read(122)).toEqual([]);
  t.wrote(300);
  expect(t.read(361)).toEqual([]);
  expect(t.read(421)).toEqual([
    `INCIDENT job-failing job:${cost} stale 121 last run observed: 2026-12-10T17:00:00.000Z`,
  ]);
});

test('a quiet successful periodic job and a running service do not alert', () => {
  const t = setup();
  t.read(0);
  for (const time of [60, 120, 180, 240]) {
    t.ran();
    expect(t.read(time)).toEqual([]);
  }
});

test('a live periodic run is fresh past the normal staleness window', () => {
  const t = setup();
  t.setInterval('20');
  t.setCostPid(123, '00:05');
  expect(t.read(0)).toEqual([]);
  t.setCostPid(123, '16:05');
  expect(t.read(16)).toEqual([]);
});

test('a long quiet run completing successfully refreshes the idle job', () => {
  const t = setup();
  t.setInterval('20');
  t.setCostPid(123, '00:05');
  expect(t.read(0)).toEqual([]);
  t.setCostPid(123, '16:05');
  expect(t.read(16)).toEqual([]);
  // launchd counts starts, so the counter need not change on exit.
  t.setCostPid(null);
  expect(t.read(17)).toEqual([]);
  expect(t.read(27)).toEqual([
    `INCIDENT job-failing job:${cost} stale 10 last run observed: 2026-12-10T12:17:00.000Z`,
  ]);
});

test('a running periodic job reaches the ceiling even with fresh output', () => {
  const t = setup();
  t.setInterval('20');
  t.setCostPid(123, '29:59');
  expect(t.read(30)).toEqual([]);
  t.wrote(31);
  t.setCostPid(123, '31:00');
  expect(t.read(31)).toEqual([`INCIDENT job-failing job:${cost} stale 31`]);
});

test('a fractional live-run ceiling is enforced to the second', () => {
  const t = setup();
  t.setInterval('610');
  t.setCostPid(123, '30:29');
  expect(t.read(31)).toEqual([]);
  t.setCostPid(123, '30:30');
  expect(t.read(31)).toEqual([`INCIDENT job-failing job:${cost} stale 30`]);
});

test('a running collect retry after a failed exit does not defer collector alerts', () => {
  const t = setup(`${FACTORY_JOB_PREFIX}collect`);
  t.setInterval('120');
  t.setCostPid(123, '04:00');
  t.setExit(1);
  expect(t.collectFresh()).toBe(false);
  t.setExit(0);
  expect(t.collectFresh()).toBe(true);
  t.setCostSignal('SIGTERM');
  expect(t.collectFresh()).toBe(false);
});

test('the supplied installation prefix selects the same collect job for young, overdue and absent samples', () => {
  const prefix = 'com.example.root.factory.';
  const t = setup(`${prefix}collect`);
  t.setInterval('610');
  t.setCostPid(123, '30:29');
  expect(t.collectCeiling(prefix)).toBe(30.5 * 60_000);
  t.setCostPid(123, '30:30');
  expect(t.collectCeiling(prefix)).toBeUndefined();
  t.setCostPid(null);
  expect(t.collectCeiling(prefix)).toBeUndefined();
});

test('a live recycle fan-out at 32 minutes stays fresh until 33 minutes', () => {
  const recycle = `${FACTORY_JOB_PREFIX}recycle`;
  const t = setup(recycle);
  t.setInterval('600');
  t.setCostPid(123, '32:00');
  expect(t.read(32)).toEqual([]);
  t.setCostPid(123, '33:00');
  expect(t.read(33)).toEqual([`INCIDENT job-failing job:${recycle} stale 33`]);
});

test('a collect tick only defers stale alerts with a measured live run below its ceiling', () => {
  const t = setup(`${FACTORY_JOB_PREFIX}collect`);
  t.setInterval('120');
  expect(t.collectFresh()).toBe(false);
  t.setCostPid(123, '04:00');
  expect(t.collectFresh()).toBe(true);
  t.setCostPid(123, '29:59');
  expect(t.collectFresh()).toBe(true);
  t.setCostPid(123, '30:00');
  expect(t.collectFresh()).toBe(false);
  t.setCostPid(123);
  expect(t.collectFresh()).toBe(false);
  t.setCostPid(123, '04:00');
  t.setInterval('');
  expect(t.collectFresh()).toBe(false);
});

test('an hourly live job keeps its existing three-interval freshness window', () => {
  const t = setup();
  t.setCostPid(123, '00:32:00');
  expect(t.read(32)).toEqual([]);
  t.setCostPid(123, '03:00:00');
  expect(t.read(180)).toEqual([`INCIDENT job-failing job:${cost} stale 180`]);
});

test('detects an already overdue live run on the first watch sample', () => {
  const t = setup();
  t.setCostPid(123, '1-02:03:04');
  expect(t.read(0)).toEqual([`INCIDENT job-failing job:${cost} stale 1563`]);
});

test('when ps cannot read the PID, the same run still ages and a new PID starts fresh', () => {
  const t = setup();
  t.setInterval('20');
  t.setCostPid(123, '10:00');
  expect(t.read(10)).toEqual([]);
  t.setCostPid(123);
  expect(t.read(30)).toEqual([`INCIDENT job-failing job:${cost} stale 30`]);
  t.setCostPid(124);
  t.ran();
  expect(t.read(32)).toEqual([]);
});

test('a live periodic run does not hide a previous failed exit', () => {
  const t = setup();
  t.setCostPid(123, '00:10');
  t.setExit(1);
  expect(t.read(0)).toEqual([`INCIDENT job-failing job:${cost} exit 1`]);
});

test('a deliberately uninstalled job stays quiet past its deadline', () => {
  const t = setup();
  expect(t.read(0)).toEqual([]);
  rmSync(join(t.root, 'Library', 'LaunchAgents', cost + '.plist'));
  expect(t.read(121)).toEqual([]);
});

test('a periodic job that has never run still goes stale', () => {
  const t = setup();
  t.setRuns(0);
  t.setInterval('20');
  expect(t.read(0)).toEqual([]);
  expect(t.read(3)).toEqual([]);
  expect(t.read(10)).toEqual([
    `INCIDENT job-failing job:${cost} stale 10 last run observed: never`,
  ]);
});

test('a live KeepAlive PID supersedes its previous nonzero exit', () => {
  const t = setup();
  t.setExit(1);
  t.setDashboardPid(42);
  expect(t.read(0)).toEqual([`INCIDENT job-failing job:${cost} exit 1`]);
  t.setDashboardPid(null);
  expect(t.read(2)).toContain(`INCIDENT job-failing job:${dashboard} exit 1`);
});

test('alerts if a KeepAlive job stops after a clean exit', () => {
  const t = setup();
  t.setDashboardPid(null);
  expect(t.read(0)).toEqual([
    `INCIDENT job-failing job:${dashboard} no live PID`,
  ]);
});

test('alerts on consecutive watch ticks that observe a KeepAlive crash', () => {
  const t = setup();
  const incident = `INCIDENT job-failing job:${dashboard} repeated restarts`;
  expect(t.read(0)).toEqual([]);
  t.setDashboardExit(1);
  t.setDashboardPid(43);
  t.ran();
  expect(t.read(2)).toEqual([]);
  t.setDashboardPid(44);
  t.ran();
  expect(t.read(4)).toEqual([incident]);
});

test('expires observed KeepAlive crashes after ten minutes', () => {
  const t = setup();
  const incident = `INCIDENT job-failing job:${dashboard} repeated restarts`;
  expect(t.read(0)).toEqual([]);
  t.setDashboardExit(1);
  t.ran();
  expect(t.read(2)).toEqual([]);
  t.ran();
  expect(t.read(4)).toEqual([incident]);
  expect(t.read(11)).toEqual([incident]);
  expect(t.read(12)).toEqual([]);
  t.ran();
  expect(t.read(14)).toEqual([]);
  t.ran();
  expect(t.read(16)).toEqual([incident]);
  expect(t.read(26)).toEqual([]);
});

test('clean KeepAlive replacement runs do not raise a restart incident', () => {
  const t = setup();
  expect(t.read(0)).toEqual([]);
  t.ran();
  expect(t.read(2)).toEqual([]);
  t.ran();
  expect(t.read(4)).toEqual([]);
  t.ran(2);
  expect(t.read(6)).toEqual([]);
});

test('a mixed run-count jump supplies only one observed crash', () => {
  const t = setup();
  const incident = `INCIDENT job-failing job:${dashboard} repeated restarts`;
  expect(t.read(0)).toEqual([]);
  t.setSignal('Killed: 9');
  t.ran(2);
  expect(t.read(2)).toEqual([]);
  expect(t.read(3)).toEqual([]);
  t.setSignal(null);
  t.ran();
  expect(t.read(4)).toEqual([]);
  t.setSignal('Segmentation fault: 11');
  t.ran();
  expect(t.read(6)).toEqual([incident]);
  t.setDashboardPid(null);
  expect(t.read(8)).toEqual([
    `INCIDENT job-failing job:${dashboard} exit signal`,
  ]);
});

test('an unknown exit does not count as a crash', () => {
  const t = setup();
  expect(t.read(0)).toEqual([]);
  t.setDashboardExit(null);
  t.ran(2);
  expect(t.read(2)).toEqual([]);
});

test('does not carry the old undifferentiated restart history into crash counts', () => {
  const t = setup();
  writeFileSync(
    join(t.root, 'watch-launch-jobs-other.json'),
    JSON.stringify({
      [dashboard]: { runs: 3, at: start, restarts: [start, start] },
    }),
  );
  expect(t.read(2)).toEqual([]);
});

test('first tick after a launchd restart holds collector-stale for 15 minutes and respects holdMin=0', () => {
  const root = testTempDir('watch-restart-hold-');
  let runs = 1;
  let exit: number | null = 0;
  let signal: string | null = null;
  let launchctlCode = 0;
  let pid: number | null = null;
  let elapsed = '';
  const run: Runner = (command) => {
    if (command === 'launchctl') {
      if (launchctlCode !== 0)
        return { code: launchctlCode, stdout: '', stderr: 'not loaded' };
      const exitLine =
        signal !== null
          ? `\tlast terminating signal = ${signal}\n`
          : exit !== null
            ? `\tlast exit code = ${exit}\n`
            : '';
      return {
        code: 0,
        stdout: `\tstate = ${pid ? 'running' : 'not running'}\n${pid ? `\tpid = ${pid}\n` : ''}\truns = ${runs}\n${exitLine}`,
        stderr: '',
      };
    }
    if (command === '/bin/ps') return { code: 0, stdout: elapsed, stderr: '' };
    return { code: 0, stdout: '120', stderr: '' };
  };
  const at = (min: number) => new Date(start + min * 60_000);
  const check = (
    min: number,
    holdMin = 15,
    opts?: { lastActivityMs?: number; persist?: boolean; rootDir?: string },
  ) =>
    collectTickCeilingMs(
      {
        run,
        scheduler: launchdScheduler({ run, userHome: root, uid: 501 }),
        root: opts?.rootDir ?? root,
        now: at(min),
      },
      FACTORY_JOB_PREFIX,
      holdMin,
      opts,
    );
  // Setting turned off (holdMin=0): no restart hold.
  expect(check(0, 0)).toBeUndefined();
  // Default 15m hold active through 14m, expires at 15m, and stays expired without recovery.
  expect(check(0, 15, { lastActivityMs: start - 20 * 60_000 })).toBe(Infinity);
  expect(check(14, 15, { lastActivityMs: start - 20 * 60_000 })).toBe(Infinity);
  expect(
    check(15, 15, { lastActivityMs: start - 20 * 60_000 }),
  ).toBeUndefined();
  expect(
    check(20, 15, { lastActivityMs: start - 20 * 60_000 }),
  ).toBeUndefined();
  // Recovery after restart #1 (lastActivityMs > startedAt) without any runs=2 call starts a fresh 15m hold on restart #2.
  expect(check(60, 15, { lastActivityMs: start + 40 * 60_000 })).toBe(Infinity);
  expect(check(74, 15, { lastActivityMs: start + 40 * 60_000 })).toBe(Infinity);
  expect(
    check(75, 15, { lastActivityMs: start + 40 * 60_000 }),
  ).toBeUndefined();
  // A fresh live PID on a restarted tick also starts a new bounded window without prior runs=2.
  pid = 88;
  elapsed = '02:00';
  expect(check(80, 15)).toBe(Infinity);
  pid = 99;
  elapsed = '01:00';
  expect(check(100, 15)).toBe(Infinity);
  // Advancing to runs=2 clears the restart hold (and a subsequent runs=1 restarts it).
  runs = 2;
  pid = null;
  expect(check(100, 15)).toBeUndefined();
  runs = 1;
  pid = 99;
  // Failed exit, terminating signal, and launchctl error all fail closed immediately.
  exit = 1;
  expect(check(101, 15)).toBeUndefined();
  exit = 0;
  signal = 'Killed: 9';
  expect(check(101, 15)).toBeUndefined();
  signal = null;
  launchctlCode = 1;
  expect(check(101, 15)).toBeUndefined();
  launchctlCode = 0;
  // Corrupt non-object JSON never throws and recovers cleanly.
  pid = null;
  for (const bad of ['123', '"bad"', '[]']) {
    writeFileSync(join(root, 'watch-restart-hold-collect.json'), bad);
    expect(check(120, 15)).toBe(Infinity);
  }
  // Unwritable root when not running fails closed without leaking temp files.
  const ro = testTempDir('watch-restart-hold-ro-');
  chmodSync(ro, 0o500);
  try {
    expect(check(130, 15, { rootDir: ro })).toBeUndefined();
    expect(readdirSync(ro)).toEqual([]);
  } finally {
    chmodSync(ro, 0o700);
  }
  // Read-only callers (persist=false) fail closed when no record or live elapsed exists.
  const freshRoot = testTempDir('watch-restart-hold-status-');
  expect(
    check(130, 15, { rootDir: freshRoot, persist: false }),
  ).toBeUndefined();
  expect(readdirSync(freshRoot)).toEqual([]);
  // watch-job restart hold uses its own file, suppresses collector:watch-job in withoutRouted, and respects holdMin=0.
  const staleJob = { at: new Date(start).toISOString(), refused: [] };
  const lines = ['ACTION pr-waiting pr:1 ready 45'];
  const held = jobRestartHeld(
    {
      run,
      scheduler: launchdScheduler({ run, userHome: root, uid: 501 }),
      root,
      now: at(140),
    },
    `${FACTORY_JOB_PREFIX}watch`,
    15,
    { kind: 'watch', lastActivityMs: start },
  );
  expect(held).toBe(true);
  expect(withoutRouted(lines, staleJob, at(140), held)).toEqual(lines);
  const off = jobRestartHeld(
    {
      run,
      scheduler: launchdScheduler({ run, userHome: root, uid: 501 }),
      root,
      now: at(140),
    },
    `${FACTORY_JOB_PREFIX}watch`,
    0,
    { kind: 'watch', lastActivityMs: start },
  );
  expect(off).toBe(false);
  expect(withoutRouted(lines, staleJob, at(140), off)).toEqual([
    ...lines,
    'ACTION collector-stale collector:watch-job stale 140',
  ]);
});

test('watch reports a dashboard with a live PID that fails the HTTP deadline', () => {
  const t = setup();
  t.hang();
  expect(t.read(0)).toContain(
    `INCIDENT job-failing job:${dashboard} dashboard unresponsive`,
  );
});

test('watch uses the installation dashboard settings and allows a new PID to bind', () => {
  const t = setup();
  writeFileSync(
    t.env.FACTORY_DASHBOARD_CONFIG!,
    JSON.stringify({ port: 12345 }),
  );
  t.hang('00:02');
  expect(t.read(0)).not.toContainEqual(
    expect.stringContaining('dashboard unresponsive'),
  );
  expect(t.probePort()).toBe('12345');
  t.env.FACTORY_DASHBOARD_PORT = '45678';
  t.hang('00:10');
  expect(t.read(1)).toContainEqual(
    expect.stringContaining('dashboard unresponsive'),
  );
  expect(t.probePort()).toBe('45678');
});

test('lightweight /healthz and watch dashboard liveness probe pass when healthy and fail when unhealthy, down, or wedged', async () => {
  const dir = testTempDir('watch-dashboard-live-');
  const agents = join(dir, 'Library', 'LaunchAgents');
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, `${dashboard}.plist`), '');
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  writeFixture(dataDir, false, 'tonight');

  const runProbe: Runner = (command, args, options) => {
    if (command === process.execPath) return realRunner(command, args, options);
    if (command === 'launchctl') {
      return {
        code: 0,
        stdout: `\tstate = running\n\tpid = 4242\n\truns = 1\n\tlast exit code = 0\n\tproperties = keepalive | runatload | inferred program\n`,
        stderr: '',
      };
    }
    if (command === '/bin/ps')
      return { code: 0, stdout: '01:00\n', stderr: '' };
    return { code: 1, stdout: '', stderr: '' };
  };
  const checkWatch = (port: number) => {
    const configPath = join(dir, 'dashboard.json');
    writeFileSync(configPath, JSON.stringify({ port }));
    return jobLines({
      run: runProbe,
      now: new Date(start),
      scheduler: launchdScheduler({ run: runProbe, userHome: dir, uid: 501 }),
      root: dir,
      userHome: dir,
      env: { FACTORY_DASHBOARD_CONFIG: configPath },
      scope: 'other',
    });
  };
  const healthz = (port: number) =>
    new Promise<{ status: number; body: string }>((done, fail) => {
      const req = httpGet(
        { host: '127.0.0.1', port, path: '/healthz' },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => done({ status: res.statusCode!, body }));
        },
      );
      req.on('error', fail);
    });

  // Start the real dashboard server in a separate OS process so the synchronous
  // watch probe exercises a genuine cross-process loopback check.
  const httpUrl = pathToFileURL(
    join(import.meta.dirname, '../dashboard/src/http.ts'),
  ).href;
  const storeUrl = pathToFileURL(
    join(import.meta.dirname, '../dashboard/src/store.ts'),
  ).href;
  const publicDir = join(import.meta.dirname, '../dashboard/public');
  const childScript = join(dir, 'serve-dashboard.mjs');
  writeFileSync(
    childScript,
    `
    import { createDashboard } from ${JSON.stringify(httpUrl)};
    import { Store } from ${JSON.stringify(storeUrl)};
    const store = new Store({
      statePath: ${JSON.stringify(join(dataDir, 'state.json'))},
      logPath: ${JSON.stringify(join(dataDir, 'events.jsonl'))},
      timeZone: 'UTC',
      now: () => ${NOW},
    });
    const server = createDashboard({
      store,
      background: true,
      access: { localPort: 0 },
      publicDir: ${JSON.stringify(publicDir)},
      bundle: { js: Buffer.from(''), css: Buffer.from(''), version: 'probe' },
      pollMs: 100,
      tickMs: 60000,
    });
    const bound = await server.listen({ local: 0, tailnet: 0 });
    while (store.snapshot.status === 'empty')
      await new Promise((r) => setTimeout(r, 25));
    if (store.snapshot.status !== 'ok')
      throw new Error('store status: ' + store.snapshot.status);
    process.stdout.write('READY ' + bound.local + '\\n');
    process.on('SIGTERM', () => void server.close().then(() => process.exit(0)));
  `,
  );
  const child = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      childScript,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const stopChild = async (proc: ReturnType<typeof spawn>) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    proc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      proc.once('exit', () => resolve());
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null)
          proc.kill('SIGKILL');
      }, 2000).unref();
    });
  };
  let localPort = 0;
  try {
    localPort = await new Promise<number>((resolve, reject) => {
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        out += chunk;
        const match = /^READY (\d+)$/m.exec(out);
        if (match) resolve(Number(match[1]));
      });
      child.stderr.on('data', (chunk: string) => {
        err += chunk;
      });
      child.once('exit', (code) =>
        reject(new Error(`dashboard exited (${code}): ${err}`)),
      );
    });

    // Healthy: /healthz returns empty 204 and watch reports no incident.
    expect(await healthz(localPort)).toEqual({ status: 204, body: '' });
    expect(checkWatch(localPort)).toEqual([]);

    // Unhealthy reader: /healthz returns 503 and watch reports unresponsive.
    const log = join(dataDir, 'events.jsonl');
    renameSync(log, `${log}.saved`);
    mkdirSync(log);
    await expect
      .poll(async () => (await healthz(localPort)).status, { timeout: 10_000 })
      .toBe(503);
    expect(checkWatch(localPort)).toContain(
      `INCIDENT job-failing job:${dashboard} dashboard unresponsive`,
    );
  } finally {
    await stopChild(child);
  }

  // Down: closed port causes watch liveness check to fail immediately.
  expect(checkWatch(localPort)).toContain(
    `INCIDENT job-failing job:${dashboard} dashboard unresponsive`,
  );

  // Wedged: TCP listener accepts connections but never sends HTTP headers.
  const wedged = spawn(
    process.execPath,
    [
      '-e',
      `const net = require('node:net');
       const sockets = [];
       const s = net.createServer((sock) => sockets.push(sock));
       s.listen(0, '127.0.0.1', () => console.log('PORT ' + s.address().port));
       process.on('SIGTERM', () => { for (const sock of sockets) sock.destroy(); s.close(() => process.exit(0)); });`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  try {
    const wedgedPort = await new Promise<number>((resolve, reject) => {
      let out = '';
      wedged.stdout.setEncoding('utf8');
      wedged.stdout.on('data', (chunk: string) => {
        out += chunk;
        const match = /^PORT (\d+)$/m.exec(out);
        if (match) resolve(Number(match[1]));
      });
      wedged.once('exit', (code) =>
        reject(new Error(`wedged listener exited (${code})`)),
      );
    });
    expect(checkWatch(wedgedPort)).toContain(
      `INCIDENT job-failing job:${dashboard} dashboard unresponsive`,
    );
  } finally {
    await stopChild(wedged);
  }
});
