import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testTempDir } from '../../testing/temp-dir.ts';
import { fleetProgress, scheduleFleetReports } from '../fleet-progress.ts';
import { describe, expect, test, vi } from 'vitest';
import { fleetReadinessLines } from '../fleet-readiness-watch.ts';
import type { WatchProbe } from '../project-types.ts';
import type { Runner } from '../runner.ts';
import { lineKey, ROUTES } from '../watch-notify.ts';

const repo = 'example/product';
const now = new Date('2026-12-11T09:00:00Z');
const hook: WatchProbe = {
  id: 'fleet-readiness',
  source: 'product',
  entrypoint: 'ops/watch.ts',
};
const incident = 'INCIDENT fleet-readiness-stale fleet:ci stale 0';
const stale = `${String(Date.parse('2026-12-11T08:49:00Z') / 1000)} 31`;

function fixture(routing: string, readiness = stale) {
  const run = vi.fn<Runner>((cmd, args) => {
    expect(cmd).toBe('gh');
    const [verb, methodFlag, method, path] = args;
    expect([verb, methodFlag, method]).toEqual(['api', '--method', 'GET']);
    const name = path?.split('/').at(-1);
    expect(['FLEET_TRAIN_ROUTING', 'FLEET_READY']).toContain(name);
    expect(path).toBe(`repos/${repo}/actions/variables/${name ?? ''}`);
    const value = name === 'FLEET_TRAIN_ROUTING' ? routing : readiness;
    return { code: 0, stdout: JSON.stringify({ name, value }), stderr: '' };
  });
  const invoke = vi.fn(() => ({ code: 0, stdout: `${incident}\n` }));
  const note = vi.fn();
  return { run, repo, now, hook, invoke, note };
}

describe('the declared fleet readiness Watch probe', () => {
  test('works without the product declaration, giving a diagnostic without touching GitHub', () => {
    const deps = fixture('true');
    expect(fleetReadinessLines({ ...deps, hook: undefined })).toEqual([]);
    expect(deps.note).toHaveBeenCalledExactlyOnceWith(
      'Fleet readiness probe not declared',
    );
    expect(deps.run).not.toHaveBeenCalled();
    expect(deps.invoke).not.toHaveBeenCalled();
  });

  test.each(['true', 'overflow'])(
    'reads the incident variables in %s mode and routes the exact line',
    (mode) => {
      const deps = fixture(mode);
      expect(fleetReadinessLines(deps)).toEqual([incident]);
      expect(deps.run).toHaveBeenCalledTimes(2);
      expect(deps.invoke).toHaveBeenCalledExactlyOnceWith(hook, [
        String(now.getTime() / 1000),
        mode,
        stale,
      ]);
      expect(ROUTES['fleet-readiness-stale']).toMatchObject({ to: 'lead' });
      expect(lineKey(incident)).toBe('fleet-readiness-stale fleet:ci stale');
    },
  );

  test.each(['false', '', 'true\n'])('is silent with routing %j', (mode) => {
    const deps = fixture(mode);
    expect(fleetReadinessLines(deps)).toEqual([]);
    expect(deps.run).toHaveBeenCalledTimes(1);
    expect(deps.invoke).not.toHaveBeenCalled();
    expect(deps.note).not.toHaveBeenCalled();
  });

  test('keeps healthy probe output silent', () => {
    const deps = fixture('overflow', `${String(now.getTime() / 1000)} 31`);
    deps.invoke.mockReturnValue({ code: 0, stdout: '' });
    expect(fleetReadinessLines(deps)).toEqual([]);
    expect(deps.note).not.toHaveBeenCalled();
  });

  test('rejects untrusted variable data without forwarding it to the probe', () => {
    const deps = fixture('true', `${stale}\n${incident}`);
    expect(fleetReadinessLines(deps)).toEqual([]);
    expect(deps.invoke).not.toHaveBeenCalled();
  });

  test.each([
    { code: 0, stdout: `${incident}\nextra\n` },
    { code: 0, stdout: 'INCIDENT ci-host-unreachable host:ci down 0\n' },
    { code: 1, stdout: `${incident}\n` },
  ])('rejects unexpected output or an unsuccessful hook exit %j', (result) => {
    const deps = fixture('true');
    deps.invoke.mockReturnValue(result);
    expect(fleetReadinessLines(deps)).toEqual([]);
    expect(deps.note).toHaveBeenCalledExactlyOnceWith(
      'Fleet readiness probe failed',
    );
  });
});

test('a slow tick names its live wait without arguments and disappears on death', () => {
  const home = testTempDir('fleet-wait-');
  const start = now.getTime();
  writeFileSync(join(home, '.fleet-tick-123-' + String(start)), '');
  const deps = fixture('true');
  const gh = deps.run.getMockImplementation()!;
  const processes = [
    '123 1 S 03:10 /usr/bin/node',
    '124 123 S 03:00 /bin/bash',
    '125 124 S 02:11 /bin/sleep',
    '126 124 S 00:10 private-name',
    '127 123 R 00:00 /bin/ps',
  ];
  const run: Runner = (cmd, args, options) => {
    if (cmd !== '/bin/ps') return gh(cmd, args, options);
    expect(args.at(-1)).toBe('pid=,ppid=,stat=,etime=,comm=');
    return { code: 0, stdout: processes.join('\n'), stderr: '' };
  };
  vi.useFakeTimers({ now });
  try {
    const log = vi.fn();
    scheduleFleetReports(() => log(fleetProgress(home, run)));
    vi.advanceTimersByTime(179_999);
    expect(log).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    const detail = 'fleet tick 180s, step runner-fleet/sleep waiting 131s';
    expect(log).toHaveBeenCalledExactlyOnceWith(detail);
    const read = () =>
      fleetReadinessLines({ ...deps, now: new Date(), home, run });
    expect(read()).toEqual([incident + ' ' + detail]);
    expect(lineKey(read()[0]!)).toBe(lineKey(incident));
    processes[0] = '123 1 S 03:10 MainThread';
    processes[1] = '124 123 S 03:00 node-MainThread';
    processes[2] = '125 124 S 02:11 Python';
    expect(fleetProgress(home, run)).toBe(
      'fleet tick 180s, step runner-fleet/python3 waiting 131s',
    );
    processes[2] = '125 124 S 00:02 private-name';
    processes.pop();
    expect(fleetProgress(home, run)).toBe(
      'fleet tick 180s, step runner-fleet/other waiting 10s',
    );
    processes.shift();
    expect(read()).toEqual([incident]);
    processes.push('123 1 S 00:01 node');
    expect(fleetProgress(home, run)).toBeUndefined();
    processes.push('123 1 Z 03:10 node');
    expect(fleetProgress(home, run)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
