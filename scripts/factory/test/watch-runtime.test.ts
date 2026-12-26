import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { Roster } from '../product.ts';
import { PROJECT } from '../project.ts';
import { createPaseoRuntime } from '../runtime/index.ts';
import type { Runner } from '../runner.ts';
import { notifyRoutes } from '../watch-notify.ts';
import {
  RUNTIME_BACK_KEPT_MIN,
  RUNTIME_DOWN_LIMIT_MIN,
  runtimeDownWatch,
} from '../watch-runtime.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const LEAD = 'db9944b3-7b3c-404d-b1b3-86c34cd21375';
const START = Date.UTC(2026, 11, 26, 3, 0);
const at = (minute: number) => new Date(START + minute * 60_000);

/** What `paseo ls --json` answers with no daemon (paseo 0.22.4). */
const noDaemon = (code: 'DAEMON_NOT_RUNNING' | 'DAEMON_UNREACHABLE') => ({
  code: 1,
  stdout: '',
  stderr: JSON.stringify(
    {
      error: {
        code,
        message:
          'Cannot connect to daemon at home /var/lib/paseo: Daemon is not running',
      },
    },
    null,
    2,
  ),
});

/**
 * Paseo as the watch reads it, with a daemon that is `down` (no daemon
 * answers), `broken` (it answers with another failure) or up, listing the
 * lead and taking every message sent.
 */
function paseo() {
  const daemon = {
    state: 'up' as 'up' | 'down' | 'unreachable' | 'broken',
    sends: [] as string[],
  };
  const run: Runner = (command, args) => {
    expect(command).toBe('paseo');
    if (daemon.state === 'down') return noDaemon('DAEMON_NOT_RUNNING');
    if (daemon.state === 'unreachable') return noDaemon('DAEMON_UNREACHABLE');
    if (daemon.state === 'broken')
      return {
        code: 1,
        stdout: '',
        stderr: '{"error":{"code":"INTERNAL","message":"listing failed"}}',
      };
    if (args[0] === 'ls')
      return {
        code: 0,
        stdout: JSON.stringify([
          { id: LEAD, status: 'idle', labels: { team: PROJECT.team } },
        ]),
        stderr: '',
      };
    daemon.sends.push(args[2]!);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { daemon, run };
}

function setup() {
  const root = testTempDir('shop-runtime-down-');
  const { daemon, run } = paseo();
  const out: string[] = [];
  /** One routed watch tick at `minute`: the probe, then the notices. */
  const tick = (minute: number, persist = true) => {
    const probe = runtimeDownWatch({
      runtime: createPaseoRuntime(run),
      now: at(minute),
      root,
      persist,
    });
    const sent = notifyRoutes(probe.lines, {
      run,
      now: at(minute),
      stateFile: join(root, 'watch-notified.json'),
      jobFile: join(root, 'watch-job.json'),
      roster: { lead: LEAD } as Roster,
      ...(probe.incomplete ? { preserveKinds: new Set(['runtime-down']) } : {}),
      out: (line) => out.push(line),
    });
    return { ...probe, sent };
  };
  const record = () => {
    const file = join(root, 'watch-runtime-down.json');
    return existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>)
      : undefined;
  };
  return { daemon, tick, record, out };
}

test('a daemon down is not raised before its limit, then once while it stays down', () => {
  const t = setup();
  t.daemon.state = 'down';
  // The first watch tick that finds it down starts the count, and every
  // tick in the limit raises nothing.
  for (let minute = 0; minute < RUNTIME_DOWN_LIMIT_MIN; minute += 2)
    expect(t.tick(minute)).toEqual({ lines: [], incomplete: false, sent: [] });
  expect(t.record()).toEqual({ runtime: 'paseo', since: at(0).toISOString() });
  const down = `INCIDENT runtime-down runtime:paseo down ${RUNTIME_DOWN_LIMIT_MIN}`;
  expect(t.tick(RUNTIME_DOWN_LIMIT_MIN).lines).toEqual([down]);
  // A lead on the daemon that is down cannot take it: it is tried again,
  // not lost, with the minutes it has lasted. The unreadable session list
  // says so, not that the lead is gone (issue 274).
  expect(t.out).toEqual([
    'not sent: session list unreadable: paseo ls --json failed: Cannot connect to daemon at home /var/lib/paseo: Daemon is not running',
    `kept for the next tick: ${down}`,
  ]);
  expect(t.tick(RUNTIME_DOWN_LIMIT_MIN + 2).lines).toEqual([
    `INCIDENT runtime-down runtime:paseo down ${RUNTIME_DOWN_LIMIT_MIN + 2}`,
  ]);
  expect(t.record()).toEqual({
    runtime: 'paseo',
    since: at(0).toISOString(),
    long: true,
  });
  expect(t.daemon.sends).toEqual([]);
});

test('an unreachable daemon counts as down too', () => {
  const t = setup();
  t.daemon.state = 'unreachable';
  t.tick(0);
  expect(t.tick(RUNTIME_DOWN_LIMIT_MIN).lines).toEqual([
    `INCIDENT runtime-down runtime:paseo down ${RUNTIME_DOWN_LIMIT_MIN}`,
  ]);
});

test('a long outage is told once when the daemon is back, and forgotten after a while', () => {
  const t = setup();
  t.daemon.state = 'down';
  t.tick(0);
  t.tick(20);
  t.daemon.state = 'up';
  const back = 'INCIDENT runtime-down runtime:paseo back 22';
  expect(t.tick(22)).toEqual({
    lines: [back],
    incomplete: false,
    sent: [back],
  });
  expect(t.daemon.sends).toEqual([`WATCH: ${back}`]);
  expect(t.record()).toEqual({
    runtime: 'paseo',
    since: at(0).toISOString(),
    long: true,
    back: at(22).toISOString(),
  });
  // Raised a while longer for a lead that missed it, but sent only once.
  expect(t.tick(22 + RUNTIME_BACK_KEPT_MIN - 1)).toEqual({
    lines: [back],
    incomplete: false,
    sent: [],
  });
  expect(t.tick(22 + RUNTIME_BACK_KEPT_MIN).lines).toEqual([]);
  expect(t.record()).toBeUndefined();
  expect(t.daemon.sends).toHaveLength(1);
});

test('a short outage is never raised', () => {
  const t = setup();
  t.daemon.state = 'down';
  t.tick(0);
  t.tick(RUNTIME_DOWN_LIMIT_MIN - 1);
  t.daemon.state = 'up';
  expect(t.tick(RUNTIME_DOWN_LIMIT_MIN + 1).lines).toEqual([]);
  expect(t.record()).toBeUndefined();
  expect(t.daemon.sends).toEqual([]);
});

test('an outage after one that ended starts its own count', () => {
  const t = setup();
  t.daemon.state = 'down';
  t.tick(0);
  t.tick(20);
  t.daemon.state = 'up';
  t.tick(22);
  t.daemon.state = 'down';
  expect(t.tick(24).lines).toEqual([]);
  expect(t.record()).toEqual({ runtime: 'paseo', since: at(24).toISOString() });
  expect(t.tick(24 + RUNTIME_DOWN_LIMIT_MIN).lines).toEqual([
    `INCIDENT runtime-down runtime:paseo down ${RUNTIME_DOWN_LIMIT_MIN}`,
  ]);
});

test('another listing failure changes nothing and keeps the send marks', () => {
  const t = setup();
  t.daemon.state = 'down';
  t.tick(0);
  t.tick(RUNTIME_DOWN_LIMIT_MIN);
  t.daemon.state = 'broken';
  expect(t.tick(RUNTIME_DOWN_LIMIT_MIN + 2)).toEqual({
    lines: [],
    incomplete: true,
    sent: [],
  });
  expect(t.record()).toEqual({
    runtime: 'paseo',
    since: at(0).toISOString(),
    long: true,
  });
  // A later back is the same outage's.
  t.daemon.state = 'up';
  expect(t.tick(RUNTIME_DOWN_LIMIT_MIN + 4).lines).toEqual([
    `INCIDENT runtime-down runtime:paseo back ${RUNTIME_DOWN_LIMIT_MIN + 4}`,
  ]);
});

test("the lead's manual read writes nothing", () => {
  const t = setup();
  t.daemon.state = 'down';
  expect(t.tick(0, false).lines).toEqual([]);
  expect(t.record()).toBeUndefined();
  t.tick(0);
  expect(t.tick(RUNTIME_DOWN_LIMIT_MIN, false).lines).toEqual([
    `INCIDENT runtime-down runtime:paseo down ${RUNTIME_DOWN_LIMIT_MIN}`,
  ]);
  expect(t.record()).toEqual({ runtime: 'paseo', since: at(0).toISOString() });
  t.tick(RUNTIME_DOWN_LIMIT_MIN);
  t.daemon.state = 'up';
  expect(t.tick(RUNTIME_DOWN_LIMIT_MIN + 2, false).lines).toHaveLength(1);
  expect(t.record()).toEqual({
    runtime: 'paseo',
    since: at(0).toISOString(),
    long: true,
  });
});
