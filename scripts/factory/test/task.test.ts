import { publishOwnerItem, ownerInbox, remindLead } from '../inbox.ts';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Runner } from '../runner.ts';
import { describe, expect, test, vi } from 'vitest';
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
        '--summary',
        'Decide whether the third-host soak evidence is sufficient to close #2486. Accepting lets the platform queue move on.',
        '--link',
        'issue:2486',
      ),
    ).toBe(0);
    expect(available()).toEqual([]);
  });

  test('owner decisions require --summary and support --why and comment links', () => {
    const { task, paths } = setup();
    // Refuses an owner decision without --summary, or with a blank --summary.
    expect(
      task(
        'decision',
        'no-summary-owner',
        '--for',
        'owner',
        '--question',
        'Split the packages now?',
        '--option',
        '1: Split now',
        '--option',
        '2: Wait',
      ),
    ).toBe(2);
    expect(task.err[0]).toMatch(/--summary/);
    expect(
      task(
        'decision',
        'blank-summary-owner',
        '--for',
        'owner',
        '--question',
        'Split the packages now?',
        '--summary',
        '   ',
      ),
    ).toBe(2);
    expect(task.err[0]).toMatch(/--summary/);
    // Refuses --why without --recommend.
    expect(
      task(
        'decision',
        'why-without-rec',
        '--for',
        'owner',
        '--question',
        'Split the packages now?',
        '--summary',
        'Decide whether to split packages this week. Splitting unblocks independent releases.',
        '--option',
        '1: Split now',
        '--option',
        '2: Wait',
        '--why',
        'Keeps the release cut clean.',
      ),
    ).toBe(2);
    expect(task.err[0]).toMatch(/--why needs --recommend/);
    expect(current(paths).asks_open).toEqual([]);

    // Accepts a complete owner decision with --summary, --recommend, --why, and comment link.
    const commentUrl =
      'url:https://github.com/acme/shop/issues/3621#issuecomment-7869187002';
    expect(
      task(
        'decision',
        'packages-cut-3621',
        '--for',
        'owner',
        '--question',
        'Cut shared packages before the next release?',
        '--summary',
        'We need to decide whether to split the shared packages before the release cut. Waiting keeps the cut smaller, while splitting now unblocks two pending PRs.',
        '--option',
        '1: Split now',
        '--option',
        '2: Wait until after release',
        '--recommend',
        '1',
        '--why',
        'Unblocks both pending PRs with low migration risk.',
        '--context',
        commentUrl,
        '--link',
        'issue:3621',
        '--link',
        'pr:3640',
      ),
    ).toBe(0);
    expect(current(paths).subjects['ask:packages-cut-3621']).toMatchObject({
      state: 'open',
      links: ['issue:3621', 'pr:3640'],
      fields: {
        for: 'owner',
        summary:
          'We need to decide whether to split the shared packages before the release cut. Waiting keeps the cut smaller, while splitting now unblocks two pending PRs.',
        recommend: '1',
        recommend_why: 'Unblocks both pending PRs with low migration risk.',
        context: commentUrl,
      },
    });
  });

  test.each(['setup', 'signin'] as const)('verified %s completion', (kind) => {
    const { paths } = setup();
    const request = {
      kind,
      key: 'runtime',
      question: 'Proceed?',
      command: 'crewmill doctor',
      blocks: ['runtime'],
      preview: ['details'],
      digest: kind === 'setup' ? 'abc' : undefined,
    };
    publishOwnerItem(paths, request);
    const list = () => ownerInbox(current(paths));
    expect(list()).toMatchObject([{ kind, question: 'Proceed?' }]);
    if (kind === 'setup') {
      publishOwnerItem(paths, { ...request, digest: 'old' }, true);
      expect(list()).toHaveLength(1);
    }
    publishOwnerItem(paths, request, true);
    expect(list()).toEqual([]);
  });

  test('a snapshot from before hold timestamps recovers the handoff even after a later update', () => {
    const { paths } = setup();
    const subject = 'issue:42';
    const held = new Date('2026-12-01T09:00:00Z');
    const now = new Date('2026-12-06T09:00:00Z');
    const collect = (at: Date) =>
      record(
        paths,
        () => ({
          by: 'collector:backlog',
          subject,
          op: 'set',
          state: 'open',
        }),
        { now: () => at },
      );
    expect(collect(new Date('2026-11-25T09:00:00Z')).written).toBe(true);
    expect(
      record(
        paths,
        () => ({
          by: 'lead:12345678',
          subject,
          op: 'set',
          fields: { handoff_for: 'owner', desk_handoff: 'Waiting for owner' },
        }),
        { now: () => held },
      ).written,
    ).toBe(true);
    const old = writeSnapshot(paths, held);
    delete old.subjects[subject]!.fields.desk_handoff_since;
    writeFileSync(paths.state, JSON.stringify(old));
    expect(collect(new Date(now.getTime() - 60_000)).written).toBe(true);
    const upgraded = writeSnapshot(paths, now);
    expect(upgraded.subjects[subject]!.fields.desk_handoff_since).toBe(
      held.toISOString().replace('.000', ''),
    );
    expect(ownerInbox(current(paths), 'example', now)).toMatchObject([
      { kind: 'hold', ageSeconds: 432000 },
    ]);
  });

  test('the relay refuses shell, builder, other audiences and goal approvals', () => {
    const { task, paths, as } = setup('lead');
    const goal = 'goal-41-aaaaaaaaaaaa';
    for (const slug of [goal, 'routine', 'desk']) {
      expect(
        task(
          'decision',
          slug,
          '--question',
          'Proceed?',
          '--summary',
          'Check today.',
          '--for',
          slug === 'desk' ? 'lead' : 'owner',
        ),
      ).toBe(0);
    }
    const relay = (slug: string) => [
      'resolve',
      slug,
      '--relayed',
      '--answer',
      'yes',
    ];
    expect(task(...relay(goal))).toBe(1);
    expect(
      run(['resolve', goal, '--answer', 'yes'], {
        paths,
        env: {},
        ownerShell: true,
        out: () => {},
        err: () => {},
      }),
    ).toBe(1);
    expect(task(...relay('desk'))).toBe(1);
    expect(
      as(
        'platform',
        'b1b75648-9528-445d-b6e5-d61790acb7e6',
      )(...relay('routine')),
    ).toBe(1);
    expect(
      run(relay('routine'), {
        paths,
        env: {},
        ownerShell: true,
        out: () => {},
        err: () => {},
      }),
    ).toBe(1);
    expect(task('withdraw', 'routine', '--reason', 'old', '--relayed')).toBe(2);
    expect(current(paths).asks_open).toHaveLength(3);
    const send = vi.fn(() => {
      expect(existsSync(paths.lock)).toBe(true);
      return true;
    });
    const stale = current(paths);
    expect(
      ownerInbox(stale).find((item) => item.id === goal)?.command,
    ).toContain('send lead');
    const now = new Date('2026-12-03T12:00:00Z');
    expect(task('resolve', 'routine', '--answer', 'done', '--relayed')).toBe(0);
    remindLead(paths, stale, now, send);
    remindLead(paths, stale, now, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(existsSync(paths.lock)).toBe(false);
    expect(send).toHaveBeenCalledWith(expect.stringContaining('ask:' + goal));
    expect(send).not.toHaveBeenCalledWith(expect.stringContaining('resolve '));
    expect(send).not.toHaveBeenCalledWith(expect.stringContaining('routine'));
    expect(
      Object.values(current(paths).subjects).find(
        (s) => s.kind === 'ref' && s.id.startsWith('inbox-r-'),
      )?.updated,
    ).toBe('2026-12-03T12:00:00Z');
  });

  test('one migration notice for previously displayed holds and one reminder per stale item', () => {
    const { paths, task } = setup('lead');
    for (const subject of ['issue:41', 'issue:42']) {
      record(paths, () => ({
        by: 'collector:backlog',
        subject,
        op: 'set',
        state: 'open',
      }));
      expect(task('blocked', subject, 'after owner approval')).toBe(0);
    }
    const old = writeSnapshot(paths);
    for (const id of ['issue:41', 'issue:42'])
      delete old.subjects[id]!.fields.desk_handoff_for;
    delete old.subjects['issue:42']!.fields.desk_handoff_since;
    writeFileSync(paths.state, JSON.stringify(old));
    expect(ownerInbox(current(paths))).toEqual([]);
    const deliver = vi.fn(() => true);
    const tick = (time: string) =>
      remindLead(paths, current(paths), new Date(time), deliver);
    tick('2026-12-01T15:00:00Z');
    writeSnapshot(paths);
    tick('2026-12-01T16:00:00Z');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(expect.stringContaining('issue:41'));
    expect(deliver).toHaveBeenCalledWith(
      expect.stringContaining('--for owner'),
    );
    expect(deliver).not.toHaveBeenCalledWith(
      expect.stringContaining('issue:42'),
    );
    for (const slug of ['routine', 'protected']) {
      expect(
        task(
          'decision',
          slug,
          '--for',
          'owner',
          '--question',
          'Proceed?',
          '--summary',
          'Choose today.',
          ...(slug === 'protected' ? ['--approval', 'production'] : []),
        ),
      ).toBe(0);
    }
    expect(task('blocked', 'issue:42', 'Please review', '--for', 'owner')).toBe(
      0,
    );
    tick('2026-12-02T13:00:00Z');
    expect(deliver).toHaveBeenCalledTimes(1);
    deliver.mockReturnValueOnce(false);
    tick('2026-12-02T15:00:00Z');
    tick('2026-12-02T16:00:00Z');
    writeSnapshot(paths);
    tick('2026-12-03T16:00:00Z');
    expect(deliver).toHaveBeenCalledTimes(3);
    expect(deliver).toHaveBeenLastCalledWith(
      expect.stringContaining('unblock issue:42'),
    );
    expect(task('unblock', 'issue:42')).toBe(0);
    expect(deliver).toHaveBeenLastCalledWith(
      expect.stringContaining('resolve routine --relayed'),
    );
    expect(deliver).not.toHaveBeenCalledWith(
      expect.stringContaining('resolve protected'),
    );
    expect(task('resolve', 'protected', '--answer', 'yes', '--relayed')).toBe(
      1,
    );
    expect(task('resolve', 'routine', '--answer', 'yes', '--relayed')).toBe(0);
    expect(current(paths).subjects['ask:routine']!.fields).toMatchObject({
      answered_via: 'lead-relay',
      answer: 'yes',
    });
    expect(ownerInbox(current(paths)).map((i) => i.id)).toEqual(['protected']);
  });

  test('owner hold follows the desk field', () => {
    const { paths, as, task } = setup();
    expect(task('blocked', 'issue:42', 'Review', '--for', 'owner')).toBe(2);
    expect(
      as('lead', '12345678-1234-4234-8234-123456789abc')(
        'blocked',
        'pr:42',
        'Review',
        '--for',
        'owner',
      ),
    ).toBe(2);
    record(paths, () => ({
      by: 'collector:backlog',
      subject: 'issue:42',
      op: 'set',
      state: 'open',
    }));
    const lead = (reason: string, ...args: string[]) =>
      run(['blocked', 'issue:42', reason, ...args], {
        paths,
        env: {
          FACTORY_AGENT_ROLE: 'lead',
          PASEO_AGENT_ID: '12345678-1234-4234-8234-123456789abc',
        },
        out: () => {},
        err: () => {},
      });
    expect(lead('after owner approval')).toBe(0);
    expect(ownerInbox(current(paths))).toEqual([]);
    expect(lead('Review this', '--for', 'owner')).toBe(0);
    expect(ownerInbox(current(paths))).toMatchObject([
      { kind: 'hold', question: 'Review this' },
    ]);
    expect(lead('owner deferred')).toBe(0);
    expect(ownerInbox(current(paths))).toEqual([]);
    for (const reason of ['Waiting for owner', null]) {
      const result = record(paths, () => ({
        by: 'lead:12345678',
        subject: 'issue:42',
        op: 'set',
        fields: { handoff_for: 'owner', desk_handoff: reason },
      }));
      expect(result.written, JSON.stringify(result)).toBe(true);
      expect(ownerInbox(current(paths)).map((item) => item.kind)).toEqual(
        reason ? ['hold'] : [],
      );
    }
  });

  test.each(['decision', 'owner-msg'])('%s owner lifecycle', (kind) => {
    const { task, paths } = setup('lead');
    const id = kind + '-example';
    expect(
      task(
        'decision',
        id,
        '--for',
        'owner',
        '--summary',
        'Review the pending action.',
        '--question',
        'Proceed?',
      ),
    ).toBe(0);
    const list = () => ownerInbox(current(paths), 'example', new Date());
    expect(list()).toMatchObject([
      {
        id,
        kind: kind === 'owner-msg' ? 'message' : 'decision',
        question: 'Proceed?',
      },
    ]);
    const errors: string[] = [];
    expect(
      run(['resolve', id, '--answer', 'yes'], {
        paths,
        env: {},
        ownerShell: true,
        out: () => {},
        err: (line) => errors.push(line),
        now: () => new Date('2026-12-01T14:01:00Z'),
      }),
      errors.join(),
    ).toBe(0);
    expect(list()).toEqual([]);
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
        '--summary',
        'Decide whether to close the exposed debug port now. Leaving it open widens tailnet exposure.',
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
        '--summary',
        'Decide whether to enable calibrated admission in production today. It changes live merge-queue gating.',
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
      '--summary',
      'Decide whether to start the pilot rollout on Monday. Pilot users will receive the new build.',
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
  expect(sends.map((args) => args[args.indexOf('--behavior') + 1])).toEqual([
    'steer',
    'queue',
  ]);
});

test('only the current lead session on the roster may open, update or resolve queue-gate outage incidents', () => {
  const { task, as, paths } = setup();
  const leadId = '69d7e7e6-2a15-4e02-bd88-5ed31d6b6563';
  const spoofId = '99999999-2a15-4e02-bd88-5ed31d6b6563';
  const lead = as('lead', leadId);
  const spoofedLead = as('lead', spoofId);
  const rm = as('rm', 'ce9fc68e-2a15-4e02-bd88-5ed31d6b6563');

  // Non-lead roles cannot open queue-gate outage incidents.
  for (const caller of [task, rm]) {
    expect(
      caller(
        'incident',
        'actions-budget-quota-20261217',
        '--severity',
        'ci',
        '--summary',
        'Actions budget hit',
        '--detected',
        '2026-12-17T04:40:00Z',
      ),
    ).toBe(1);
    expect(caller.err[0]).toMatch(/queue-gate outage incident/);
  }

  // Without a roster entry matching the lead session, lead fails closed.
  expect(
    lead(
      'incident',
      'actions-budget-quota-20261217',
      '--severity',
      'ci',
      '--summary',
      'Actions budget hit',
      '--detected',
      '2026-12-17T04:40:00Z',
    ),
  ).toBe(1);
  expect(lead.err[0]).toMatch(/current lead session on the roster/);

  writeFileSync(
    join(paths.root, 'roster.md'),
    [
      '## Roster',
      '| Role | Agent ID | Model |',
      '| --- | --- | --- |',
      `| Lead | ${leadId} | Claude |`,
      '',
    ].join('\n'),
  );

  // Another session claiming role=lead is refused.
  expect(
    spoofedLead(
      'incident',
      'remote-test-line-20261217',
      '--severity',
      'ci',
      '--summary',
      'Remote test line outage',
      '--detected',
      '2026-12-17T10:53:00Z',
    ),
  ).toBe(1);
  expect(spoofedLead.err[0]).toMatch(/current lead session on the roster/);

  // The current lead session on the roster can open and resolve outage incidents.
  expect(
    lead(
      'incident',
      'actions-budget-quota-20261217',
      '--severity',
      'ci',
      '--summary',
      'Actions budget hit',
      '--detected',
      '2026-12-17T04:40:00Z',
    ),
  ).toBe(0);

  // Builders cannot resolve, set, or add notes to the lead's outage incident.
  expect(
    task(
      'incident',
      'actions-budget-quota-20261217',
      '--state',
      'resolved',
      '--resolved',
      '2026-12-17T04:41:00Z',
    ),
  ).toBe(1);
  expect(
    task('set', 'incident:actions-budget-quota-20261217', 'resolved'),
  ).toBe(1);
  expect(
    task('note', 'incident:actions-budget-quota-20261217', 'builder note'),
  ).toBe(1);

  expect(
    lead(
      'incident',
      'actions-budget-quota-20261217',
      '--state',
      'resolved',
      '--resolved',
      '2026-12-17T07:16:00Z',
    ),
  ).toBe(0);
  expect(
    current(paths).subjects['incident:actions-budget-quota-20261217'],
  ).toMatchObject({
    state: 'resolved',
    fields: {
      detected: '2026-12-17T04:40:00Z',
      resolved_at: '2026-12-17T07:16:00Z',
      outage_by: 'lead:69d7e7e6',
    },
  });
});

test.each([
  { args: ['--kind', 'choice'] },
  { args: ['--kind', 'choice', '--option', '1: Proceed'] },
  { args: ['--option', '1: Proceed'] },
])('incomplete choices return usage errors ($args)', ({ args }) => {
  const { task } = setup();
  expect(
    task(
      'decision',
      'incomplete',
      '--for',
      'owner',
      '--question',
      'Proceed?',
      '--summary',
      'Pick a route.',
      ...args,
    ),
  ).toBe(2);
  expect(task.err[0]).toContain('at least two --option');
});

test('resolve accepts --answer other --text on choice asks and refuses invalid options or missing/extra --text', () => {
  const { paths, task, as } = setup();
  const lead = as('lead', '69d7e7e6');
  // Option ID "other" is reserved on new choice asks.
  expect(
    task(
      'decision',
      'reserved-other',
      '--for',
      'owner',
      '--question',
      'Which approach?',
      '--summary',
      'Choose an approach for the package split.',
      '--option',
      '1: Keep separate',
      '--option',
      'other: Custom',
    ),
  ).toBe(1);

  expect(
    task(
      'decision',
      'pkg-split',
      '--for',
      'owner',
      '--question',
      'Keep packages separate?',
      '--summary',
      'Decide whether to keep separate packages or merge them before the freeze lifts.',
      '--option',
      '1: Keep separate',
      '--option',
      '2: Merge now',
      '--recommend',
      '1',
      '--why',
      'Avoids churn during the freeze.',
    ),
  ).toBe(0);

  // Refuses an answer that is neither a listed option nor "other".
  expect(lead('resolve', 'pkg-split', '--answer', '3')).toBe(1);
  // Refuses --answer other without --text.
  expect(lead('resolve', 'pkg-split', '--answer', 'other')).toBe(1);
  // Refuses empty --text (Usage -> exit 2).
  expect(
    lead('resolve', 'pkg-split', '--answer', 'other', '--text', '   '),
  ).toBe(2);
  // Refuses --text with a regular option.
  expect(lead('resolve', 'pkg-split', '--answer', '1', '--text', 'extra')).toBe(
    1,
  );
  // Refuses --text on another verb (Usage -> exit 2).
  expect(lead('note', 'ask:pkg-split', 'hi', '--text', 'nope')).toBe(2);
  expect(current(paths).subjects['ask:pkg-split']?.state).toBe('open');

  // Accepts --answer other --text "..." and records answer_text cleanly.
  expect(
    lead(
      'resolve',
      'pkg-split',
      '--answer',
      'other',
      '--text',
      'Keep separate until Wave 3 lands',
      '--note',
      'Revisit after Wave 3',
    ),
  ).toBe(0);
  expect(current(paths).subjects['ask:pkg-split']).toMatchObject({
    state: 'resolved',
    fields: {
      answer: 'other',
      answer_text: 'Keep separate until Wave 3 lands',
      answered_by: 'lead:69d7e7e6',
    },
  });
  task.out.length = 0;
  expect(task('show', 'ask:pkg-split')).toBe(0);
  expect(task.out.join('\n')).toContain('Keep separate until Wave 3 lands');
});

describe('owner inbox boundaries', () => {
  test.each([
    { PASEO_AGENT_ID: 'a' },
    { CREWMILL_SESSION_ID: 'b' },
    { FACTORY_AGENT_ROLE: 'lead' },
  ])('refuses session %j', (env) => {
    const { paths } = setup();
    const errors: string[] = [];
    expect(
      run(['resolve', 'example', '--answer', 'yes'], {
        paths,
        env,
        ownerShell: true,
        out: () => {},
        err: (line) => errors.push(line),
      }),
    ).toBe(2);
    expect(errors.join()).toContain('owner shell');
  });
  test('shell cannot create questions', () => {
    const { paths } = setup();
    expect(
      run(['decision', 'example'], {
        paths,
        env: {},
        ownerShell: true,
        out: () => {},
        err: () => {},
      }),
    ).toBe(2);
  });
  test.each(['lead', 'rm', 'owner'])(
    'refuses protected %s questions',
    (audience) => {
      const { paths, task } = setup('lead');
      expect(
        task(
          'decision',
          'guarded',
          '--question',
          'Apply?',
          '--for',
          audience,
          '--summary',
          'Check the change.',
          ...(audience === 'owner' ? ['--approval', 'production'] : []),
        ),
        task.err.join(),
      ).toBe(0);
      if (audience === 'owner')
        expect(ownerInbox(current(paths))[0]?.command).toContain('send lead');
      expect(
        run(['resolve', 'guarded', '--answer', 'yes'], {
          paths,
          env: {},
          ownerShell: true,
          out: () => {},
          err: () => {},
        }),
      ).toBe(1);
      expect(current(paths).asks_open).toContain('ask:guarded');
    },
  );
  test.each(['lead:12345678', 'collector:backlog'])(
    'rejects forged inbox writes from %s',
    async (by) => {
      const { eventProblem } = await import('../schema.ts');
      const { applyEvent, emptyState } = await import('../fold.ts');
      for (const subject of ['ref:inbox-fake', 'ref:main']) {
        const event = {
          by,
          subject,
          op: 'note' as const,
          v: 1,
          ts: '2026-12-01T14:00:00Z',
          fields: { inbox: null },
        };
        expect(eventProblem(event)).toContain('collector:inbox');
        const state = emptyState();
        expect(applyEvent(state, event)).toHaveLength(1);
        expect(state.subjects).toEqual({});
      }
    },
  );
  test('the live lead gets both choices and only an absent lead falls back', async () => {
    const { routeMessage } = await import('../commands/send.ts');
    const { paths } = setup();
    const env = {
      FACTORY_AGENT_ROLE: 'platform',
      PASEO_AGENT_ID: 'b1b75648-9528-445d-b6e5-d61790acb7e6',
    };
    const send = (result: { code: number; unavailable?: boolean }) =>
      routeMessage(
        paths,
        'lead',
        'OWNER: Proceed?',
        env,
        console.error,
        (notice, skip) => {
          expect(skip).toBe(true);
          expect(notice).toContain('crewmill send platform');
          expect(notice).toContain('crewmill-task decision owner-msg-');
          expect(notice).toContain('--option "<id>: <label>" --option');
          expect(notice).toContain('--recommend');
          expect(notice).toContain('--why');
          return result;
        },
      );
    expect(await send({ code: 0 })).toBe(0);
    expect(await send({ code: 1 })).toBe(1);
    expect(ownerInbox(current(paths))).toEqual([]);
    expect(await send({ code: 1, unavailable: true })).toBe(0);
    expect(ownerInbox(current(paths))).toMatchObject([
      { question: 'OWNER: Proceed?' },
    ]);
  });
  test('delivered owner messages tolerate missing identity and recording failure', async () => {
    const { recordOwnerMessage } = await import('../commands/send.ts');
    const { paths } = setup();
    const warnings: string[] = [];
    const warn = (line: string) => warnings.push(line);
    await recordOwnerMessage(paths, 'OWNER: hello', {}, warn);
    expect(ownerInbox(current(paths))).toEqual([]);
    const env = {
      FACTORY_AGENT_ROLE: 'lead',
      PASEO_AGENT_ID: 'b1b75648-9528-445d-b6e5-d61790acb7e6',
    };
    await recordOwnerMessage(paths, 'OWNER: ' + 'a'.repeat(600), env, warn);
    expect(ownerInbox(current(paths))[0]?.question).toHaveLength(500);
    await recordOwnerMessage(
      paths,
      'OWNER: test',
      { ...env, FACTORY_AGENT_ROLE: 'unknown!' },
      warn,
    );
    expect(warnings).toHaveLength(1);
  });
});

test('inbox command refuses operational requests and forwards choice details', async () => {
  const { default: inbox } = await import('../commands/inbox.ts');
  const { paths, task } = setup('lead');
  vi.stubEnv('FACTORY_HOME', paths.root);
  for (const name of [
    'PASEO_AGENT_ID',
    'CREWMILL_SESSION_ID',
    'FACTORY_AGENT_ROLE',
  ])
    vi.stubEnv(name, undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const missing = join(paths.root, 'missing');
    vi.stubEnv('FACTORY_HOME', missing);
    expect(await inbox.run(['invalid'])).toBe(2);
    expect(existsSync(missing)).toBe(false);
    vi.stubEnv('FACTORY_HOME', paths.root);
    for (const kind of ['setup', 'signin'] as const) {
      publishOwnerItem(paths, {
        kind,
        key: 'test',
        question: 'Proceed?',
        command: 'crewmill doctor',
        blocks: [],
        preview: [],
      });
    }
    record(paths, () => ({
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:71',
      state: 'open',
    }));
    record(paths, () => ({
      by: 'lead:12345678',
      op: 'set',
      subject: 'issue:71',
      fields: { handoff_for: 'owner', desk_handoff: 'waiting for owner' },
    }));
    const items = ownerInbox(current(paths));
    expect(items.map((item) => item.kind).sort()).toEqual([
      'hold',
      'setup',
      'signin',
    ]);
    for (const item of items)
      expect(await inbox.run(['answer', item.id, 'yes'])).toBe(2);
    expect(
      task(
        'decision',
        'pick',
        '--for',
        'owner',
        '--summary',
        'Choose one.',
        '--question',
        'Which?',
        '--option',
        'a: First',
        '--option',
        'b: Second',
      ),
      task.err.join(),
    ).toBe(0);
    expect(
      await inbox.run(['answer', 'pick', 'other', 'A third choice']),
      error.mock.calls.flat().join(),
    ).toBe(0);
    expect(current(paths).subjects['ask:pick']?.fields.answer_text).toBe(
      'A third choice',
    );
  } finally {
    error.mockRestore();
    vi.unstubAllEnvs();
  }
});
