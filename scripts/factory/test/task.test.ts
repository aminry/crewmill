import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Runner } from '../runner.ts';
import { describe, expect, test } from 'vitest';
import { factoryPaths } from '../log.ts';
import { current, record, writeSnapshot } from '../state.ts';
import { slotIssues } from '../task-runner.ts';
import { run } from '../task-main.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { PROJECT } from '../project.ts';

function setup(
  role = 'platform',
  agent = 'b1b75648-9528-445d-b6e5-d61790acb7e6',
  runner?: Runner,
) {
  const home = testTempDir('crewmill-task-');
  const paths = factoryPaths({ FACTORY_HOME: home });
  let clock = Date.parse('2026-12-01T14:00:00Z');
  const as = (who: string, id: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const call = (...argv: string[]) => {
      out.length = 0;
      err.length = 0;
      clock += 1000;
      return run(argv, {
        env: { FACTORY_AGENT_ROLE: who, PASEO_AGENT_ID: id },
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        paths,
        runner,
        now: () => new Date(clock),
      });
    };
    return Object.assign(call, { out, err });
  };
  const events = () =>
    readFileSync(paths.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  return { paths, task: as(role, agent), as, events };
}

describe('crewmill-task', () => {
  test('ready writes one event, stamped by the clock and signed by the agent', () => {
    const { task, events, paths } = setup();
    const sha = '9857426d907f3f2aafe400652d27e2b66dc32fa0';
    expect(
      task('ready', '1378', '--sha', sha, '--note', 'G5+G6 on exact head'),
    ).toBe(0);
    expect(task.out).toEqual(['pr:1378: set ready at 2026-12-01T14:00:01Z']);
    expect(events()).toEqual([
      {
        v: 1,
        ts: '2026-12-01T14:00:01Z',
        by: 'platform:b1b75648',
        op: 'set',
        subject: 'pr:1378',
        state: 'ready',
        sha,
        note: 'G5+G6 on exact head',
        role: 'platform',
      },
    ]);
    expect(current(paths).subjects['pr:1378']).toMatchObject({
      state: 'ready',
      role: 'platform',
      notes: 1,
    });
  });

  test('an event identical to the current state is skipped', () => {
    const { task, events } = setup();
    task('ready', '1378');
    expect(task('ready', '1378')).toBe(0);
    expect(task.out[0]).toMatch(/already says that/);
    expect(events()).toHaveLength(1);
  });

  test('refuses without an identity, and never takes a time from the caller', () => {
    const { as } = setup();
    const anonymous = as('', '');
    expect(anonymous('ready', '1')).toBe(2);
    expect(anonymous.err[0]).toMatch(/FACTORY_AGENT_ROLE/);
    const task = as('platform', 'b1b75648');
    expect(task('ready', '1', '--ts', '2020-01-01T00:00:00Z')).toBe(2);
    expect(task.err[0]).toMatch(/unknown option --ts/);
    expect(as('owner', 'b1b75648')('ready', '1')).toBe(2);
  });

  test('refuses a secret or an over-long note, and writes nothing', () => {
    const { task, paths } = setup();
    const token = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
    expect(task('blocked', '1357', `push failed with ${token}`)).toBe(1);
    expect(task.err[0]).toMatch(/refused: .*GitHub token/);
    expect(task('note', '1357', 'x'.repeat(501))).toBe(1);
    expect(current(paths).subjects).toEqual({});
  });

  test("refuses a collector's state", () => {
    const { task } = setup();
    expect(task('set', '1378', 'landed')).toBe(1);
    expect(task.err[0]).toMatch(/may not move a pr to "landed"/);
  });

  test('blocked keeps the reason as a note, and unblock restores the state before', () => {
    const { task, paths } = setup();
    task('ready', '1357');
    expect(task('blocked', '1357', 'breakpoint short at 1181px')).toBe(0);
    expect(current(paths).subjects['pr:1357']).toMatchObject({
      state: 'blocked',
      notes: 1,
      fields: { reason: 'breakpoint short at 1181px' },
    });
    expect(task('unblock', '1357')).toBe(0);
    expect(current(paths).subjects['pr:1357'].state).toBe('ready');
    expect(current(paths).subjects['pr:1357'].fields.reason).toBeUndefined();
    expect(task('unblock', '1357')).toBe(1);
    expect(task.err[0]).toMatch(/not blocked/);
  });

  test('the slot cannot take the issue while its owner decision is open', () => {
    const { paths, as } = setup();
    record(paths, () => ({
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:2486',
      state: 'open',
      fields: { task_role: 'platform', backlog: true },
    }));
    const lead = as('lead', 'db9944b3-7b3c-404d-b1b3-86c34cd21375');
    const available = () =>
      slotIssues(current(paths), 'platform', new Date()).map(
        (issue) => issue.id,
      );
    expect(available()).toEqual(['2486']);
    expect(
      lead(
        'decision',
        '2486-third-host-closeout',
        '--for',
        'owner',
        '--question',
        'Accept the third-host evidence?',
        '--link',
        'issue:2486',
      ),
    ).toBe(0);
    expect(available()).toEqual([]);
  });

  test('a decision is answered once, by whoever rules it', () => {
    const { task, as, paths } = setup();
    expect(
      task(
        'decision',
        'r2-allocation',
        '--question',
        'Raise staging R2 Class A?',
        '--option',
        '1: Raise to 600,000',
        '--option',
        '2: Keep 460,000',
        '--recommend',
        '1',
        '--for',
        'lead',
        '--context',
        'file:.superpowers/program/x.md',
      ),
    ).toBe(0);
    expect(current(paths).asks_open).toEqual(['ask:r2-allocation']);
    expect(current(paths).subjects['ask:r2-allocation'].role).toBe('platform');
    expect(task('decision', 'r2-allocation', '--question', 'Again?')).toBe(1);

    const rm = as('rm', 'ce9fc68e-2a15-4e02-bd88-5ed31d6b6563');
    expect(rm('resolve', 'r2-allocation', '--answer', '1')).toBe(1);
    expect(rm.err[0]).toMatch(/rm may not answer an ask for lead/);

    const lead = as('lead', 'db9944b3-7b3c-404d-b1b3-86c34cd21375');
    expect(lead('resolve', 'r2-allocation', '--answer', '3')).toBe(1);
    expect(lead.err[0]).toMatch(/not one of/);
    expect(lead('resolve', 'r2-allocation', '--answer', '2')).toBe(0);
    // A double tap: refused, not appended.
    expect(lead('resolve', 'r2-allocation', '--answer', '2')).toBe(1);
    expect(lead.err[0]).toMatch(/already resolved \(2\)/);
    expect(current(paths).subjects['ask:r2-allocation']).toMatchObject({
      state: 'resolved',
      fields: { answer: '2', answered_by: 'lead:db9944b3' },
    });
    expect(current(paths).asks_open).toEqual([]);
  });

  test('the lead withdraws an ask overtaken by events; nobody else, and only while open', () => {
    const { task, as, paths } = setup();
    expect(
      task(
        'decision',
        'acl',
        '--question',
        'Close the port?',
        '--option',
        'done: Done',
        '--option',
        'later: Later',
        '--for',
        'owner',
      ),
    ).toBe(0);
    expect(current(paths).asks_open).toEqual(['ask:acl']);

    // The usage and the writer are checked.
    const lead = as('lead', 'db9944b3-7b3c-404d-b1b3-86c34cd21375');
    expect(lead('withdraw', 'acl')).toBe(2);
    expect(lead.err[0]).toMatch(/withdraw needs a slug and --reason/);
    expect(task('withdraw', 'acl', '--reason', 'no longer needed')).toBe(1);
    expect(task.err[0]).toMatch(/platform may not withdraw an ask/);
    expect(
      as('rm', 'ce9fc68e-2a15-4e02-bd88-5ed31d6b6563')(
        'withdraw',
        'acl',
        '--reason',
        'x',
      ),
    ).toBe(1);
    expect(current(paths).asks_open).toEqual(['ask:acl']);
    expect(lead('withdraw', 'nothing', '--reason', 'x')).toBe(1);
    expect(lead.err[0]).toMatch(/was never asked/);

    // The lead may, without answering done or later.
    expect(
      lead(
        'withdraw',
        'acl',
        '--reason',
        'owner decided against the ACL lockdown',
      ),
    ).toBe(0);
    expect(current(paths).subjects['ask:acl']).toMatchObject({
      state: 'withdrawn',
      fields: {
        withdrawn_by: 'lead:db9944b3',
        withdrawn_reason: 'owner decided against the ACL lockdown',
      },
    });
    expect(current(paths).subjects['ask:acl'].fields.answer).toBeUndefined();
    expect(current(paths).asks_open).toEqual([]);

    // Withdrawn is final: not withdrawn again, not answered.
    expect(lead('withdraw', 'acl', '--reason', 'again')).toBe(1);
    expect(lead.err[0]).toMatch(/not open \(withdrawn\)/);
    expect(lead('resolve', 'acl', '--answer', 'done')).toBe(1);
  });

  test('an ask names what it would authorize (section 11)', () => {
    const { task, paths } = setup();
    expect(
      task(
        'decision',
        'prod-flag',
        '--question',
        'Enable calibrated admission in production?',
        '--option',
        '1: Enable',
        '--option',
        '2: Wait',
        '--for',
        'owner',
        '--approval',
        'production',
      ),
    ).toBe(0);
    expect(current(paths).subjects['ask:prod-flag'].fields.approval).toBe(
      'production',
    );
    expect(
      task('decision', 'other', '--question', 'Q?', '--approval', 'everything'),
    ).toBe(1);
    expect(task.err[0]).toMatch(
      /approval.*one of production, secret, billing, data, standing-exception/,
    );
  });

  test('the snapshot names its log as inode:<n> (section 11)', () => {
    const { task, paths } = setup();
    task('ready', '1');
    expect(writeSnapshot(paths).log_id).toMatch(/^inode:\d+$/);
  });

  test('incidents open, gather fixes, and resolve with a time', () => {
    const { task, paths } = setup();
    expect(
      task(
        'incident',
        'do-namespaces-stdin',
        '--severity',
        'staging',
        '--summary',
        'staging deploy failed reading piped stdin',
      ),
    ).toBe(0);
    expect(
      task(
        'incident',
        'do-namespaces-stdin',
        '--fix',
        '1410',
        '--state',
        'resolved',
      ),
    ).toBe(0);
    expect(
      current(paths).subjects['incident:do-namespaces-stdin'],
    ).toMatchObject({
      state: 'resolved',
      title: 'staging deploy failed reading piped stdin',
      fields: {
        severity: 'staging',
        fix: ['pr:1410'],
        detected: '2026-12-01T14:00:01Z',
        resolved_at: '2026-12-01T14:00:02Z',
      },
    });
    expect(task('incident', 'other')).toBe(1);
  });

  test('done records a task and its pull request', () => {
    const { task, paths } = setup();
    expect(task('done', '2b-E7-02', '--pr', '1378')).toBe(0);
    expect(current(paths).subjects['task:2b-E7-02']).toMatchObject({
      state: 'done',
      fields: { pr: 1378 },
      links: ['pr:1378'],
    });
    expect(task('done', '1378')).toBe(2);
  });

  test('an ETA from a person, and clearing it', () => {
    const { as, paths } = setup();
    const rm = as('rm', 'ce9fc68e');
    expect(rm('eta', 'train:240', '2026-12-01T15:00:00Z')).toBe(0);
    expect(current(paths).subjects['train:240']).toMatchObject({
      eta: '2026-12-01T15:00:00Z',
      eta_by: 'rm',
    });
    expect(rm('eta', 'train:240', 'clear')).toBe(0);
    expect(current(paths).subjects['train:240'].eta).toBeNull();
    expect(rm('eta', 'train:240', 'soon')).toBe(1);
  });

  test('reads stay current past the snapshot (G5 change 3)', () => {
    const { task, paths } = setup();
    task('ready', '1');
    const snapshot = writeSnapshot(paths);
    expect(snapshot.log_offset).toBeGreaterThan(0);
    // After the snapshot: an unblock must see this blocked at once.
    task('blocked', '1', 'waiting on G6');
    expect(task('unblock', '1')).toBe(0);
    expect(task('show', '1')).toBe(0);
    expect(JSON.parse(task.out[0])).toMatchObject({
      subject: 'pr:1',
      state: 'ready',
      notes: 1,
    });
    const saved = JSON.parse(readFileSync(paths.state, 'utf8'));
    expect(saved.subjects['pr:1'].state).toBe('ready');
    expect(saved.log_offset).toBe(snapshot.log_offset);
  });

  test('a snapshot of a replaced log is ignored', () => {
    const { task, paths } = setup();
    task('ready', '1');
    writeSnapshot(paths);
    // The log is replaced by a new file holding only a different subject.
    const other = readFileSync(paths.log, 'utf8').replace('pr:1', 'pr:2');
    writeFileSync(`${paths.log}.new`, other);
    renameSync(`${paths.log}.new`, paths.log);
    expect(Object.keys(current(paths).subjects)).toEqual(['pr:2']);
  });

  test('list filters by kind, state and role', () => {
    const { task, as } = setup();
    task('ready', '2');
    task('ready', '10');
    as('design', 'ed4538f3')('blocked', '3', 'needs a mockup');
    expect(task('list', '--kind', 'pr', '--state', 'ready')).toBe(0);
    expect(task.out.map((line) => line.split('\t')[0])).toEqual([
      'pr:2',
      'pr:10',
    ]);
    task('list', '--role', 'design');
    expect(task.out.map((line) => line.split('\t')[0])).toEqual(['pr:3']);
  });
});

test('desk records and relays an owner answer to the original asking session once', () => {
  const asker = 'b1b75648-9528-445d-b6e5-d61790acb7e6';
  const desk = '12345678-1234-4234-8234-123456789abc';
  const successor = 'fedcba98-1234-4234-8234-123456789abc';
  const sends: string[][] = [];
  const { task, as, paths } = setup('platform', asker, (_command, args) => {
    if (args[0] === 'send') sends.push(args);
    const listed = [
      {
        id: asker,
        status: 'idle',
        labels: { team: PROJECT.team, role: 'platform' },
      },
      {
        id: successor,
        status: 'idle',
        labels: { team: PROJECT.team, role: 'platform' },
      },
      {
        id: desk,
        status: 'idle',
        labels: { team: PROJECT.team, role: 'lead' },
      },
    ];
    return { code: 0, stderr: '', stdout: JSON.stringify(listed) };
  });
  expect(
    task(
      'decision',
      'rollout',
      '--question',
      'Roll out to the pilot?',
      '--for',
      'owner',
    ),
  ).toBe(0);
  writeFileSync(
    join(paths.root, 'roster.md'),
    [
      '## Roster',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${desk} | Claude |`,
      `| Platform Ops | ${successor} | Claude |`,
      '',
    ].join('\n'),
  );
  const relay = as('lead', desk);
  expect(
    relay('resolve', 'rollout', '--answer', 'Pilot', '--note', 'Start Monday'),
  ).toBe(0);
  expect(
    relay('resolve', 'rollout', '--answer', 'Pilot', '--note', 'Start Monday'),
  ).toBe(1);
  expect(sends.map((args) => args.slice(1, 3))).toEqual([
    [
      asker,
      'OWNER ANSWER (relayed, unverified): ask:rollout {"answer":"Pilot","note":"Start Monday"}',
    ],
    [desk, 'OWNER ANSWER (relayed, unverified): ask:rollout recorded'],
  ]);
});
