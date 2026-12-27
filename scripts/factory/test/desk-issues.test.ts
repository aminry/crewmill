import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { ASK_BODY_TTL_MS, MAX_ASK_BODY } from '../ask-bodies.ts';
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
  let beforeIssueRead: (() => void) | undefined;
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
    if (beforeIssueRead) {
      const hook = beforeIssueRead;
      beforeIssueRead = undefined;
      hook();
    }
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
      '--summary',
      'Decide whether the collected evidence satisfies the gate. Accepting clears the hold on this issue.',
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
    /** Runs once, just before the next issue read the pass makes. */
    duringPass: (hook: () => void) => {
      beforeIssueRead = hook;
    },
    setComment: (body: string, association = 'OWNER', id = 21) => {
      commentBody = body;
      commentOwner = association;
      commentId = id;
    },
  };
}

describe('desk issue holds', () => {
  test.each([true, false])(
    'a former project ask cannot hold the new issue or post a decision (resolved: %s)',
    (resolved) => {
      const t = setup();
      t.issue('123');
      const id = '123-change-limit';
      expect(t.decision('123', id)).toBe(0);
      if (resolved) {
        expect(t.lead('resolve', id, '--answer', '1')).toBe(0);
        t.tick();
        expect(t.posted).toHaveLength(1);
      }
      const prefix = readFileSync(t.paths.log, 'utf8');
      const list = {
        name: 'backlog',
        collect: () => ({
          items: [{ subject: 'issue:123', createdAt: '2027-02-14T12:30:00Z' }],
          observations: [
            {
              subject: 'issue:123',
              state: 'open',
              fields: { backlog: true, task_role: 'platform' },
            },
          ],
        }),
      };
      collect([list], {
        paths: t.paths,
        run: t.runner,
        now: () => new Date('2027-02-14T13:00:00Z'),
      });
      expect(issueAnswerContext(current(t.paths), '123')).toEqual(
        issueAnswerContext(current(t.paths), '127'),
      );
      expect(t.available()).toContain('123');
      t.posted.length = 0;
      t.tick();
      expect(t.posted).toEqual([]);
      expect(readFileSync(t.paths.log, 'utf8').startsWith(prefix)).toBe(true);
      expect(current(t.paths).subjects['ask:' + id].state).toBe(
        resolved ? 'resolved' : 'open',
      );
    },
  );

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

  describe('a lead handoff hold follows its blocked label', () => {
    const unlabel = (t: ReturnType<typeof setup>, id: string) => {
      // A person takes the label off; the backlog sees it gone on its tick.
      t.labels.delete(PRODUCT.labels.blocked);
      record(
        t.paths,
        () => ({
          by: 'collector:backlog',
          op: 'set',
          subject: `issue:${id}`,
          fields: { blocked_label: null },
        }),
        { now: () => now },
      );
    };
    const fields = (t: ReturnType<typeof setup>, id: string) =>
      current(t.paths).subjects[`issue:${id}`]!.fields;

    test('taking the label off releases the hold, and the issue is dispatched', () => {
      const t = setup();
      t.issue('9604');
      expect(t.lead('blocked', 'issue:9604', 'Lead applies the ruleset')).toBe(
        0,
      );
      t.tick();
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(true);
      expect(t.available()).toEqual([]);
      unlabel(t, '9604');
      t.tick();
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(false);
      expect(fields(t, '9604').desk_handoff).toBeUndefined();
      expect(fields(t, '9604').desk_label_owned).toBeUndefined();
      expect(fields(t, '9604').desk_handoff_cleared).toBeTruthy();
      expect(fields(t, '9604').desk_label_seen).toBeUndefined();
      expect(t.available()).toEqual(['9604']);
      // Released once: the next pass neither re-adds the label nor writes.
      const before = t.calls.length;
      t.tick();
      expect(t.calls.slice(before).some((c) => c.includes('POST'))).toBe(false);
      expect(t.available()).toEqual(['9604']);
    });

    test('a hold whose label this pass never saw is not released by a read without it', () => {
      // A person's label was there when the lead held the issue; it is taken
      // off before the desk pass first reads the issue.
      const t = setup([PRODUCT.labels.blocked]);
      t.issue('9611');
      expect(t.lead('blocked', 'issue:9611', 'Lead applies the ruleset')).toBe(
        0,
      );
      unlabel(t, '9611');
      t.tick();
      expect(fields(t, '9611').desk_handoff).toBe('Lead applies the ruleset');
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(true);
      expect(t.available()).toEqual([]);
    });

    test('a label seen under an earlier hold does not release a new one', () => {
      const t = setup([PRODUCT.labels.blocked]);
      t.issue('9611');
      expect(t.lead('blocked', 'issue:9611', 'First hold')).toBe(0);
      t.tick();
      expect(fields(t, '9611').desk_label_seen).toBe(true);
      expect(t.lead('unblock', 'issue:9611')).toBe(0);
      unlabel(t, '9611');
      expect(t.lead('blocked', 'issue:9611', 'Second hold')).toBe(0);
      t.tick();
      expect(fields(t, '9611').desk_handoff).toBe('Second hold');
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(true);
      expect(t.available()).toEqual([]);
    });

    test('a hold the lead changes while the pass runs is not released by its earlier read', () => {
      const t = setup();
      t.issue('9604');
      expect(t.lead('blocked', 'issue:9604', 'First hold')).toBe(0);
      t.tick();
      unlabel(t, '9604');
      // The lead holds the issue again after the pass read the state.
      t.duringPass(() => {
        expect(t.lead('unblock', 'issue:9604')).toBe(0);
        expect(t.lead('blocked', 'issue:9604', 'Second hold')).toBe(0);
      });
      t.tick();
      expect(fields(t, '9604').desk_handoff).toBe('Second hold');
      expect(t.available()).toEqual([]);
    });

    test('an answer posted in the same pass as the removal does not put the label back', () => {
      const t = setup();
      t.issue('3625');
      expect(t.lead('blocked', 'issue:3625', 'Lead applies the ruleset')).toBe(
        0,
      );
      expect(t.decision('3625', '3625-restrict-updates')).toBe(0);
      t.tick();
      expect(t.lead('resolve', '3625-restrict-updates', '--answer', '1')).toBe(
        0,
      );
      unlabel(t, '3625');
      t.tick();
      expect(t.posted).toHaveLength(1);
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(false);
      expect(fields(t, '3625').desk_handoff).toBeUndefined();
      expect(fields(t, '3625').desk_answers).toHaveLength(1);
      expect(t.available()).toEqual(['3625']);
    });

    test('an open owner ask still holds the issue when the label is taken off', () => {
      const t = setup();
      t.issue('3625');
      expect(t.lead('blocked', 'issue:3625', 'Lead applies the ruleset')).toBe(
        0,
      );
      expect(t.decision('3625', '3625-restrict-updates')).toBe(0);
      t.tick();
      unlabel(t, '3625');
      t.tick();
      expect(fields(t, '3625').desk_handoff).toBe('Lead applies the ruleset');
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(true);
      expect(t.available()).toEqual([]);
    });

    test('the seat hand-off releasing a handoff also takes the desk label off', () => {
      // seat-handoff.ts releases a lead handoff for an approved pull request
      // that only needs the base merged (issue 505); the desk then removes the
      // label it added, so the issue is not left held.
      const t = setup();
      t.issue('9696');
      expect(t.lead('blocked', 'issue:9696', 'Handed to the lead')).toBe(0);
      t.tick();
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(true);
      expect(
        record(
          t.paths,
          () => ({
            by: 'collector:recycle',
            op: 'set',
            subject: 'issue:9696',
            fields: { desk_handoff: null },
          }),
          { now: () => now },
        ).written,
      ).toBe(true);
      t.tick();
      expect(t.labels.has(PRODUCT.labels.blocked)).toBe(false);
      expect(fields(t, '9696').desk_label_owned).toBeUndefined();
      expect(fields(t, '9696').desk_label_seen).toBeUndefined();
      expect(t.available()).toEqual(['9696']);
    });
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

  test('collector fetches linked issue comment body into ask-bodies and snapshot, and prunes on resolve', () => {
    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('desk-ask-bodies-'),
    });
    const fetched: string[] = [];
    const commentId = 7869187002;
    const commentMarkdown =
      '## Background\n\nCut the shared packages before release.\n\n- Option 1: split now\n- Option 2: wait';
    const runner: Runner = (_command, args) => {
      const apiPath = args.find((arg) => arg.startsWith('repos/')) ?? '';
      fetched.push(apiPath);
      if (apiPath === `repos/${PRODUCT.repo}/issues/comments/${commentId}`)
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            id: commentId,
            author_association: 'OWNER',
            body: commentMarkdown,
            html_url: `https://github.com/${PRODUCT.repo}/issues/3621#issuecomment-${commentId}`,
            issue_url: `https://api.github.com/repos/${PRODUCT.repo}/issues/3621`,
            updated_at: '2026-12-11T12:45:00Z',
          }),
        };
      if (apiPath === `repos/${PRODUCT.repo}/issues/3621`)
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            number: 3621,
            state: 'open',
            title: 'Packages cut',
            labels: [{ name: PRODUCT.labels.blocked }],
          }),
        };
      if (apiPath.includes('/comments?since='))
        return { code: 0, stderr: '', stdout: '[]' };
      if (args.includes('POST') && apiPath.endsWith('/comments'))
        return { code: 0, stderr: '', stdout: '{}' };
      return { code: 1, stderr: 'unexpected', stdout: '' };
    };
    let clock = now;
    const lead = (...args: string[]) =>
      task(args, {
        paths,
        runner,
        now: () => clock,
        env: {
          FACTORY_AGENT_ROLE: 'lead',
          PASEO_AGENT_ID: owner.slice(5) + '-0000-4000-8000-000000000000',
        },
        out: () => {},
        err: () => {},
      });
    expect(
      lead(
        'decision',
        'packages-cut-3621',
        '--for',
        'owner',
        '--question',
        'Cut shared packages now?',
        '--summary',
        'Decide whether to split the shared packages before the release cut. Waiting delays two follow-up PRs.',
        '--option',
        '1: Split now',
        '--option',
        '2: Wait',
        '--recommend',
        '1',
        '--why',
        'Unblocks both follow-up PRs cleanly.',
        '--context',
        `url:https://github.com/${PRODUCT.repo}/issues/3621#issuecomment-${commentId}`,
        '--link',
        'issue:3621',
      ),
    ).toBe(0);
    // Cross-repo comment link must never be fetched with this project's credentials.
    expect(
      lead(
        'decision',
        'other-repo-ask',
        '--for',
        'owner',
        '--question',
        'Foreign comment?',
        '--summary',
        'Checks that comments from other repositories are never fetched by this collector.',
        '--context',
        'url:https://github.com/other-org/other-repo/issues/9#issuecomment-999',
      ),
    ).toBe(0);

    const reports = collect([deskIssues], {
      paths,
      run: runner,
      now: () => clock,
    });
    expect(reports[0]?.ok).toBe(true);
    expect(
      fetched.filter((p) => p.includes(`/comments/${commentId}`)),
    ).toHaveLength(1);
    expect(fetched.some((p) => p.includes('other-org/other-repo'))).toBe(false);

    const snap = current(paths);
    expect(snap.repository).toBe(PRODUCT.repo);
    expect(snap.ask_bodies?.['ask:packages-cut-3621']).toMatchObject({
      comment_id: String(commentId),
      body: commentMarkdown,
      issue: '3621',
      repo: PRODUCT.repo,
      url: `https://github.com/${PRODUCT.repo}/issues/3621#issuecomment-${commentId}`,
    });
    expect(snap.ask_bodies?.['ask:other-repo-ask']).toBeUndefined();

    // Cached within TTL: a second pass 1 minute later makes no extra comment fetch.
    clock = new Date(now.getTime() + 60_000);
    collect([deskIssues], { paths, run: runner, now: () => clock });
    expect(
      fetched.filter((p) => p.includes(`/comments/${commentId}`)),
    ).toHaveLength(1);

    // Resolving the ask prunes its body from the snapshot on the next collect.
    expect(lead('resolve', 'packages-cut-3621', '--answer', '1')).toBe(0);
    clock = new Date(now.getTime() + 120_000);
    collect([deskIssues], { paths, run: runner, now: () => clock });
    expect(current(paths).ask_bodies).toBeUndefined();
  });

  test('refuses non-OWNER, mismatched id, missing or mismatched issue_url; retains cache on transient failure and truncates oversized bodies', () => {
    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('desk-ask-bodies-guards-'),
    });
    let responseBody: Record<string, unknown> | null = null;
    const commentId = 7869187099;
    const runner: Runner = (_command, args) => {
      const apiPath = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (apiPath === `repos/${PRODUCT.repo}/issues/comments/${commentId}`) {
        if (!responseBody)
          return { code: 1, stderr: 'network timeout', stdout: '' };
        return { code: 0, stderr: '', stdout: JSON.stringify(responseBody) };
      }
      return { code: 1, stderr: 'unexpected', stdout: '' };
    };
    let clock = now;
    const lead = (...args: string[]) =>
      task(args, {
        paths,
        runner,
        now: () => clock,
        env: {
          FACTORY_AGENT_ROLE: 'lead',
          PASEO_AGENT_ID: owner.slice(5) + '-0000-4000-8000-000000000000',
        },
        out: () => {},
        err: () => {},
      });
    expect(
      lead(
        'decision',
        'guarded-comment',
        '--for',
        'owner',
        '--question',
        'Check comment guards?',
        '--summary',
        'Verifies that only valid owner comments from the linked issue are accepted into the dashboard.',
        '--context',
        `url:https://github.com/${PRODUCT.repo}/issues/3621#issuecomment-${commentId}`,
      ),
    ).toBe(0);

    const invalidResponses: Record<string, unknown>[] = [
      // Non-OWNER author association
      {
        id: commentId,
        author_association: 'CONTRIBUTOR',
        body: 'untrusted external edit',
        html_url: `https://github.com/${PRODUCT.repo}/issues/3621#issuecomment-${commentId}`,
        issue_url: `https://api.github.com/repos/${PRODUCT.repo}/issues/3621`,
      },
      // Mismatched comment id
      {
        id: commentId + 1,
        author_association: 'OWNER',
        body: 'wrong id',
        html_url: `https://github.com/${PRODUCT.repo}/issues/3621#issuecomment-${commentId}`,
        issue_url: `https://api.github.com/repos/${PRODUCT.repo}/issues/3621`,
      },
      // Missing issue_url
      {
        id: commentId,
        author_association: 'OWNER',
        body: 'missing issue url',
        html_url: `https://github.com/${PRODUCT.repo}/issues/3621#issuecomment-${commentId}`,
      },
      // Mismatched issue number in issue_url
      {
        id: commentId,
        author_association: 'OWNER',
        body: 'wrong issue',
        html_url: `https://github.com/${PRODUCT.repo}/issues/9999#issuecomment-${commentId}`,
        issue_url: `https://api.github.com/repos/${PRODUCT.repo}/issues/9999`,
      },
      // Mismatched repo in issue_url
      {
        id: commentId,
        author_association: 'OWNER',
        body: 'wrong repo',
        html_url: `https://github.com/other/repo/issues/3621#issuecomment-${commentId}`,
        issue_url: 'https://api.github.com/repos/other/repo/issues/3621',
      },
    ];
    for (const bad of invalidResponses) {
      responseBody = bad;
      const reports = collect([deskIssues], {
        paths,
        run: runner,
        now: () => clock,
      });
      expect(reports[0]?.ok).toBe(false);
      expect(current(paths).ask_bodies).toBeUndefined();
    }

    // Valid oversized OWNER comment is accepted and truncated at MAX_ASK_BODY.
    responseBody = {
      id: commentId,
      author_association: 'OWNER',
      body: 'a'.repeat(MAX_ASK_BODY + 500),
      html_url: `https://github.com/${PRODUCT.repo}/issues/3621#issuecomment-${commentId}`,
      issue_url: `https://api.github.com/repos/${PRODUCT.repo}/issues/3621`,
    };
    const okReport = collect([deskIssues], {
      paths,
      run: runner,
      now: () => clock,
    });
    expect(okReport[0]?.ok).toBe(true);
    const stored = current(paths).ask_bodies?.['ask:guarded-comment'];
    expect(stored?.body).toBe('a'.repeat(MAX_ASK_BODY) + '\n\n...(truncated)');

    // Transient fetch failure after TTL preserves the cached body while reporting an error.
    responseBody = null;
    clock = new Date(now.getTime() + ASK_BODY_TTL_MS + 1_000);
    const failedRefresh = collect([deskIssues], {
      paths,
      run: runner,
      now: () => clock,
    });
    expect(failedRefresh[0]?.ok).toBe(false);
    expect(failedRefresh[0]?.error).toContain('ask:guarded-comment');
    expect(current(paths).ask_bodies?.['ask:guarded-comment']?.body).toBe(
      'a'.repeat(MAX_ASK_BODY) + '\n\n...(truncated)',
    );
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

  test('choice ask resolved with answer "other" posts free-text answer on the linked issue and includes it in builder context', () => {
    const t = setup();
    t.issue('3643');
    expect(
      t.lead(
        'decision',
        'other-issue-answer',
        '--for',
        'owner',
        '--link',
        'issue:3643',
        '--question',
        'Keep or merge packages?',
        '--summary',
        'Decide whether to keep separate packages or merge them.',
        '--option',
        '1: Keep separate',
        '--option',
        '2: Merge',
      ),
    ).toBe(0);
    expect(
      t.lead(
        'resolve',
        'other-issue-answer',
        '--answer',
        'other',
        '--text',
        'Keep separate until Wave 3',
        '--note',
        'Private builder note',
      ),
    ).toBe(0);

    const reports = collect([deskIssues], {
      paths: t.paths,
      run: t.runner,
      now: () => new Date('2026-12-11T11:10:00Z'),
    });
    expect(reports[0]?.ok).toBe(true);
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toContain(
      JSON.stringify({ answer: 'other', text: 'Keep separate until Wave 3' }),
    );
    // Private note stays off the GitHub issue comment, but reaches the next builder context.
    expect(t.posted[0]).not.toContain('Private builder note');
    const context = issueAnswerContext(current(t.paths), '3643');
    expect(context).toContain('"answer":"other"');
    expect(context).toContain('"text":"Keep separate until Wave 3"');
    expect(context).toContain('"note":"Private builder note"');
  });
});
