import { describe, expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { collect } from '../collect.ts';
import {
  deskIssues,
  latestLeadHandoff,
  rememberLeadHandoff,
} from '../desk-issues.ts';
import { issueAnswerContext } from '../issue-decisions.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT, TASK_PROJECT } from '../project.ts';
import type { Runner } from '../runner.ts';
import { current, record } from '../state.ts';
import { statusLines } from '../status.ts';
import { slotIssues, slotPrompt } from '../task-runner.ts';
import { run as task } from '../task-main.ts';

const owner = 'lead:db9944b3';
const now = new Date('2026-12-11T12:47:04Z');

function setup(initialLabels: string[] = []) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('desk-issues-') });
  const labels = new Set(initialLabels);
  const posted: string[] = [];
  let failPost = false;
  let commentBody = '';
  let commentOwner = 'OWNER';
  let commentId = 21;
  const calls: string[][] = [];
  const runner: Runner = (command, args) => {
    calls.push([command, ...args]);
    const ok = (body: unknown) => ({
      code: 0,
      stdout: JSON.stringify(body),
      stderr: '',
    });
    const error = () => ({ code: 1, stdout: '', stderr: 'offline' });
    const path = args.find((arg) =>
      arg.startsWith(`repos/${PRODUCT.repo}/issues/`),
    );
    if (!path) return error();
    const number = Number(/\/issues\/(\d+)/.exec(path)?.[1]);
    if (args.includes('DELETE')) {
      labels.delete(PRODUCT.labels.blocked);
      return ok(null);
    }
    if (args.includes('POST') && path.endsWith('/labels')) {
      labels.add(PRODUCT.labels.blocked);
      return ok(null);
    }
    if (args.includes('POST') && path.endsWith('/comments')) {
      posted.push(args.at(-1)!.slice(5));
      return failPost ? error() : ok(null);
    }
    if (path.includes('/comments?since='))
      return ok(
        posted.map((body, i) => ({
          id: i + 1,
          body,
          author_association: 'OWNER',
        })),
      );
    if (path.includes('/comments?per_page=1'))
      return ok([
        {
          id: commentId,
          created_at: '2026-12-11T11:00:00Z',
          body: commentBody,
          author_association: commentOwner,
        },
      ]);
    return ok({
      number,
      state: 'open',
      title: 'Pending work',
      labels: [...labels].map((name) => ({ name })),
    });
  };
  const issue = (id: string) =>
    record(
      paths,
      () => ({
        by: 'collector:backlog',
        op: 'set',
        subject: `issue:${id}`,
        state: 'open',
        fields: {
          backlog: true,
          task_role: 'platform',
          ...(labels.has(PRODUCT.labels.blocked)
            ? { blocked_label: true }
            : {}),
        },
      }),
      { now: () => now },
    );
  const lead = (...args: string[]) =>
    task(args, {
      paths,
      runner,
      now: () => now,
      env: {
        FACTORY_AGENT_ROLE: 'lead',
        PASEO_AGENT_ID: owner.slice(5) + '-0000-4000-8000-000000000000',
      },
      out: () => {},
      err: () => {},
    });
  const decision = (id: string, slug: string) =>
    lead(
      'decision',
      slug,
      '--for',
      'owner',
      '--question',
      'Accept the evidence?',
      '--option',
      '1: Accept',
      '--option',
      '2: Keep waiting',
      '--link',
      `issue:${id}`,
    );
  const available = () =>
    slotIssues(current(paths), 'platform', now).map(({ id }) => id);
  const tick = () =>
    collect([deskIssues], { paths, run: runner, now: () => now });
  return {
    paths,
    labels,
    posted,
    calls,
    issue,
    lead,
    decision,
    available,
    tick,
    runner,
    losePostResponse: () => {
      failPost = true;
    },
    setComment: (body: string, association = 'OWNER', id = 21) => {
      commentBody = body;
      commentOwner = association;
      commentId = id;
    },
  };
}

describe('desk issue holds', () => {
  test.each(['factory', TASK_PROJECT.prefix])(
    'a %s-marker desk answer survives a lost response and reaches the next builder',
    (prefix) => {
      const t = setup();
      t.issue('2486');
      expect(t.available()).toEqual(['2486']);
      expect(t.decision('2486', '2486-third-host-closeout')).toBe(0);
      expect(t.available()).toEqual([]);
      t.tick();
      t.tick();
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(true);
      expect(
        t.lead(
          'resolve',
          '2486-third-host-closeout',
          '--answer',
          '1',
          '--note',
          'Record the timing miss',
        ),
      ).toBe(0);
      expect(t.available()).toEqual([]);
      t.losePostResponse();
      expect(t.tick()[0]?.ok).toBe(false);
      expect(t.posted[0]).toContain('<!-- factory-desk-answer:');
      if (prefix !== 'factory')
        t.posted[0] = t.posted[0]!.replace(
          'factory-desk-answer:',
          `${prefix}-desk-answer:`,
        );
      expect(t.available()).toEqual([]);
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(true);
      expect(t.tick()[0]?.ok).toBe(true);
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(false);
      expect(t.posted).toHaveLength(1);
      expect(t.posted[0]).toContain('"answer":"1","option":"Accept"');
      expect(t.posted[0]).not.toContain('Record the timing miss');
      expect(t.available()).toEqual(['2486']);
      const prompt = slotPrompt({
        slot: 'platform',
        program: '/example/program',
        issue: '2486',
        decisionContext: issueAnswerContext(current(t.paths), '2486'),
      });
      expect(prompt).toContain('"ask":"ask:2486-third-host-closeout"');
      expect(prompt).toContain(
        '"option":"Accept","note":"Record the timing miss","via":"desk"',
      );
      expect(issueAnswerContext(current(t.paths), '3625')).toBe('');
    },
  );

  test('separate open asks and lead handoffs keep an issue held', () => {
    const t = setup();
    t.issue('3625');
    expect(t.decision('3625', '3625-restrict-updates')).toBe(0);
    expect(t.decision('3625', '3625-review-evidence')).toBe(0);
    t.tick();
    t.tick();
    expect(t.lead('blocked', 'issue:3625', 'Lead applies the ruleset')).toBe(0);
    expect(t.lead('resolve', '3625-restrict-updates', '--answer', '1')).toBe(0);
    t.tick();
    expect(t.posted).toHaveLength(1);
    expect(t.labels.has(PRODUCT.labels.blocked)).toBe(true);
    expect(t.available()).toEqual([]);
    expect(t.lead('unblock', 'issue:3625')).toBe(0);
    t.tick();
    expect(t.available()).toEqual([]);
    expect(
      t.lead(
        'withdraw',
        '3625-review-evidence',
        '--reason',
        'Proof was superseded',
      ),
    ).toBe(0);
    t.tick();
    expect(t.available()).toEqual(['3625']);
  });

  test('an existing independent GitHub block is preserved', () => {
    const t = setup([PRODUCT.labels.blocked]);
    t.issue('3625');
    expect(t.decision('3625', '3625-restrict-updates')).toBe(0);
    t.tick();
    expect(t.lead('resolve', '3625-restrict-updates', '--answer', '1')).toBe(0);
    t.tick();
    expect(t.posted).toHaveLength(1);
    expect(t.labels.has(PRODUCT.labels.blocked)).toBe(true);
    expect(t.available()).toEqual([]);
    expect(t.calls.some((args) => args.includes('DELETE'))).toBe(false);
  });

  test('replays the December 11 owner and lead holds against the task runner', () => {
    const t = setup();
    for (const id of ['2486', '2758', '3625', '3643']) t.issue(id);
    expect(t.available()).toEqual(['2486', '2758', '3625', '3643']);
    expect(t.decision('2486', '2486-third-host-closeout')).toBe(0);
    expect(t.decision('3625', '3625-restrict-updates')).toBe(0);
    expect(
      t.lead(
        'blocked',
        'issue:2758',
        'Lead restores the fleet rollover after #3745',
      ),
    ).toBe(0);
    t.setComment(
      'Lead: accepted the run handoff from backend-a. The lead takes the staging lock.',
    );
    const handoff = latestLeadHandoff(t.runner, '3643', 3);
    expect(handoff).toMatchObject({ id: 21 });
    expect(
      rememberLeadHandoff({ paths: t.paths, now }, '3643', handoff!).written,
    ).toBe(true);
    expect(t.available()).toEqual([]);
    const status = statusLines({
      state: current(t.paths),
      now,
      watch: [],
      capacity: [],
      cost: null,
      costAt: null,
      factoryMerge: null,
    }).join('\n');
    expect(status).toContain(
      '#2486: waiting for owner on ask:2486-third-host-closeout',
    );
    expect(status).toContain(
      '#2758: Lead restores the fleet rollover after #3745',
    );
    expect(status).toContain('#3643: accepted the run handoff from backend-a.');
    expect(t.lead('unblock', 'issue:3643')).toBe(0);
    expect(
      rememberLeadHandoff({ paths: t.paths, now }, '3643', handoff!).written,
    ).toBe(false);
    expect(t.available()).toEqual(['3643']);

    expect(
      t.lead('blocked', 'issue:3643', 'Desk accepted the staging handoff'),
    ).toBe(0);
    expect(t.lead('unblock', 'issue:3643')).toBe(0);
    t.setComment('Lead: accepted the staging handoff.', 'OWNER', 22);
    const olderComment = latestLeadHandoff(t.runner, '3643', 4)!;
    expect(
      rememberLeadHandoff({ paths: t.paths, now }, '3643', olderComment)
        .written,
    ).toBe(false);
    expect(t.available()).toEqual(['3643']);
  });

  test('a contributor comment cannot set a lead hold', () => {
    const t = setup();
    t.setComment(
      '### Handoff to the release lead\n\nBlocked reason: rollout',
      'CONTRIBUTOR',
    );
    expect(latestLeadHandoff(t.runner, '3643', 3)).toBeNull();
    t.setComment('### Handoff to the release lead\n\nBlocked reason: rollout');
    expect(latestLeadHandoff(t.runner, '3643', 3)).toEqual({
      id: 21,
      at: '2026-12-11T11:00:00Z',
      reason: 'rollout',
    });
  });
});
