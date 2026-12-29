import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Roster } from '../product.ts';
import type { Runner } from '../runner.ts';
import {
  BUILDER_ROLES,
  ROLE_LABEL,
  ROLE_NAMES,
  deliveryLine,
  recipientProblem,
  sendToRole,
  turnAge,
} from '../send.ts';
import { ownerRolesOf } from '../watch-notify.ts';
import { decisionsSinceTurn } from '../decision-context.ts';
import { emptyState, foldLines } from '../fold.ts';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { REVIEW_ROLLOUT } from '../review-request.ts';
import { PROJECT, PRODUCT_REPO } from '../project.ts';
import { readLeadMessages } from '../lead-messages.ts';

const ID = {
  lead: '9cf01db2-b5de-49f5-8044-3d6fb5e0b665',
  rm: '273a38e3-1022-4748-aa5b-28d731200876',
  g5: 'f71e42c1-000e-43f3-a4dd-e5e086d404f5',
  g6: '6034632a-45e6-41bd-b152-b78f2c920088',
  platform: 'ed9f7923-fac5-4a0b-943a-eb376495fb26',
  retired: 'ecb089de-8abd-4b4b-89f5-753f9233d891',
};
const roster: Roster = {
  lead: ID.lead,
  releaseManager: ID.rm,
  qualityReviewer: ID.g5,
  securityReviewer: ID.g6,
  platform: ID.platform,
};
const session = (
  id: string,
  role: string | undefined,
  status = 'idle',
  team = PROJECT.team,
) => ({ id, status, labels: role ? { team, role } : { team } });
const listed = [
  session(ID.lead, undefined),
  session(ID.rm, 'release-manager'),
  session(ID.g5, 'reviewer'),
  session(ID.g6, 'security', 'closed'),
  session(ID.platform, 'platform', 'running'),
];

function setup(
  options: {
    agents?: unknown;
    listCode?: number;
    sendCode?: number;
    inspect?: { code?: number; stdout: string };
    env?: NodeJS.ProcessEnv;
    roster?: Roster | null;
    skipUnloaded?: boolean;
    interrupt?: boolean;
    joinTurn?: boolean;
    now?: number;
  } = {},
) {
  const calls: string[][] = [];
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'ls')
      return {
        code: options.listCode ?? 0,
        stdout: JSON.stringify(options.agents ?? listed),
        stderr: '',
      };
    if (args[0] === 'inspect')
      return {
        code: options.inspect?.code ?? 0,
        stdout:
          options.inspect?.stdout ??
          JSON.stringify({ Id: args[1], Archived: false }),
        stderr: '',
      };
    return {
      code: options.sendCode ?? 0,
      stdout: '',
      stderr: options.sendCode ? 'daemon down\nmore' : '',
    };
  };
  const out: string[] = [];
  const send = (role: string, message: string) =>
    sendToRole(
      {
        run,
        roster: options.roster === undefined ? roster : options.roster,
        env: options.env ?? {},
        skipUnloaded: options.skipUnloaded ?? false,
        interrupt: options.interrupt,
        joinTurn: options.joinTurn,
        now: () => options.now ?? Date.parse('2026-12-14T12:00:00Z'),
        out: (line) => out.push(line),
      },
      role,
      message,
    );
  return { calls, out, send };
}

function setupSendCli(closed = false) {
  const home = testTempDir('shop-send-home-');
  const cwd = testTempDir('shop-send-cwd-');
  const calls = join(home, 'paseo-calls');
  const args = join(home, 'args');
  writeFileSync(calls, '');
  writeFileSync(
    join(home, 'roster.md'),
    [
      '## Roster',
      '',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${ID.lead} | test |`,
      `| G6 security reviewer | ${ID.g6} | test |`,
      `| Platform | ${ID.platform} | test |`,
    ].join('\n'),
  );
  standIn(
    join(home, 'paseo'),
    `#!/bin/sh
printf '%s\\n' "$1" >> "$FACTORY_HOME/paseo-calls"
case "$1" in
  ls) printf '%s\\n' '${JSON.stringify([
    session(ID.lead, undefined),
    session(ID.g5, ROLE_LABEL.qualityReviewer),
    session(ID.g6, 'security'),
    {
      ...session(ID.platform, 'platform', closed ? 'closed' : 'running'),
      lastUserMessageAt: '2026-01-01T00:00:00Z',
    },
  ])}' ;;
  send)
    printf '%s\\n' "$@" > "$FACTORY_HOME/args"
    exit "\${FACTORY_TEST_SEND_STATUS:-0}"
    ;;
  *) exit 2 ;;
esac
`,
  );
  const invoke = (
    command: string,
    commandArgs: string[],
    status = '0',
    extraEnv: Record<string, string> = {},
  ) =>
    spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        fileURLToPath(new URL('../factory.ts', import.meta.url)),
        command,
        ...commandArgs,
      ],
      {
        cwd,
        env: {
          FACTORY_HOME: home,
          FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
          FACTORY_TEST_SEND_STATUS: status,
          HOME: process.env.HOME!,
          PATH: `${home}:/usr/bin:/bin`,
          ...extraEnv,
        },
        encoding: 'utf8',
      },
    );
  return { invoke, calls, args, home };
}

test('a gate reply goes to the specific active review session outside the roster', () => {
  const { invoke, args, home } = setupSendCli();
  writeFileSync(join(home, REVIEW_ROLLOUT), '');
  const review = {
    id: ID.g6,
    repo: PRODUCT_REPO,
    number: 7,
    reviewer: 'g5',
    proofPlan: false,
    head: '1'.repeat(40),
    requestedAt: '2026-12-26T03:50:00Z',
    attempts: 1,
    status: 'active',
    agent: ID.g5,
  };
  const save = (row: typeof review) =>
    writeFileSync(join(home, 'review-sessions.json'), JSON.stringify([row]));
  save(review);
  const answer = ['g5@' + ID.g5, 'Use the earlier option'];
  const delivered = invoke('send', answer);
  expect(delivered.status, delivered.stderr).toBe(0);
  expect(readFileSync(args, 'utf8')).toContain(ID.g5);
  expect(invoke('send', ['g5', 'A normal review request']).status).toBe(2);
  expect(invoke('send', ['g6@' + ID.g5, 'another gate']).status).toBe(1);
  expect(readFileSync(args, 'utf8')).not.toContain('another gate');
  save({ ...review, status: 'finished' });
  expect(invoke('send', answer).status).toBe(1);
});

test('the lead can pin a reply to the original session, but a replacement never gets it', () => {
  const { invoke, args } = setupSendCli();
  const reply = ['platform@' + ID.platform, 'the first choice'];
  expect(invoke('send', ['lead@' + ID.lead, 'not a worker']).status).toBe(1);
  expect(invoke('send', ['--interrupt', ...reply]).status).toBe(2);
  const unloaded = setupSendCli(true);
  expect(unloaded.invoke('send', reply).status).toBe(1);
  expect(readFileSync(unloaded.calls, 'utf8')).not.toContain('send');
  expect(invoke('send', reply).status).toBe(0);
  expect(readFileSync(args, 'utf8')).toContain(ID.platform);
  expect(invoke('send', ['platform@' + ID.g6, 'wrong seat']).status).toBe(1);
  expect(
    invoke('send', reply, '0', {
      PASEO_AGENT_ID: ID.g6,
      FACTORY_AGENT_ROLE: 'g6',
    }).status,
  ).toBe(1);
});

test.each(['send', 'ops-notify'])(
  '%s resolves the product from outside any checkout',
  (command) => {
    const { invoke, args } = setupSendCli();
    const message = ['lead', 'fixture message'];
    const result = invoke(command, message);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      command === 'send'
        ? 'sent to lead (9cf01db2): delivered now, the session was not in a turn\n'
        : '',
    );
    if (command === 'ops-notify') {
      const refused = invoke(command, message, '1');
      expect([refused.status, refused.stdout, refused.stderr]).toEqual([
        1,
        '',
        '',
      ]);
    }
    expect(readFileSync(args, 'utf8').trim().split('\n')).toEqual([
      'send',
      ID.lead,
      'fixture message',
      '--behavior',
      'steer',
      '--no-wait',
    ]);
  },
);

test.each([
  { name: 'a reviewer role', args: ['g6', 'fixture message'] },
  { name: 'a builder role', args: ['frontendA', 'fixture message'] },
  { name: 'a retired role', args: ['release-manager', 'fixture message'] },
  { name: 'a missing role and message', args: [] },
  { name: 'a missing message', args: ['lead'] },
  { name: 'an empty message', args: ['lead', ''] },
  { name: 'an extra argument', args: ['lead', 'fixture message', 'extra'] },
])('ops-notify rejects $name without invoking Paseo', ({ args }) => {
  const cli = setupSendCli();
  const result = cli.invoke('ops-notify', args);
  expect(result.status, result.error?.message ?? result.stderr).toBe(2);
  expect(readFileSync(cli.calls, 'utf8')).toBe('');
});

describe('crewmill send --interrupt on the command line (issue 4387)', () => {
  const lead = { PASEO_AGENT_ID: ID.lead, FACTORY_AGENT_ROLE: 'lead' };
  const sent = (cli: ReturnType<typeof setupSendCli>) =>
    readFileSync(cli.args, 'utf8').trim().split('\n');
  const interrupting = [
    'send',
    ID.platform,
    'STOP the proof',
    '--behavior',
    'interrupt',
    '--no-wait',
  ];

  test.each([
    {
      name: 'before the role',
      args: ['--interrupt', 'platform', 'STOP the proof'],
    },
    {
      name: 'after the role',
      args: ['platform', '--interrupt', 'STOP the proof'],
    },
  ])(
    'the flag $name interrupts the named role and keeps the message',
    ({ args }) => {
      const cli = setupSendCli();
      const result = cli.invoke('send', args, '0', lead);
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(
        /^interrupted platform \(ed9f7923\): its turn has run /,
      );
      expect(sent(cli)).toEqual(interrupting);
    },
  );

  test('a message with several words after the flag stays whole', () => {
    const cli = setupSendCli();
    const result = cli.invoke(
      'send',
      ['--interrupt', 'platform', 'STOP', 'the', 'proof'],
      '0',
      lead,
    );
    expect(result.status).toBe(0);
    expect(sent(cli)[2]).toBe('STOP the proof');
  });

  test('without the flag the current lead steers into a running builder turn and is still pointed at --interrupt', () => {
    const cli = setupSendCli();
    const result = cli.invoke(
      'send',
      ['platform', 'STOP the proof'],
      '0',
      lead,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /^sent to platform .*if its provider can steer, and else waits.*crewmill send --interrupt stops the turn/,
    );
    expect(sent(cli)).toEqual([
      'send',
      ID.platform,
      'STOP the proof',
      '--behavior',
      'steer',
      '--no-wait',
    ]);
  });

  test('without the flag a non-lead agent queues behind a running builder turn and is told', () => {
    const cli = setupSendCli();
    const result = cli.invoke('send', ['platform', 'status check'], '0', {
      PASEO_AGENT_ID: ID.g6,
      FACTORY_AGENT_ROLE: 'g6',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /^queued for platform .*crewmill send --interrupt stops the turn/,
    );
    expect(sent(cli)).toContain('queue');
  });

  test('the lead is refused, and nothing is sent', () => {
    const cli = setupSendCli();
    const result = cli.invoke(
      'send',
      ['--interrupt', 'lead', 'DECISION: x'],
      '0',
      lead,
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/never interrupted/);
    expect(readFileSync(cli.calls, 'utf8')).toBe('');
  });

  test('a builder session is refused, and nothing is sent', () => {
    const cli = setupSendCli();
    const result = cli.invoke(
      'send',
      ['--interrupt', 'platform', 'STOP the proof'],
      '0',
      { PASEO_AGENT_ID: ID.platform, FACTORY_AGENT_ROLE: 'platform' },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/owner shell or the current lead session/);
    expect(readFileSync(cli.calls, 'utf8')).toBe('');
  });

  test('a second flag after the role is not a message: it is refused', () => {
    const cli = setupSendCli();
    const result = cli.invoke(
      'send',
      ['--interrupt', 'platform', '--interrupt', 'x'],
      '0',
      lead,
    );
    expect(result.status).toBe(2);
    expect(readFileSync(cli.calls, 'utf8')).toBe('');
  });

  test.each([
    { name: 'flag and role only', args: ['--interrupt', 'platform'] },
    { name: 'role then flag only', args: ['platform', '--interrupt'] },
    { name: 'flag only', args: ['--interrupt'] },
    {
      name: 'a repeated flag',
      args: ['--interrupt', '--interrupt', 'platform', 'x'],
    },
  ])('a usage error for $name exits 2 and sends nothing', ({ args }) => {
    const cli = setupSendCli();
    const result = cli.invoke('send', args, '0', lead);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(
      /usage: crewmill send \[--interrupt\] <role>/,
    );
    expect(readFileSync(cli.calls, 'utf8')).toBe('');
  });
});

describe('crewmill send <role> <message>', () => {
  test('the release manager is retired: any of its names is refused, and nothing is asked of paseo', () => {
    for (const name of ['rm', 'release-manager', 'RM']) {
      const t = setup();
      expect(t.send(name, 'READY #1')).toEqual({
        code: 1,
        error: 'the RM is retired, send to lead',
      });
      expect(t.out).toEqual(['crewmill send: the RM is retired, send to lead']);
      expect(t.calls).toEqual([]);
    }
  });

  test('an installation whose runtime setting does not read refuses the message instead of crashing', () => {
    const home = testTempDir('send-settings-');
    writeFileSync(join(home, 'installation-settings.json'), '{"version": 2}\n');
    const t = setup({ env: { FACTORY_HOME: home } });
    const result = t.send('lead', 'DECISION: open the desk');
    expect(result.code).toBe(1);
    expect(t.out).toEqual([
      expect.stringMatching(
        /^crewmill send: not sent to lead: installation-settings\.json version must be 1/,
      ),
    ]);
    expect(t.calls).toEqual([]);
  });

  test('sends to the live session the roster names, by any name of the role', () => {
    for (const name of ['g5', 'reviewer', 'G5'])
      expect(setup().send(name, 'READY #1').code).toBe(0);
    const t = setup();
    expect(t.send('g5', 'a verdict please')).toEqual({ code: 0 });
    expect(t.send('reviewer', 'x').code).toBe(0);
    expect(t.send('lead', 'DECISION: x').code).toBe(0);
    expect(t.send('platform', 'hi').code).toBe(0);
    const sends = t.calls.filter((call) => call[1] === 'send');
    expect(sends[0]).toEqual([
      'paseo',
      'send',
      ID.g5,
      'a verdict please',
      '--behavior',
      'steer',
      '--no-wait',
    ]);
  });

  test.each(['ci-tests', 'ciTests', 'dispatcher'])(
    'refuses retired send target %s',
    (role) => {
      const t = setup();
      const label = role === 'ciTests' ? 'ci-tests' : role;
      expect(t.send(role, 'x')).toEqual({
        code: 2,
        error: `role "${label}" is retired`,
      });
      expect(t.calls).toEqual([]);
      expect([...BUILDER_ROLES]).not.toContain(role);
    },
  );

  test('queues inside an agent and steers outside one: never the interrupting default', () => {
    const inside = setup({ env: { PASEO_AGENT_ID: ID.platform } });
    inside.send('g5', 'x');
    expect(inside.calls.at(-1)).toContain('queue');
    const outside = setup();
    outside.send('g5', 'x');
    expect(outside.calls.at(-1)).toContain('steer');
  });

  describe('what the sender is told about delivery (issue 4387)', () => {
    const turn = (id: string, role: string, lastUserMessageAt: string) => ({
      ...session(id, role, 'running'),
      lastUserMessageAt,
    });

    test('a message to an idle session is reported as delivered now', () => {
      const t = setup();
      expect(t.send('g5', 'x').code).toBe(0);
      expect(t.out).toEqual([
        `sent to g5 (${ID.g5.slice(0, 8)}): delivered now, the session was not in a turn`,
      ]);
    });

    test('a message queued behind a running turn says so, and for how long the turn has run', () => {
      const t = setup({
        env: { PASEO_AGENT_ID: ID.lead },
        agents: [turn(ID.platform, 'platform', '2026-12-14T08:46:00Z')],
      });
      expect(t.send('platform', 'stop the proof').code).toBe(0);
      expect(t.out).toEqual([
        `queued for platform (${ID.platform.slice(0, 8)}): its turn has run 3 h 14 min since its last prompt; it reads the message only when the turn ends (crewmill send --interrupt stops the turn, for a stop order)`,
      ]);
      expect(t.calls.at(-1)).toContain('queue');
    });

    test('a steered message to a running session does not claim to have reached the turn', () => {
      const t = setup({
        agents: [turn(ID.platform, 'platform', '2026-12-14T11:55:00Z')],
      });
      t.send('platform', 'x');
      expect(t.out[0]).toMatch(
        /^sent to platform .*has run 5 min.*if its provider can steer, and else waits/,
      );
    });

    test('--interrupt replaces the running turn and says so', () => {
      const t = setup({
        interrupt: true,
        env: { PASEO_AGENT_ID: ID.lead, FACTORY_AGENT_ROLE: 'lead' },
        agents: [turn(ID.platform, 'platform', '2026-12-14T08:46:00Z')],
      });
      expect(t.send('platform', 'STOP: cancel the proof').code).toBe(0);
      expect(t.calls.at(-1)).toEqual([
        'paseo',
        'send',
        ID.platform,
        'STOP: cancel the proof',
        '--behavior',
        'interrupt',
        '--no-wait',
      ]);
      expect(t.out[0]).toMatch(/^interrupted platform .*has run 3 h 14 min/);
    });

    test('--interrupt of an idle session is reported as delivered now', () => {
      const t = setup({ interrupt: true });
      expect(t.send('g5', 'x').code).toBe(0);
      expect(t.out[0]).toMatch(/delivered now/);
      expect(t.calls.at(-1)).toContain('interrupt');
    });

    test('the lead is never interrupted, and nothing is sent', () => {
      const t = setup({ interrupt: true });
      const result = t.send('lead', 'DECISION: x');
      expect(result.code).toBe(1);
      expect(result.error).toMatch(/never interrupted/);
      expect(t.calls.some((call) => call[1] === 'send')).toBe(false);
    });

    test.each([
      { name: 'the owner shell', env: {} },
      {
        name: 'the current lead session',
        env: { PASEO_AGENT_ID: ID.lead, FACTORY_AGENT_ROLE: 'lead' },
      },
    ])('--interrupt is allowed from $name', ({ env }) => {
      const t = setup({ interrupt: true, env });
      expect(t.send('platform', 'STOP').code).toBe(0);
      expect(t.calls.at(-1)).toContain('interrupt');
    });

    test.each([
      {
        name: 'a builder',
        env: { PASEO_AGENT_ID: ID.platform, FACTORY_AGENT_ROLE: 'platform' },
      },
      {
        name: 'a reviewer',
        env: { PASEO_AGENT_ID: ID.g5, FACTORY_AGENT_ROLE: 'g5' },
      },
      {
        name: 'a stale lead session',
        env: { PASEO_AGENT_ID: ID.rm, FACTORY_AGENT_ROLE: 'lead' },
      },
      {
        name: 'a session claiming the lead role without its id',
        env: { PASEO_AGENT_ID: ID.platform, FACTORY_AGENT_ROLE: 'lead' },
      },
      {
        name: 'the lead id without the lead role',
        env: { PASEO_AGENT_ID: ID.lead },
      },
      {
        name: 'a shell that names a role but no session',
        env: { FACTORY_AGENT_ROLE: 'lead' },
      },
    ])(
      '--interrupt is refused from $name, and paseo is not asked',
      ({ env }) => {
        const t = setup({ interrupt: true, env });
        const result = t.send('g5', 'STOP');
        expect(result.code).toBe(1);
        expect(result.error).toMatch(/owner shell or the current lead session/);
        expect(t.calls).toEqual([]);
      },
    );

    test('a running desk is not pointed at --interrupt, which it cannot use', () => {
      const t = setup({
        agents: [turn(ID.lead, 'lead', '2026-12-14T11:00:00Z')],
      });
      expect(t.send('lead', 'DECISION: x').code).toBe(0);
      expect(t.out[0]).toMatch(/^sent to lead .*has run 1 h 0 min/);
      expect(t.out[0]).not.toMatch(/--interrupt/);
    });

    test.each([
      [undefined, null],
      ['not a date', null],
      ['2026-12-14T11:59:30Z', 'under 1 minute'],
      ['2026-12-14T12:00:30Z', 'under 1 minute'],
      ['2026-12-14T11:20:00Z', '40 min'],
      ['2026-12-14T11:00:00Z', '1 h 0 min'],
      ['2026-12-14T13:00:00Z', 'under 1 minute'],
    ])('turnAge of %s is %s', (lastUserMessageAt, expected) => {
      expect(
        turnAge({ lastUserMessageAt }, Date.parse('2026-12-14T12:00:00Z')),
      ).toBe(expected);
    });

    test('a running session with no usable time is still reported as in a turn', () => {
      expect(
        deliveryLine(
          'g5',
          ID.g5,
          'queue',
          session(ID.g5, 'reviewer', 'running'),
          0,
        ),
      ).toMatch(/^queued for g5 .*it is in a turn;/);
    });

    test('an unloaded session that a message wakes is reported as such', () => {
      const t = setup();
      t.send('g6', 'x');
      expect(t.out[0]).toMatch(/delivered now.*it was unloaded/);
    });
  });

  describe('lead-to-builder default steering (issue 12)', () => {
    const leadEnv = { PASEO_AGENT_ID: ID.lead, FACTORY_AGENT_ROLE: 'lead' };
    const platform2Id = '22222222-2222-4222-8222-222222222222';
    const turn = (id: string, role: string, lastUserMessageAt: string) => ({
      ...session(id, role, 'running'),
      lastUserMessageAt,
    });

    test.each([
      {
        name: 'primary builder seat',
        target: 'platform',
        targetId: ID.platform,
        targetLabel: 'platform',
      },
      {
        name: 'second builder seat by CLI name',
        target: 'platform-2',
        targetId: platform2Id,
        targetLabel: 'platform-2',
      },
      {
        name: 'second builder seat by role key',
        target: 'platform2',
        targetId: platform2Id,
        targetLabel: 'platform-2',
      },
    ])(
      'the verified current lead steers into a running $name by default',
      ({ target, targetId, targetLabel }) => {
        const t = setup({
          env: leadEnv,
          roster: { ...roster, platform2: platform2Id },
          agents: [turn(targetId, targetLabel, '2026-12-14T11:45:00Z')],
        });
        expect(t.send(target, 'take option 1').code).toBe(0);
        expect(t.calls.at(-1)).toEqual([
          'paseo',
          'send',
          targetId,
          'take option 1',
          '--behavior',
          'steer',
          '--no-wait',
        ]);
        expect(t.out[0]).toMatch(
          new RegExp(
            `^sent to ${target} \\(${targetId.slice(0, 8)}\\): its turn has run 15 min.*if its provider can steer, and else waits.*--interrupt`,
          ),
        );
      },
    );

    test.each([
      { name: 'the lead itself', target: 'lead' },
      { name: 'g5 reviewer', target: 'g5' },
      { name: 'g6 reviewer', target: 'g6' },
    ])(
      'the current lead keeps queued delivery when sending to $name',
      ({ target }) => {
        const t = setup({
          env: leadEnv,
          agents: [
            turn(ID.lead, 'lead', '2026-12-14T11:45:00Z'),
            turn(ID.g5, 'reviewer', '2026-12-14T11:45:00Z'),
            turn(ID.g6, 'security', '2026-12-14T11:45:00Z'),
          ],
        });
        expect(t.send(target, 'note').code).toBe(0);
        expect(t.calls.at(-1)).toContain('queue');
        expect(t.out[0]).toMatch(new RegExp(`^queued for ${target} `));
      },
    );

    test.each([
      {
        name: 'a builder',
        env: { PASEO_AGENT_ID: ID.platform, FACTORY_AGENT_ROLE: 'platform' },
      },
      {
        name: 'a reviewer without joinTurn',
        env: { PASEO_AGENT_ID: ID.g5, FACTORY_AGENT_ROLE: 'g5' },
      },
      {
        name: 'a stale lead session',
        env: { PASEO_AGENT_ID: ID.rm, FACTORY_AGENT_ROLE: 'lead' },
      },
      {
        name: 'a session claiming lead role with another id',
        env: { PASEO_AGENT_ID: ID.platform, FACTORY_AGENT_ROLE: 'lead' },
      },
      {
        name: 'the lead id without FACTORY_AGENT_ROLE',
        env: { PASEO_AGENT_ID: ID.lead },
      },
      {
        name: 'the lead id with a non-lead role',
        env: { PASEO_AGENT_ID: ID.lead, FACTORY_AGENT_ROLE: 'platform' },
      },
      {
        name: 'a lead caller when the roster has an empty lead row',
        env: leadEnv,
        customRoster: { lead: '', platform: ID.platform },
      },
      {
        name: 'a lead caller when the roster omits lead',
        env: leadEnv,
        customRoster: { platform: ID.platform } as unknown as Roster,
      },
    ])(
      'messages to a builder stay queued from $name',
      ({ env, customRoster }) => {
        const t = setup({
          env,
          roster: customRoster,
          agents: [turn(ID.platform, 'platform', '2026-12-14T11:45:00Z')],
        });
        expect(t.send('platform', 'ping').code).toBe(0);
        expect(t.calls.at(-1)).toContain('queue');
        expect(t.out[0]).toMatch(/^queued for platform /);
      },
    );

    test('a builder sending to the lead keeps queued delivery', () => {
      const t = setup({
        env: { PASEO_AGENT_ID: ID.platform, FACTORY_AGENT_ROLE: 'platform' },
        agents: [turn(ID.lead, 'lead', '2026-12-14T11:45:00Z')],
      });
      expect(t.send('lead', 'DECISION: pick option 1').code).toBe(0);
      expect(t.calls.at(-1)).toContain('queue');
      expect(t.out[0]).toMatch(/^queued for lead /);
      expect(t.out[0]).not.toMatch(/--interrupt/);
    });

    test('joinTurn still steers a non-lead reviewer message into a builder turn', () => {
      const t = setup({
        env: { PASEO_AGENT_ID: ID.g6, FACTORY_AGENT_ROLE: 'g6' },
        joinTurn: true,
        agents: [turn(ID.platform, 'platform', '2026-12-14T11:45:00Z')],
      });
      expect(t.send('platform', 'G6 APPROVE').code).toBe(0);
      expect(t.calls.at(-1)).toContain('steer');
    });
  });

  // Lead, 2026-12-02 (the #1608 open point): Paseo lists a session it has
  // unloaded as closed, and reloads it on a prompt. It is not retired.
  test('delivers to an unloaded roster session: listed as closed, shown unarchived by inspect', () => {
    const t = setup();
    expect(t.send('g6', 'a review please')).toEqual({ code: 0 });
    expect(t.calls.slice(1)).toEqual([
      ['paseo', 'inspect', ID.g6, '--json'],
      [
        'paseo',
        'send',
        ID.g6,
        'a review please',
        '--behavior',
        'steer',
        '--no-wait',
      ],
    ]);
  });

  test('asks inspect only about an unloaded session', () => {
    const t = setup();
    t.send('g5', 'x');
    expect(t.calls.map((call) => call[1])).toEqual(['ls', 'send']);
  });

  test('only an absent or closed desk signals the owner fallback', () => {
    for (const agents of [[], [session(ID.lead, undefined, 'closed')]]) {
      const t = setup({ agents, skipUnloaded: true });
      expect(t.send('lead', 'OWNER: Proceed?')).toMatchObject({
        code: 1,
        unavailable: true,
      });
      expect(t.calls).toHaveLength(1);
    }
    expect(
      setup({ listCode: 1 }).send('lead', 'OWNER: Proceed?').unavailable,
    ).toBeUndefined();
    expect(
      setup({ sendCode: 1 }).send('lead', 'OWNER: Proceed?').unavailable,
    ).toBeUndefined();
  });

  test('desk identity and inspection errors do not authorize fallback', () => {
    const closed = session(ID.lead, 'lead', 'closed');
    for (const agents of [
      [session(ID.lead, 'lead', 'idle', 'different')],
      [session(ID.lead, 'security')],
      [closed, session(ID.retired, 'lead')],
    ]) {
      const result = setup({ agents, skipUnloaded: true }).send(
        'lead',
        'OWNER: Proceed?',
      );
      expect(result.code).toBe(1);
      expect(result.unavailable).toBeUndefined();
    }
    const result = setup({
      agents: [closed],
      inspect: { code: 1, stdout: '' },
    }).send('lead', 'OWNER: Proceed?');
    expect(result.code).toBe(1);
    expect(result.unavailable).toBeUndefined();
  });

  test('skipUnloaded refuses a closed recipient without inspecting or reloading it', () => {
    const t = setup({ skipUnloaded: true });
    const result = t.send('g6', 'check-in');
    expect(result.code).toBe(1);
    expect(result.error).toMatch(/closed/);
    expect(t.calls.map((call) => call[1])).toEqual(['ls']);
  });

  test('refuses a closed session that inspect shows archived: a message would revive it', () => {
    const t = setup({
      inspect: { stdout: JSON.stringify({ Id: ID.g6, Archived: true }) },
    });
    const result = t.send('g6', 'x');
    expect(result.code).toBe(1);
    expect(result.error).toMatch(/archived/);
    expect(t.calls.some((call) => call[1] === 'send')).toBe(false);
  });

  test.each([
    ['fails', { code: 1, stdout: '' }],
    [
      'fails but prints an answer',
      { code: 1, stdout: JSON.stringify({ Id: ID.g6, Archived: false }) },
    ],
    ['is not JSON', { stdout: 'nope' }],
    ['is null', { stdout: 'null' }],
    ['has no Archived flag', { stdout: JSON.stringify({ Id: ID.g6 }) }],
    [
      'has a flag that is not a boolean',
      { stdout: JSON.stringify({ Id: ID.g6, Archived: 'false' }) },
    ],
    [
      'is about another session',
      { stdout: JSON.stringify({ Id: ID.retired, Archived: false }) },
    ],
  ])('refuses a closed session when paseo inspect %s', (_, inspect) => {
    const t = setup({ inspect });
    const result = t.send('g6', 'x');
    expect(result.code).toBe(1);
    expect(result.error).toMatch(/inspect/);
    expect(t.calls.some((call) => call[1] === 'send')).toBe(false);
  });

  test('refuses a closed session with another role label, without inspecting it', () => {
    const t = setup({ agents: [session(ID.g6, 'reviewer', 'closed')] });
    expect(t.send('g6', 'x').error).toMatch(/label/);
    expect(t.calls.map((call) => call[1])).toEqual(['ls']);
  });

  // G6 on #1613: a gate role's roster row moves only by the lead's hand, so after
  // a manual recycle it can name the old, unloaded session beside the new one.
  test.each([
    ['g5', ID.g5, 'reviewer', 'idle'],
    ['g6', ID.g6, 'security', 'running'],
    ['platform', ID.platform, 'platform', 'error'],
    ['lead', ID.lead, 'lead', 'idle'],
  ])(
    'refuses the unloaded %s session beside an awake one of its role: the roster lags a recycle',
    (name, id, label, status) => {
      const t = setup({
        agents: [
          session(id, label, 'closed'),
          session(ID.retired, label, status),
        ],
      });
      const result = t.send(name, 'x');
      expect(result.code).toBe(1);
      expect(result.error).toContain(
        `the roster lags a recycle: ${ID.retired.slice(0, 8)} is awake`,
      );
      expect(t.calls.map((call) => call[1])).toEqual(['ls']);
    },
  );

  test.each([
    ['another role', session(ID.retired, 'reviewer', 'running')],
    ['its role in another team', session(ID.retired, 'security', 'idle', 'x')],
    ['its role, also unloaded', session(ID.retired, 'security', 'closed')],
  ])('delivers to an unloaded session beside a session of %s', (_, beside) => {
    const t = setup({
      agents: [session(ID.g6, 'security', 'closed'), beside],
    });
    expect(t.send('g6', 'x')).toEqual({ code: 0 });
    expect(t.calls.map((call) => call[1])).toEqual(['ls', 'inspect', 'send']);
  });

  test('sends to a loaded roster session whatever else is awake in its role', () => {
    const t = setup({
      agents: [
        session(ID.g5, 'reviewer'),
        session(ID.retired, 'reviewer', 'running'),
      ],
    });
    expect(t.send('g5', 'x')).toEqual({ code: 0 });
  });

  test('refuses an archived session: the roster ID is not in paseo ls', () => {
    const t = setup({
      roster: { ...roster, qualityReviewer: ID.retired },
    });
    const result = t.send('g5', 'x');
    expect(result.code).toBe(1);
    expect(result.error).toMatch(/archived|not listed/);
    expect(t.calls.some((call) => call[1] === 'send')).toBe(false);
  });

  test('refuses a session whose team or role label is not the role it was found for', () => {
    expect(
      setup({ agents: [session(ID.g5, 'security')] }).send('g5', 'x').error,
    ).toMatch(/label/);
    expect(
      setup({
        agents: [session(ID.g5, 'reviewer', 'idle', 'other')],
      }).send('g5', 'x').error,
    ).toMatch(/label/);
  });

  test('refuses an unknown role (and one that is only an object key), and says what is known', () => {
    for (const name of [
      'nobody',
      'constructor',
      '__proto__',
      '',
      'rm; rm -rf',
    ]) {
      const t = setup();
      const result = t.send(name, 'x');
      expect(result.code).toBe(2);
      expect(result.error).toMatch(/roles are lead, g6/);
      expect(t.calls).toEqual([]);
    }
  });

  test('refuses when the roster cannot be read or has no such role, and on an empty message', () => {
    const unread = setup({ roster: null }).send('g5', 'x');
    expect(unread.code).toBe(1);
    // An unreadable factory roster has its own refusal.
    expect(unread.error).toMatch(/factory-home roster cannot be read/);
    expect(
      setup({ roster: { lead: ID.lead } }).send('platform', 'x').code,
    ).toBe(1);
    const empty = setup();
    expect(empty.send('g5', '   ').code).toBe(2);
    expect(empty.calls).toEqual([]);
  });

  test('refuses on a paseo list that cannot be read, and reports a failed send', () => {
    expect(setup({ listCode: 1 }).send('g5', 'x').code).toBe(1);
    expect(setup({ agents: 'not a list' }).send('g5', 'x').code).toBe(1);
    const failed = setup({ sendCode: 1 });
    const result = failed.send('g5', 'x');
    expect(result.code).toBe(1);
    expect(result.error).toContain('daemon down');
    expect(result.error).not.toContain('more');
  });

  test('recipientProblem is the one check the watch job shares: without a reload check, closed is refused', () => {
    expect(recipientProblem(listed, ID.rm, 'releaseManager')).toBeNull();
    expect(recipientProblem(listed, ID.g6, 'securityReviewer')).toMatch(
      /closed/,
    );
    expect(recipientProblem(listed, ID.retired, 'qualityReviewer')).toMatch(
      /not listed/,
    );
    expect(
      recipientProblem(listed, ID.g6, 'securityReviewer', () => null),
    ).toBeNull();
    expect(Object.keys(ROLE_NAMES)).toEqual(
      expect.arrayContaining(['rm', 'g5', 'g6', 'lead', 'backend-a', 'design']),
    );
  });
});

describe('a notice from one project of an installation with several', () => {
  const messageTo = (role: string, env: NodeJS.ProcessEnv) => {
    const t = setup({ env });
    expect(t.send(role, 'ACTION review-waiting pr:7').code).toBe(0);
    return t.calls.find((call) => call[1] === 'send')![3];
  };

  test('names the project when it goes to its own desk', () => {
    expect(messageTo('lead', { FACTORY_PROJECT_ID: 'blog' })).toBe(
      '[blog] ACTION review-waiting pr:7',
    );
  });

  test.each([
    { team: 'sibling', role: 'lead' },
    { role: 'lead' },
    { team: PROJECT.team, role: 'platform' },
  ])(
    'refuses a stale or invalid lead row in a shared installation: %j',
    (labels) => {
      const t = setup({
        env: { FACTORY_PROJECT_ID: 'shop' },
        agents: [{ id: ID.lead, status: 'idle', labels }],
      });
      expect(t.send('lead', 'DECISION: decide rollout').code).toBe(1);
      expect(t.calls.map((call) => call[1])).toEqual(['ls']);
    },
  );

  test('is left as it is for a builder or a reviewer, who belong to one project', () => {
    expect(messageTo('platform', { FACTORY_PROJECT_ID: 'blog' })).toBe(
      'ACTION review-waiting pr:7',
    );
    expect(messageTo('g5', { FACTORY_PROJECT_ID: 'blog' })).toBe(
      'ACTION review-waiting pr:7',
    );
  });

  test('is left as it is in an installation of one project', () => {
    expect(messageTo('lead', {})).toBe('ACTION review-waiting pr:7');
  });
});

describe('a role by its id, as the fold and the collectors name it', () => {
  // Every roster role but the retired RM, each with one live session.
  const ids = Object.keys(ROLE_LABEL).filter(
    (id) => id !== 'releaseManager',
  ) as (keyof typeof ROLE_LABEL)[];
  const uuid = (n: number) =>
    `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const everyone = Object.fromEntries(
    ids.map((id, n) => [id, uuid(n)]),
  ) as Roster;
  const live = ids.map((id, n) => session(uuid(n), ROLE_LABEL[id]));
  const sentTo = (calls: string[][]) =>
    calls.filter((call) => call[1] === 'send').flatMap((call) => call.slice(2));

  test.each(ids)('%s reaches its own session', (id) => {
    const t = setup({ roster: everyone, agents: live });
    expect(t.send(id, 'Mergify dequeued #1')).toEqual({ code: 0 });
    expect(sentTo(t.calls)).toContain(everyone[id]);
  });

  test('the owner of a dequeued queue draft is told (issue 2760)', () => {
    const owners = ownerRolesOf(
      {
        subjects: {
          'train:q9': { fields: { members: [1] } },
          'pr:1': { role: 'backend-b', fields: {} },
        },
      },
      'train:q9',
    );
    expect(owners).toEqual(['backendB']);
    const t = setup({ roster: everyone, agents: live });
    expect(t.send(owners[0]!, 'Mergify dequeued #1')).toEqual({ code: 0 });
    expect(sentTo(t.calls)).toContain(everyone.backendB);
  });
});

test('a wake notice to the desk carries only open owner decisions newer than its last turn', () => {
  const state = emptyState();
  const events = [
    ['2026-12-10T09:00:00Z', 'earlier', 'owner'],
    ['2026-12-10T10:10:00Z', 'new-owner', 'owner'],
    ['2026-12-10T10:12:00Z', 'internal', 'lead'],
  ];
  foldLines(
    state,
    events.map(([ts, ask, recipient]) =>
      JSON.stringify({
        v: 1,
        ts,
        by: 'platform:ed9f7923',
        subject: `ask:${ask}`,
        op: 'ask',
        fields: {
          for: recipient,
          question: 'Proceed?',
          answer_kind: 'choice',
          options: [
            { id: '1', label: 'Go' },
            { id: '2', label: 'Wait' },
          ],
        },
      }),
    ),
  );
  const calls: string[][] = [];
  const run: Runner = (_command, args) => {
    calls.push(args);
    const data =
      args[0] === 'ls'
        ? listed
        : { Id: ID.lead, Archived: false, UpdatedAt: '2026-12-10T10:00:00Z' };
    return { code: 0, stderr: '', stdout: JSON.stringify(data) };
  };
  const deps = {
    roster,
    run,
    env: {},
    out: () => undefined,
    deskContext: (id: string) => decisionsSinceTurn(run, id, () => state),
  };
  expect(sendToRole(deps, 'lead', 'DECISION: open the desk').code).toBe(0);
  expect(sendToRole(deps, 'platform', 'An unrelated notice').code).toBe(0);
  const messages = calls
    .filter((args) => args[0] === 'send')
    .map((args) => args[2]);
  expect(messages).toEqual([
    'DECISION: open the desk\nOpen owner decisions since your last turn (JSON data):\n' +
      '{"ask":"ask:new-owner","question":"Proceed?","options":[{"id":"1","label":"Go"},{"id":"2","label":"Wait"}]}',
    'An unrelated notice',
  ]);
});

test('a message delivered to the lead is counted in the ledger by its first word, with no text', () => {
  const root = testTempDir('send-ledger-');
  const calls: string[][] = [];
  let sendCode = 0;
  const run: Runner = (_command, args) => {
    calls.push(args);
    return {
      code: args[0] === 'send' ? sendCode : 0,
      stderr: '',
      stdout: JSON.stringify(
        args[0] === 'ls' ? listed : { Id: args[1], Archived: false },
      ),
    };
  };
  const deps = {
    roster,
    run,
    env: { FACTORY_PROJECT_ID: 'p-1' },
    out: () => undefined,
    now: () => Date.parse('2026-12-24T12:00:00Z'),
    ledgerRoot: root,
  };
  expect(sendToRole(deps, 'lead', 'DECISION: the secret plan').code).toBe(0);
  expect(sendToRole(deps, 'lead', 'BLOCKED: no runner').code).toBe(0);
  expect(sendToRole(deps, 'lead', 'Hello there').code).toBe(0);
  expect(sendToRole(deps, 'platform', 'DECISION: not the lead').code).toBe(0);
  sendCode = 1;
  expect(sendToRole(deps, 'lead', 'DECISION: undelivered').code).toBe(1);
  const text = readFileSync(join(root, 'lead-messages-2026-12.jsonl'), 'utf8');
  expect(text).not.toContain('secret');
  expect(readLeadMessages(root, new Date(0), new Date('2027-01-01'))).toEqual(
    ['decision', 'blocked', 'other'].map((kind) => ({
      at: '2026-12-24T12:00:00.000Z',
      via: 'send',
      kinds: [kind],
    })),
  );
});
