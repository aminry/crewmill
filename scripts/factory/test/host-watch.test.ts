// The lead hears about a remote host with running turns that stops answering
// (docs/plans/remote-runtime.md, task host-watch): a real supervisor runs a
// session's turn through a runner on this machine (runner-daemon.ts's own
// request handler), the "SSH connection" to it fails while `down` is set, and
// each watch tick runs the probe and the routed notices as the watch job does,
// against a Paseo stand-in that lists the lead and takes its messages.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { Roster } from '../product.ts';
import { PROJECT } from '../project.ts';
import { handler } from '../runner-daemon.ts';
import { realRunner, type Runner } from '../runner.ts';
import { writeInstallationSettings } from '../runtime/settings.ts';
import {
  hostAnswersPath,
  readHostAnswers,
} from '../runtime/standalone/host-answers.ts';
import { createStandaloneRuntime } from '../runtime/standalone/runtime.ts';
import { createSessionStore } from '../runtime/standalone/store.ts';
import { RunnerRefusal } from '../runtime/standalone/ssh.ts';
import { Supervisor } from '../runtime/standalone/supervisor.ts';
import { remoteSessionsCheck } from '../setup/remote-sessions.ts';
import {
  HOST_BACK_KEPT_MIN,
  HOST_TOLD_EVERY_MIN,
  HOST_UNANSWERED_KIND,
  HOST_UNANSWERED_LIMIT_MIN,
  hostUnansweredHint,
  hostWatch,
} from '../watch-hosts.ts';
import { notifyRoutes } from '../watch-notify.ts';

const LEAD = 'db9944b3-7b3c-404d-b1b3-86c34cd21375';
const START = Date.UTC(2026, 11, 26, 3, 0);
const at = (minute: number) => new Date(START + minute * 60_000);
const iso = (minute: number) => at(minute).toISOString();

const entry = {
  provider: 'claude',
  model: 'claude-opus-5-5',
  thinking: 'high',
  mode: 'auto',
};
const buildHost = {
  name: 'build-1',
  ssh: 'runner@build-1.example',
  maxTurns: 2,
  roles: ['review' as const],
  providers: ['claude'],
};

const otherHost = {
  ...buildHost,
  name: 'build-2',
  ssh: 'runner@build-2.example',
};

function setup() {
  const root = realpathSync(testTempDir('host-watch-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  const watchRoot = join(root, 'watch');
  for (const folder of [home, work, watchRoot]) mkdirSync(folder);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
  };
  writeInstallationSettings(
    home,
    { runtime: 'standalone', hosts: [buildHost, otherHost] },
    env,
  );
  const runtime = createStandaloneRuntime({ home, env, run: realRunner });
  const store = createSessionStore({ home, env });
  const start = (team = PROJECT.team, host = buildHost.name) =>
    runtime.start({
      role: 'reviewer',
      entry,
      workspace: work,
      prompt: 'review',
      host,
      labels: { team },
    }).id!;
  // The runner on this machine; `down` fails every call as a dropped SSH
  // connection does, before it reaches the runner.
  const runner = handler(work, 100);
  // A provider CLI that ends its turn at once with a result.
  const cli = join(root, 'cli');
  standIn(
    cli,
    `#!/bin/sh
echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.01,"result":"done"}'
`,
  );
  const host = {
    down: false,
    refuse: false,
    failStart: false,
    /** When set, only these hosts are down. */
    only: undefined as Set<string> | undefined,
  };
  let now = at(0);
  const said: string[] = [];
  const supervisor = new Supervisor({
    home,
    env,
    now: () => now,
    say: (line) => said.push(line),
    command: () => cli,
    remoteCall: (config) => (request) => {
      if (
        (host.down && (!host.only || host.only.has(config.name))) ||
        (host.failStart && request.op === 'start')
      )
        throw Error('runner connection failed');
      if (host.refuse) throw new RunnerRefusal('runner refused request');
      return runner(request);
    },
  });
  // The lead, as Paseo lists it, and what it was sent.
  const sends: string[] = [];
  const run: Runner = (command, args) => {
    expect(command).toBe('paseo');
    if (args[0] === 'ls')
      return {
        code: 0,
        stdout: JSON.stringify([
          { id: LEAD, status: 'idle', labels: { team: PROJECT.team } },
        ]),
        stderr: '',
      };
    sends.push(args[2]!);
    return { code: 0, stdout: '', stderr: '' };
  };
  /** The supervisor's tick at `minute`, then the routed watch tick. */
  const tick = (
    minute: number,
    options: { supervisor?: boolean; persist?: boolean; team?: string } = {},
  ) => {
    now = at(minute);
    if (options.supervisor !== false) supervisor.tick();
    const probe = hostWatch({
      home,
      root: watchRoot,
      now: at(minute),
      persist: options.persist ?? true,
      team: options.team ?? PROJECT.team,
      env,
    });
    const before = sends.length;
    notifyRoutes(probe.lines, {
      run,
      now: at(minute),
      stateFile: join(watchRoot, 'watch-notified.json'),
      jobFile: join(watchRoot, 'watch-job.json'),
      roster: { lead: LEAD } as Roster,
      env: { PATH: process.env.PATH },
      // As the watch command does (commands/watch.ts).
      ...(probe.incomplete
        ? { preserveKinds: new Set([HOST_UNANSWERED_KIND]) }
        : {}),
      out: () => {},
    });
    return {
      lines: probe.lines,
      sent: sends.slice(before),
      incomplete: probe.incomplete,
    };
  };
  /** The supervisor's tick alone at `minute`. */
  const supervise = (minute: number) => {
    now = at(minute);
    supervisor.tick();
  };
  return { home, env, store, start, host, tick, supervise, said, watchRoot };
}

const down = (minute: number, since: number, turns = 1) =>
  `ACTION host-unanswered host:build-1 down ${minute - since} since ${iso(since)} turns ${turns}`;

describe('the supervisor keeps when each listed host answered', () => {
  test('an answer, then the first unanswered tick, which later failures keep', () => {
    const t = setup();
    t.start();
    t.tick(0);
    expect(readHostAnswers(t.home)).toEqual({
      'build-1': { checkedAt: iso(0), answeredAt: iso(0) },
    });
    t.host.down = true;
    t.tick(1);
    t.tick(3);
    expect(readHostAnswers(t.home)).toEqual({
      'build-1': {
        checkedAt: iso(3),
        answeredAt: iso(0),
        unansweredSince: iso(1),
      },
    });
    t.host.down = false;
    t.tick(4);
    expect(readHostAnswers(t.home)).toEqual({
      'build-1': { checkedAt: iso(4), answeredAt: iso(4) },
    });
    // A second session whose start answer is lost, so its next start fails
    // beside the first one's poll while the host is down.
    t.host.down = false;
    t.host.failStart = true;
    const starting = t.start();
    t.tick(5);
    expect(t.store.read(starting).turn?.starting).toBeDefined();
    t.host.failStart = false;
    t.host.down = true;
    t.tick(6);
    t.tick(7);
    t.host.down = false;
    t.tick(8);
    // Each outage is said once, not on every tick, and so is its end.
    expect(t.said.filter((line) => line.startsWith('host build-1'))).toEqual([
      'host build-1: runner connection failed',
      'host build-1 answers again',
      'host build-1: runner connection failed',
      'host build-1 answers again',
    ]);
  });

  test('a runner that refuses still answers', () => {
    const t = setup();
    t.start();
    t.tick(0);
    t.host.refuse = true;
    t.tick(2);
    expect(readHostAnswers(t.home)).toEqual({
      'build-1': { checkedAt: iso(2), answeredAt: iso(2) },
    });
  });

  test('an answers file that cannot be read is written afresh, and the watch keeps its marks meanwhile', () => {
    const t = setup();
    t.start();
    t.tick(0);
    writeFileSync(hostAnswersPath(t.home), '{');
    const read = hostWatch({
      home: t.home,
      root: t.watchRoot,
      now: at(1),
      persist: true,
      env: t.env,
    });
    expect(read).toEqual({ lines: [], incomplete: true });
    const fresh = setup();
    mkdirSync(join(fresh.home, 'hosts'));
    writeFileSync(hostAnswersPath(fresh.home), '{');
    fresh.start();
    fresh.tick(1);
    expect(
      fresh.said.filter((line) => line.startsWith('host answers unreadable: ')),
    ).toHaveLength(1);
    expect(readHostAnswers(fresh.home)).toEqual({
      'build-1': { checkedAt: iso(1), answeredAt: iso(1) },
    });
  });

  test('a host with no turn is not called and keeps its reading; a host no longer listed is dropped', async () => {
    const t = setup();
    t.tick(0);
    expect(existsSync(hostAnswersPath(t.home))).toBe(false);
    const id = t.start();
    t.tick(1);
    // Polled at minute 2 until the turn's CLI has ended and its end is read.
    const deadline = Date.now() + 20_000;
    while (t.store.read(id).status !== 'idle') {
      if (Date.now() > deadline) throw Error('the turn did not end');
      await new Promise((resolve) => setTimeout(resolve, 50));
      t.tick(2);
    }
    expect(readHostAnswers(t.home)['build-1']?.checkedAt).toBe(iso(2));
    // No turn there: the host is not called, and its reading stays.
    t.tick(30);
    expect(readHostAnswers(t.home)['build-1']).toEqual({
      checkedAt: iso(2),
      answeredAt: iso(2),
    });
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [] },
      t.env,
    );
    t.tick(31);
    expect(readHostAnswers(t.home)).toEqual({});
  });
});

describe('the watch tells the lead about a host that stops answering', () => {
  test('after 5 minutes without an answer, then hourly while it lasts, and once when it answers again', () => {
    const t = setup();
    t.start();
    expect(t.tick(0).lines).toEqual([]);
    t.host.down = true;
    // The first unanswered tick starts the count; nothing within the limit.
    for (let minute = 1; minute < 1 + HOST_UNANSWERED_LIMIT_MIN; minute++)
      expect(t.tick(minute)).toEqual({
        lines: [],
        sent: [],
        incomplete: false,
      });
    const first = t.tick(1 + HOST_UNANSWERED_LIMIT_MIN);
    expect(first.lines).toEqual([down(6, 1)]);
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]).toContain(down(6, 1));
    expect(first.sent[0]).toContain(
      'HOST ACTION: build-1 has not answered since 2026-12-26 03:01 UTC, with 1 turn of this project on it.',
    );
    // Still raised, not sent again within the hour.
    for (let minute = 8; minute < 6 + HOST_TOLD_EVERY_MIN; minute += 2)
      expect(t.tick(minute).sent).toEqual([]);
    // Past the turn's deadline and grace its session is held as lost; the
    // turn's stop still waits for the host, so it still counts.
    const reminder = t.tick(6 + HOST_TOLD_EVERY_MIN);
    expect(reminder.lines).toEqual([down(66, 1)]);
    expect(reminder.sent).toHaveLength(1);
    t.host.down = false;
    const back = t.tick(70);
    expect(back.lines).toEqual([
      `ACTION host-unanswered host:build-1 back 69 since ${iso(1)}`,
    ]);
    expect(back.sent).toHaveLength(1);
    expect(back.sent[0]).toContain(
      'build-1 answers again after 69 min without an answer.',
    );
    expect(t.tick(72).sent).toEqual([]);
    // Its turns over, the supervisor no longer calls it: it still answered,
    // so the line stays raised for its whole time and then goes.
    const idle = t.tick(80);
    expect(readHostAnswers(t.home)['build-1']?.checkedAt).not.toBe(iso(80));
    expect(idle).toEqual({
      lines: [`ACTION host-unanswered host:build-1 back 69 since ${iso(1)}`],
      sent: [],
      incomplete: false,
    });
    expect(t.tick(70 + HOST_BACK_KEPT_MIN)).toEqual({
      lines: [],
      sent: [],
      incomplete: false,
    });
    expect(
      JSON.parse(readFileSync(join(t.watchRoot, 'watch-hosts.json'), 'utf8')),
    ).toEqual({ 'build-1': { lastTold: iso(66) } });
  });

  test('an idle host that answered keeps no send marks, so another host is told when it answers again', () => {
    const t = setup();
    t.start(PROJECT.team, 'build-1');
    t.start(PROJECT.team, 'build-2');
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    expect(t.tick(6).lines).toEqual([
      down(6, 1),
      down(6, 1).replace('build-1', 'build-2'),
    ]);
    t.host.down = false;
    expect(t.tick(10).lines).toHaveLength(2);
    // Both idle from here; build-2 runs another turn and goes down again.
    t.start(PROJECT.team, 'build-2');
    t.tick(20);
    t.host.down = true;
    t.host.only = new Set(['build-2']);
    t.tick(21);
    for (let minute = 26; minute < 66; minute += 4)
      expect(t.tick(minute).incomplete).toBe(false);
    expect(t.tick(66).lines).toEqual([
      `ACTION host-unanswered host:build-2 down 45 since ${iso(21)} turns 1`,
    ]);
    t.host.down = false;
    const back = t.tick(68);
    expect(back.lines).toEqual([
      `ACTION host-unanswered host:build-2 back 47 since ${iso(21)}`,
    ]);
    expect(back.sent).toHaveLength(1);
  });

  test('an idle host that answered while the watch was away is still told as back', () => {
    const t = setup();
    t.start();
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    expect(t.tick(6).sent).toHaveLength(1);
    t.host.down = false;
    // The supervisor's ticks go on; the watch's next pass is 9 minutes on.
    t.supervise(7);
    t.supervise(8);
    const back = t.tick(15, { supervisor: false });
    expect(back.lines).toEqual([
      `ACTION host-unanswered host:build-1 back 14 since ${iso(1)}`,
    ]);
    expect(back.sent).toHaveLength(1);
  });

  test('a stale gap after a tell keeps the send mark, so the line is not sent again within the hour', () => {
    const t = setup();
    t.start();
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    expect(t.tick(6).sent).toHaveLength(1);
    t.tick(8);
    // The supervisor stops: at 14 its reading from 8 is stale.
    expect(t.tick(14, { supervisor: false })).toEqual({
      lines: [],
      sent: [],
      incomplete: true,
    });
    const again = t.tick(16);
    expect(again.lines).toEqual([down(16, 1)]);
    expect(again.sent).toEqual([]);
    expect(t.tick(6 + HOST_TOLD_EVERY_MIN).sent).toHaveLength(1);
  });

  test('a new outage after an hourly reminder waits an hour from the reminder', () => {
    const t = setup();
    t.start();
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    expect(t.tick(6).sent).toHaveLength(1);
    expect(t.tick(66).sent).toHaveLength(1);
    t.host.down = false;
    expect(t.tick(70).sent).toHaveLength(1);
    t.start();
    t.tick(71);
    t.host.down = true;
    t.tick(72);
    for (let minute = 78; minute < 66 + HOST_TOLD_EVERY_MIN; minute += 4)
      expect(t.tick(minute).sent).toEqual([]);
    const told = t.tick(66 + HOST_TOLD_EVERY_MIN);
    expect(told.lines).toEqual([down(126, 72)]);
    expect(told.sent).toHaveLength(1);
  });

  test('an unreadable answers file keeps the send marks until it is read again', () => {
    const t = setup();
    t.start();
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    expect(t.tick(6).sent).toHaveLength(1);
    const file = hostAnswersPath(t.home);
    const good = readFileSync(file, 'utf8');
    writeFileSync(file, '{');
    expect(t.tick(8, { supervisor: false })).toEqual({
      lines: [],
      sent: [],
      incomplete: true,
    });
    writeFileSync(file, good);
    const again = t.tick(10);
    expect(again.lines).toEqual([down(10, 1)]);
    expect(again.sent).toEqual([]);
  });

  test('a told host taken off the list raises nothing and keeps only when it was told', () => {
    const t = setup();
    t.start();
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    expect(t.tick(6).sent).toHaveLength(1);
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [] },
      t.env,
    );
    expect(t.tick(8)).toEqual({ lines: [], sent: [], incomplete: false });
    expect(
      JSON.parse(readFileSync(join(t.watchRoot, 'watch-hosts.json'), 'utf8')),
    ).toEqual({ 'build-1': { lastTold: iso(6) } });
  });

  test('a told outage whose turns are gone for a pass keeps its send mark', () => {
    const t = setup();
    const id = t.start();
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    expect(t.tick(6).sent).toHaveLength(1);
    const record = join(t.home, 'sessions', `${id}.json`);
    const good = readFileSync(record, 'utf8');
    writeFileSync(record, '{');
    expect(t.tick(8, { supervisor: false })).toEqual({
      lines: [],
      sent: [],
      incomplete: true,
    });
    writeFileSync(record, good);
    const again = t.tick(10);
    expect(again.lines).toEqual([down(10, 1)]);
    expect(again.sent).toEqual([]);
  });

  test('a host that comes and goes is told at most once an hour', () => {
    const t = setup();
    t.start();
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    expect(t.tick(6).sent).toHaveLength(1);
    t.host.down = false;
    expect(t.tick(8).sent).toHaveLength(1);
    // Down again: a second outage within the hour after the first was told.
    t.start();
    t.tick(9);
    t.host.down = true;
    t.tick(10);
    for (let minute = 15; minute < 6 + HOST_TOLD_EVERY_MIN; minute += 5)
      expect(t.tick(minute)).toEqual({
        lines: [],
        sent: [],
        incomplete: false,
      });
    const told = t.tick(6 + HOST_TOLD_EVERY_MIN);
    expect(told.lines).toEqual([down(66, 10)]);
    expect(told.sent).toHaveLength(1);
  });

  test('a host with no turns of the project, or a reading the supervisor no longer refreshes, raises nothing', () => {
    const t = setup();
    t.start('another-team');
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    expect(t.tick(10)).toEqual({ lines: [], sent: [], incomplete: false });
    expect(t.tick(11, { team: 'another-team' }).lines).toEqual([down(11, 1)]);
    // The supervisor stopped: its last reading goes stale, and tells nothing.
    expect(
      t.tick(30, { supervisor: false, team: 'another-team' }).lines,
    ).toEqual([]);
  });

  test('a session with no team label counts for every project, and a record that cannot be read for none', () => {
    const t = setup();
    const unlabelled = t.start();
    t.store.update(unlabelled, (record) => ({ ...record, labels: {} }));
    t.tick(0);
    t.host.down = true;
    t.tick(1);
    writeFileSync(
      join(t.home, 'sessions', '00000000-0000-4000-8000-000000000000.json'),
      '{',
    );
    expect(t.tick(6).lines).toEqual([down(6, 1)]);
  });

  test("the lead's manual read writes nothing", () => {
    const t = setup();
    t.start();
    t.tick(0, { persist: false });
    t.host.down = true;
    t.tick(1, { persist: false });
    expect(t.tick(6, { persist: false }).lines).toEqual([down(6, 1)]);
    expect(existsSync(join(t.watchRoot, 'watch-hosts.json'))).toBe(false);
  });

  test('a hint is given only for the lines the probe writes', () => {
    expect(hostUnansweredHint(down(6, 1, 3))).toContain('with 3 turns of');
    expect(
      hostUnansweredHint('ACTION host-unanswered host:build-1 down 6'),
    ).toBeUndefined();
  });
});

describe('the doctor names sessions on hosts no longer listed and turns held as lost', () => {
  test('a lost turn past its deadline and grace, then its host removed from the list', () => {
    const t = setup();
    const id = t.start();
    t.tick(0);
    expect(remoteSessionsCheck(t.home, ['build-1'], t.env)).toEqual({
      name: 'remote sessions',
      ok: true,
      lines: [
        'remote sessions: none placed on an unlisted host, no turn held as lost, and every session record read',
      ],
    });
    t.host.down = true;
    const deadline = Date.parse(t.store.read(id).turn!.deadline);
    t.tick((deadline + 600_001 - START) / 60_000);
    const lost = t.store.read(id);
    expect(lost.held).toBe('host-unreachable');
    const check = remoteSessionsCheck(t.home, ['build-1'], t.env)!;
    expect(check.ok).toBe(false);
    expect(check.lines).toEqual([
      `session ${id} (reviewer) on build-1 holds turn 1 as lost since ${lost.lastTurn!.endedAt}: host-unreachable`,
      `session ${id} (reviewer): its lost turn 1 may still run on build-1, which the supervisor stops once build-1 answers`,
    ]);
    expect(check.fix).toContain('resume each session held as lost');
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [] },
      t.env,
    );
    const removed = remoteSessionsCheck(t.home, [], t.env)!;
    expect(removed.lines[0]).toBe(
      `session ${id} (reviewer) is placed on build-1, which installation-settings.json no longer lists: no turn of it runs there`,
    );
    expect(removed.fix).toContain('list each host again');
  });

  test('a session record that cannot be read fails the check', () => {
    const t = setup();
    t.start();
    const bad = '00000000-0000-4000-8000-000000000000';
    writeFileSync(join(t.home, 'sessions', `${bad}.json`), '{');
    const check = remoteSessionsCheck(t.home, ['build-1'], t.env)!;
    expect(check.ok).toBe(false);
    expect(check.lines).toEqual([
      `session ${bad}: session ${bad} is not valid JSON`,
    ]);
    expect(check.fix).toContain('repair or remove each session record');
  });

  test('an installation that never placed a session remotely sees nothing new', () => {
    const t = setup();
    writeInstallationSettings(
      t.home,
      { runtime: 'standalone', hosts: [] },
      t.env,
    );
    expect(remoteSessionsCheck(t.home, [], t.env)).toBeUndefined();
    // Local sessions only: still nothing.
    t.start(PROJECT.team, 'local');
    expect(remoteSessionsCheck(t.home, [], t.env)).toBeUndefined();
  });
});
