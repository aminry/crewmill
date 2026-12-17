import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { FACTORY_JOB_PREFIX } from '../project.ts';
import { jobLines } from '../watch-jobs.ts';
import type { Runner } from '../runner.ts';

const start = Date.parse('2026-12-10T12:00:00Z');
const cost = `${FACTORY_JOB_PREFIX}cost`;
const watch = `${FACTORY_JOB_PREFIX}watch`;
const dashboard = `${FACTORY_JOB_PREFIX}dashboard`;

function setup() {
  const root = testTempDir('watch-jobs-');
  for (const label of [cost, watch, dashboard, 'com.other-service'])
    writeFileSync(join(root, `${label}.plist`), '');
  const log = join(root, 'cost.log');
  writeFileSync(log, '');
  utimesSync(log, start / 1000, start / 1000);
  let runs = 3;
  let exit = 0;
  let signal: string | null = null;
  let dashboardExit: number | null = 0;
  let dashboardPid: number | null = 42;
  const run: Runner = (command, args) => {
    const label = args[1]?.split('/').at(-1);
    let stdout: string;
    if (command === 'launchctl') {
      expect([cost, watch, dashboard]).toContain(label);
      const running = label === dashboard && dashboardPid !== null;
      const pid = running ? `\tpid = ${dashboardPid}\n` : '';
      const properties =
        label === dashboard
          ? '\tproperties = keepalive | runatload | inferred program\n'
          : '';
      const exitCode = label === dashboard ? dashboardExit : exit;
      const lastExit =
        signal !== null && label === dashboard
          ? `\tlast terminating signal = ${signal}\n`
          : exitCode === null
            ? ''
            : `\tlast exit code = ${exitCode}\n`;
      stdout = `\tstate = ${running ? 'running' : 'not running'}\n${pid}\truns = ${runs}\n${lastExit}\tstdout path = ${log}\n${properties}`;
    } else {
      expect(command).toBe('/usr/bin/plutil');
      stdout = args.at(-1)?.endsWith(`${cost}.plist`) ? '3600' : '';
    }
    return { code: stdout ? 0 : 1, stdout, stderr: '' };
  };
  return {
    root,
    read: (minutes: number, scope: 'watch' | 'other' | 'all' = 'other') =>
      jobLines({
        run,
        root,
        scope,
        uid: 501,
        agents: root,
        now: new Date(start + minutes * 60_000),
      }),
    setDashboardPid: (pid: number | null) => {
      dashboardPid = pid;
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

test('an hourly job is stale after three intervals without output or a new run', () => {
  const t = setup();
  expect(t.read(0)).toEqual([]);
  expect(t.read(179)).toEqual([]);
  expect(t.read(180)).toEqual([`INCIDENT job-failing job:${cost} stale 180`]);
  t.ran();
  expect(t.read(181)).toEqual([]);
  t.wrote(300);
  expect(t.read(361)).toEqual([]);
  expect(t.read(480)).toEqual([`INCIDENT job-failing job:${cost} stale 180`]);
});

test('a quiet successful periodic job and a running service do not alert', () => {
  const t = setup();
  t.read(0);
  for (const time of [60, 120, 180, 240]) {
    t.ran();
    expect(t.read(time)).toEqual([]);
  }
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
