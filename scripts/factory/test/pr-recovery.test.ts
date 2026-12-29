import { describe, expect, test, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LockBusyError } from '../lock.ts';
import { appendLines, factoryPaths } from '../log.ts';
import { OPS_HOOKS, PRODUCT, PROJECT } from '../project.ts';
import {
  forgetRecovery,
  recoverObservedPulls,
  recoverPull,
  recoveryStartable,
} from '../pr-recovery.ts';
import { current, record } from '../state.ts';
import * as stateModule from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { Runner } from '../runner.ts';
import { mergifyLeft } from '../mergify-left.ts';
import type { IssueComment } from '../mergify-landed.ts';
import {
  pullRecovery,
  readRecovery,
  recoveryMessage,
  type PullRecovery,
  type RecoveryNotice,
} from '../pr-recovery-state.ts';

const NOW = '2026-12-20T05:44:38Z';
const HEAD = 'a'.repeat(40);
const OWNER = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
const OTHER = '4c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
const PR = 4010;
const ISSUE = 4100;
const CLAIM = `backend-a:${OWNER.slice(0, 8)}`;
const DRAFT = 4011;

function setup(
  options: {
    issue?: 'open' | 'closed' | 'none';
    ownerStatus?: string;
    claim?: string;
    liveOther?: boolean;
    testedHead?: string;
    reviveOnRecheck?: boolean;
    comments?: IssueComment[];
    ownerRole?: string;
    branch?: string;
    noClaim?: boolean;
  } = {},
) {
  const ownerRole = options.ownerRole ?? 'backend-a';
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('pr-recovery-') });
  const issue = options.issue ?? 'open';
  const branch =
    options.branch ??
    (issue === 'none' ? 'backend-a/no-issue' : `backend-a/issue-${ISSUE}-work`);
  const body = [
    `<!-- factory-owner: ${OWNER} -->`,
    `<!-- factory-owner-role: ${ownerRole} -->`,
    `<!-- factory-owner-project: ${PROJECT.team} -->`,
    ...(issue === 'none' ? [] : [`Refs: issue ${ISSUE}`]),
  ].join('\n');
  const pull = {
    number: PR,
    state: 'open',
    body,
    head: { sha: HEAD, ref: branch, repo: { full_name: PRODUCT.repo } },
    base: { ref: PRODUCT.base },
    labels: [{ name: 'dequeued' }],
  };
  const event = (subject: string, by: string, rest: object) =>
    JSON.stringify({ v: 1, ts: NOW, op: 'set', subject, by, ...rest });
  appendLines(paths, [
    event(`pr:${PR}`, 'collector:github', {
      ts: '2026-12-20T04:50:00Z',
      state: 'draft',
      sha: HEAD,
      fields: { labels: [] },
    }),
    event(`pr:${PR}`, 'collector:github', {
      ts: '2026-12-20T05:10:00Z',
      fields: { labels: ['queued'] },
    }),
    event(`pr:${PR}`, 'collector:github', {
      state: 'draft',
      sha: HEAD,
      fields: {
        refs: issue === 'none' ? [] : [`issue:${ISSUE}`],
        branch,
        owner: OWNER,
        owner_role: ownerRole,
        labels: ['dequeued'],
      },
    }),
    ...(issue === 'none'
      ? []
      : [
          event(`issue:${ISSUE}`, 'collector:backlog', {
            state: issue,
            fields: { task_role: 'backend' },
          }),
          ...(options.noClaim
            ? []
            : [
                event(`issue:${ISSUE}`, options.claim ?? CLAIM, {
                  fields: {
                    claimed_by: options.claim ?? CLAIM,
                    claimed_at: NOW,
                    claim_until: '2026-12-20T09:44:38Z',
                  },
                }),
              ]),
        ]),
  ]);
  const sessions = [
    ...(options.ownerStatus
      ? [
          {
            id: OWNER,
            status: options.ownerStatus,
            labels: { role: ownerRole, team: PROJECT.team },
          },
        ]
      : []),
    ...(options.liveOther
      ? [
          {
            id: OTHER,
            status: 'running',
            labels: { role: 'backend-b', team: PROJECT.team },
          },
        ]
      : []),
  ];
  const lead: string[] = [];
  const sent: string[] = [];
  let listings = 0;
  const calls: {
    command: string;
    args: string[];
    locked: boolean;
    timeoutMs?: number;
  }[] = [];
  const run: Runner = (command, args, runOptions) => {
    calls.push({
      command,
      args,
      locked: existsSync(paths.lock),
      timeoutMs: runOptions?.timeoutMs,
    });
    const answer = (value: unknown) => ({
      code: 0,
      stdout: JSON.stringify(value),
      stderr: '',
    });
    if (command === 'paseo' && args[0] === 'ls') {
      listings++;
      return answer(
        sessions.map((one) =>
          options.reviveOnRecheck && listings > 1 && one.id === OWNER
            ? { ...one, status: 'running' }
            : one,
        ),
      );
    }
    const endpoint = args.at(-1);
    if (command === 'gh' && args[0] === 'api') {
      if (args[1] === 'rate_limit')
        return answer({
          resources: { core: { limit: 5000, remaining: 4000 } },
        });
      if (endpoint === `repos/${PRODUCT.repo}/pulls/${PR}`) return answer(pull);
      if (endpoint === `repos/${PRODUCT.repo}/issues/${ISSUE}`)
        return answer({
          number: ISSUE,
          state: issue,
          labels: [{ name: 'role:backend' }],
          title: 'Task',
        });
      if (endpoint === `repos/${PRODUCT.repo}/pulls/${DRAFT}`)
        return answer({
          number: DRAFT,
          state: 'closed',
          title: `merge queue: checking #${PR} on ${PRODUCT.base}`,
          user: { login: PRODUCT.mergeQueue.bot },
          head: {
            sha: 'b'.repeat(40),
            ref: `${PRODUCT.mergeQueue.branchPrefix}draft`,
          },
          base: { ref: PRODUCT.base },
        });
      if (
        endpoint === `repos/${PRODUCT.repo}/pulls/${DRAFT}/commits?per_page=100`
      )
        return answer([[{ sha: options.testedHead ?? HEAD, parents: [] }]]);
      if (args.some((arg) => arg.includes(`issues/${PR}/comments`))) {
        const dequeue = {
          author: PRODUCT.mergeQueue.bot,
          at: '2026-12-20T05:43:00Z',
          body:
            '<!---\nDO NOT EDIT\n-*- Mergify Payload -*-\n' +
            JSON.stringify({
              state: 'dequeued',
              queued_at: '2026-12-20T05:00:00Z',
              left_at: '2026-12-20T05:43:00Z',
              dequeue_reason: {
                code: 'CONFLICT_WITH_BASE_BRANCH',
                label: 'conflict',
              },
            }) +
            '\n-->',
        };
        return {
          code: 0,
          stderr: '',
          stdout: [dequeue, ...(options.comments ?? [])]
            .map((comment) => JSON.stringify(comment))
            .join('\n'),
        };
      }
    }
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  };
  const recover = recoverPull(
    paths,
    run,
    () => new Date(NOW),
    (message) => {
      lead.push(message);
      return true;
    },
  );
  const notice = (
    notice: RecoveryNotice,
    handoff?: true,
    takeover?: { owner: string },
  ) =>
    recover({
      repo: PRODUCT.repo,
      number: PR,
      head: pull.head.sha,
      notice,
      ...(handoff ? { handoff } : {}),
      ...(takeover ? { takeover } : {}),
    });
  const dequeue = () =>
    mergifyLeft({
      paths,
      run,
      now: new Date(NOW),
      write: true,
      pulls: [
        { number: PR, head: HEAD, labels: ['dequeued'], owners: ['backend-a'] },
      ],
      notify: (_role, message) => {
        sent.push(message);
        return true;
      },
      recover,
    });
  return {
    paths,
    run,
    lead,
    sent,
    notice,
    dequeue,
    sessions,
    pull,
    calls,
    recover,
  };
}

describe('actionable notices for an ownerless pull request', () => {
  test.each(['closed', 'stopped'])(
    'a dequeue records the notice and releases the exact %s owner claim',
    (ownerStatus) => {
      const t = setup({ ownerStatus });
      expect(t.dequeue().failed).toBe(false);
      const state = current(t.paths);
      const issue = state.subjects[`issue:${ISSUE}`]!;
      expect(issue.fields.claimed_by).toBeUndefined();
      expect(issue.fields.pr_recovery).toMatchObject({
        head: HEAD,
        owner: OWNER,
        number: PR,
        notice: { kind: 'dequeue', code: 'CONFLICT_WITH_BASE_BRANCH' },
      });
      expect(t.sent).toEqual([]);
      expect(t.lead).toEqual([]);
    },
  );

  test('an owner that is live retains the existing notice and claim', () => {
    const t = setup({ ownerStatus: 'idle' });
    expect(t.dequeue().failed).toBe(false);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain('CONFLICT_WITH_BASE_BRANCH');
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
    expect(
      current(t.paths).subjects[`pr:${PR}`]!.fields.pr_recovery,
    ).toBeUndefined();
    expect(t.lead).toEqual([]);
  });

  test.each([
    [
      'current trusted requeue',
      PRODUCT.owner,
      HEAD,
      '2026-12-20T05:44:00Z',
      true,
    ],
    ['untrusted marker', 'someone-else', HEAD, '2026-12-20T05:44:00Z', false],
    [
      'another head',
      PRODUCT.owner,
      'b'.repeat(40),
      '2026-12-20T05:44:00Z',
      false,
    ],
    ['an earlier entry', PRODUCT.owner, HEAD, '2026-12-20T04:55:00Z', false],
  ] as const)(
    'dequeue recovery respects the stacked requeue receipt only for the current trusted entry (%s)',
    (_name, author, head, at, suppressed) => {
      const t = setup({
        ownerStatus: 'closed',
        comments: [
          {
            author,
            at,
            body: `<!-- factory-area-requeue #${DRAFT} -->\n<!-- factory-area-requeue-head ${head} -->`,
          },
        ],
      });
      expect(t.notice({ kind: 'dequeue' })).toBe(suppressed ? null : true);
      const issue = current(t.paths).subjects[`issue:${ISSUE}`]!;
      expect(issue.fields.claimed_by).toBe(suppressed ? CLAIM : undefined);
      expect(Boolean(issue.fields.pr_recovery)).toBe(!suppressed);
    },
  );

  test.each([
    ['dequeue', HEAD, '2026-12-20T05:00:00Z', true],
    ['queue', HEAD, '2026-12-20T05:00:00Z', true],
    ['confirmed', HEAD, '2026-12-20T05:00:00Z', true],
    ['warned', HEAD, '2026-12-20T05:00:00Z', false],
    ['dequeue', 'b'.repeat(40), '2026-12-20T05:00:00Z', false],
    ['dequeue', HEAD, '2026-12-20T04:00:00Z', false],
  ] as const)(
    'held recovery %s on %s at %s scopes the release of a closed owner claim',
    (phase, head, queuedAt, blocked) => {
      const t = setup({ ownerStatus: 'closed' });
      writeFileSync(
        join(t.paths.root, 'queue-requeue.json'),
        JSON.stringify({
          requeued: {
            [`${PR}:${head}`]: {
              draft: DRAFT,
              runId: 99,
              at: Date.parse('2026-12-20T05:42:00Z'),
              posted: false,
              held: { phase, queuedAt },
            },
          },
        }),
      );
      expect(t.notice({ kind: 'dequeue' })).toBe(blocked ? null : true);
      const issue = current(t.paths).subjects[`issue:${ISSUE}`]!;
      expect(issue.fields.claimed_by).toBe(blocked ? CLAIM : undefined);
      expect(Boolean(issue.fields.pr_recovery)).toBe(!blocked);
    },
  );

  test('a pending new queue command on the dequeued head preserves the claim', () => {
    const t = setup({ ownerStatus: 'closed' });
    writeFileSync(
      join(t.paths.root, 'queue-commands.json'),
      JSON.stringify([
        {
          number: PR,
          id: 1234,
          head: HEAD,
          at: Date.parse('2026-12-20T05:44:00Z'),
          command: 'requeue',
        },
      ]),
    );
    expect(t.notice({ kind: 'dequeue' })).toBeNull();
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    ).toBeUndefined();
  });

  test('an older queue command cannot suppress recovery of the later dequeue', () => {
    const t = setup({ ownerStatus: 'closed' });
    writeFileSync(
      join(t.paths.root, 'queue-commands.json'),
      JSON.stringify([
        {
          number: PR,
          id: 1234,
          head: HEAD,
          at: Date.parse('2026-12-20T04:55:00Z'),
          command: 'queue',
        },
      ]),
    );
    expect(t.notice({ kind: 'dequeue' })).toBe(true);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by,
    ).toBeUndefined();
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    ).toMatchObject({ head: HEAD });
  });

  test('an unreadable queue command receipt preserves the claim and retries', () => {
    const t = setup({ ownerStatus: 'closed' });
    const file = join(t.paths.root, 'queue-commands.json');
    writeFileSync(file, '{damaged');
    expect(t.notice({ kind: 'dequeue' })).toBe(false);
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    ).toBeUndefined();
    expect(t.lead).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('{damaged');
  });

  test('a closed owner that becomes live during recovery keeps its claim', () => {
    const t = setup({ ownerStatus: 'closed', reviveOnRecheck: true });
    expect(t.notice({ kind: 'dequeue' })).toBe(false);
    const state = current(t.paths);
    expect(state.subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(CLAIM);
    expect(state.subjects[`pr:${PR}`]!.fields.pr_recovery).toBeUndefined();
  });

  test('a held or foreign pull request keeps its claim', () => {
    const t = setup();
    t.pull.labels.push({ name: 'hold' });
    expect(t.notice({ kind: 'dequeue' })).toBeNull();
    t.pull.labels = [{ name: 'dequeued' }];
    t.pull.body = t.pull.body.replace(
      `factory-owner-project: ${PROJECT.team}`,
      'factory-owner-project: elsewhere',
    );
    expect(t.notice({ kind: 'dequeue' })).toBeNull();
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
  });

  test('a gone owner keeps the claim until the queue releases the PR', () => {
    const t = setup();
    t.pull.labels = [{ name: 'queued' }];
    expect(t.notice({ kind: 'dequeue' })).toBe(false);
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
    t.pull.labels = [{ name: 'dequeued' }];
    expect(t.notice({ kind: 'dequeue' })).toBe(true);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by,
    ).toBeUndefined();
  });

  test.each(['none', 'closed'] as const)(
    'a pull request with %s linked issue alerts the lead once per head',
    (issue) => {
      const t = setup({ issue });
      expect(t.dequeue().failed).toBe(false);
      expect(t.notice({ kind: 'changes', reviewer: 'G6', comment: 1234 })).toBe(
        true,
      );
      expect(t.lead).toHaveLength(1);
      expect(t.lead[0]).toContain(
        `ACTION unowned-pr ${PRODUCT.repo}#${PR} at ${HEAD}`,
      );
      expect(t.sent).toEqual([]);
      t.pull.head.sha = 'b'.repeat(40);
      expect(t.notice({ kind: 'changes', reviewer: 'G6', comment: 1235 })).toBe(
        true,
      );
      t.pull.head.sha = HEAD;
      expect(t.notice({ kind: 'changes', reviewer: 'G6', comment: 1234 })).toBe(
        true,
      );
      expect(t.lead).toHaveLength(2);
    },
  );

  test('a red queue draft in a project without stacked requeue must contain the present member head', () => {
    const hook = OPS_HOOKS.testAreas;
    delete OPS_HOOKS.testAreas;
    try {
      const t = setup();
      expect(t.notice({ kind: 'red', draft: DRAFT, run: 1234 })).toBe(true);
      expect(
        current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
      ).toMatchObject({
        notice: { kind: 'red', draft: DRAFT, run: 1234 },
      });
      const stale = setup({ testedHead: 'b'.repeat(40) });
      expect(stale.notice({ kind: 'red', draft: DRAFT, run: 1234 })).toBeNull();
      expect(
        current(stale.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by,
      ).toBe(CLAIM);
      expect(
        t.calls
          .filter(({ locked }) => locked)
          .map(({ command, timeoutMs }) => [command, timeoutMs! <= 3_000]),
      ).toEqual([
        ['gh', true],
        // The plain session listing and the global one beside it
        // (session-listing.ts), each bounded.
        ['paseo', true],
        ['paseo', true],
      ]);
    } finally {
      OPS_HOOKS.testAreas = hook;
    }
  });

  test('a project with stacked requeue keeps ordinary red delivery and verified dequeue recovery', () => {
    expect(OPS_HOOKS.testAreas).toBeDefined();
    const t = setup({ ownerStatus: 'closed' });
    expect(t.notice({ kind: 'red', draft: DRAFT, run: 1234 })).toBeNull();
    expect(t.calls).toEqual([]);
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    ).toBeUndefined();
    expect(t.notice({ kind: 'dequeue' })).toBe(true);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by,
    ).toBeUndefined();
  });

  test('the posted draft keeps its claim on a red retry even without an areas hook', () => {
    const hook = OPS_HOOKS.testAreas;
    delete OPS_HOOKS.testAreas;
    try {
      const t = setup({ ownerStatus: 'closed' });
      writeFileSync(
        join(t.paths.root, 'queue-requeue.json'),
        JSON.stringify({
          done: [DRAFT],
          requeued: {
            [`${PR}:${HEAD}`]: {
              draft: DRAFT,
              runId: 1234,
              posted: true,
              at: Date.parse('2026-12-20T05:44:00Z'),
            },
          },
          watermark: Date.parse('2026-12-20T05:44:00Z'),
        }),
      );
      expect(t.notice({ kind: 'red', draft: DRAFT, run: 1234 })).toBeNull();
      expect(
        current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by,
      ).toBe(CLAIM);
      expect(t.calls).toEqual([]);
    } finally {
      OPS_HOOKS.testAreas = hook;
    }
  });

  test('a red report retried after a stacked requeue retains the predecessor claim before and after queue acknowledgement', () => {
    expect(OPS_HOOKS.testAreas).toBeDefined();
    const t = setup({
      ownerStatus: 'closed',
      comments: [
        {
          author: PRODUCT.owner,
          at: '2026-12-20T05:44:00Z',
          body: `<!-- factory-area-requeue #${DRAFT} -->\n<!-- factory-area-requeue-head ${HEAD} -->`,
        },
      ],
    });
    writeFileSync(
      join(t.paths.root, 'queue-requeue.json'),
      JSON.stringify({
        done: [DRAFT],
        requeued: {
          [`${PR}:${HEAD}`]: {
            draft: DRAFT,
            runId: 1234,
            posted: true,
            at: Date.parse('2026-12-20T05:44:00Z'),
          },
        },
        watermark: Date.parse('2026-12-20T05:44:00Z'),
      }),
    );
    expect(t.notice({ kind: 'red', draft: DRAFT, run: 1234 })).toBeNull();
    expect(t.notice({ kind: 'dequeue' })).toBeNull();
    t.pull.labels = [{ name: 'queued' }];
    expect(t.notice({ kind: 'red', draft: DRAFT, run: 1234 })).toBeNull();
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    ).toBeUndefined();
  });

  test('a desk decision blocks recovery and a later adoption start', () => {
    const hold = (t: ReturnType<typeof setup>) =>
      expect(
        record(t.paths, () => ({
          by: 'collector:desk-issues',
          op: 'set',
          subject: `issue:${ISSUE}`,
          fields: { desk_handoff: 'Waiting on the desk' },
        })).written,
      ).toBe(true);
    const held = setup();
    hold(held);
    expect(held.notice({ kind: 'dequeue' })).toBeNull();
    expect(
      current(held.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by,
    ).toBe(CLAIM);
    const t = setup();
    expect(t.notice({ kind: 'dequeue' })).toBe(true);
    hold(t);
    const state = current(t.paths);
    const recovery = state.subjects[`issue:${ISSUE}`]!.fields
      .pr_recovery as Parameters<typeof recoveryStartable>[2];
    expect(
      recoveryStartable(state, String(ISSUE), recovery, t.run, new Date(NOW)),
    ).toBe('wait');
  });

  test('recent decision-held PRs do not exhaust the missed-notice repair allowance', () => {
    const t = setup();
    for (let i = 1; i <= 5; i++) {
      const issue = ISSUE + i;
      record(
        t.paths,
        () => ({
          by: 'collector:backlog',
          op: 'set',
          subject: `issue:${issue}`,
          state: 'open',
        }),
        { now: () => new Date(NOW) },
      );
      record(
        t.paths,
        () => ({
          by: 'collector:desk-issues',
          op: 'set',
          subject: `issue:${issue}`,
          fields: { desk_handoff: 'Waiting on lead review' },
        }),
        { now: () => new Date(NOW) },
      );
      record(
        t.paths,
        () => ({
          by: 'collector:github',
          op: 'set',
          subject: `pr:${PR + i}`,
          state: 'draft',
          sha: HEAD,
          fields: {
            branch: `backend-a/issue-${issue}-work`,
            owner: OWNER,
            owner_role: 'backend-a',
            refs: [`issue:${issue}`],
            labels: ['dequeued'],
          },
        }),
        { now: () => new Date('2026-12-20T05:45:00Z') },
      );
    }
    const attempted: number[] = [];
    expect(
      recoverObservedPulls(t.paths, current(t.paths), [], ({ number }) => {
        attempted.push(number);
        return true;
      }),
    ).toBe(true);
    expect(attempted).toEqual([PR]);
  });

  test('five newer stale dequeue labels cannot starve a verified current-head CHANGES verdict', () => {
    const t = setup();
    expect(
      record(
        t.paths,
        () => ({
          by: 'collector:github',
          op: 'set',
          subject: `pr:${PR}`,
          fields: {
            headReviews: [
              {
                head: HEAD,
                reviewer: 'G6',
                word: 'CHANGES',
                at: NOW,
                id: 1234,
              },
            ],
          },
        }),
        { now: () => new Date(NOW) },
      ).written,
    ).toBe(true);
    for (let i = 1; i <= 5; i++) {
      expect(
        record(
          t.paths,
          () => ({
            by: 'collector:github',
            op: 'set',
            subject: `pr:${PR + i}`,
            state: 'draft',
            sha: HEAD,
            fields: {
              branch: `backend-a/issue-${ISSUE + i}-work`,
              owner: OWNER,
              owner_role: 'backend-a',
              labels: ['dequeued'],
            },
          }),
          { now: () => new Date('2026-12-20T05:45:00Z') },
        ).written,
      ).toBe(true);
    }
    const attempted: { number: number; notice: RecoveryNotice }[] = [];
    expect(
      recoverObservedPulls(
        t.paths,
        current(t.paths),
        [],
        ({ number, notice }) => {
          attempted.push({ number, notice });
          return number === PR ? true : null;
        },
      ),
    ).toBe(true);
    expect(attempted).toHaveLength(5);
    expect(attempted[0]).toEqual({
      number: PR,
      notice: { kind: 'changes', reviewer: 'G6', comment: 1234 },
    });
  });

  test.each([
    [101, 0],
    [102, 1],
  ])('unowned head alerts match only the same ID (%i)', (id, count) => {
    const t = setup({ issue: 'none' });
    const earlier = 'example/prior';
    for (const [index, slug] of [earlier, PRODUCT.repo].entries()) {
      const ts = `2026-12-01T00:00:0${index}Z`;
      expect(
        record(
          t.paths,
          () => ({
            by: 'collector:repository',
            op: 'repository',
            subject: 'collector:repository',
            fields: {
              id: index ? id : 101,
              slug,
              ...(index && id !== 101 ? { cut: ts } : {}),
            },
          }),
          { now: () => new Date(ts) },
        ).written,
      ).toBe(true);
    }
    writeFileSync(
      join(t.paths.root, 'unowned-pr-alerts.json'),
      JSON.stringify({ [`${earlier}#${PR}`]: [HEAD] }),
    );
    expect(t.notice({ kind: 'changes', reviewer: 'G6', comment: 1234 })).toBe(
      true,
    );
    expect(t.lead).toHaveLength(count);
  });

  test('an alert under a reused name is delivered once for the new ID', () => {
    const t = setup({ issue: 'none' });
    const path = join(t.paths.root, 'unowned-pr-alerts.json');
    writeFileSync(path, JSON.stringify({ [`${PRODUCT.repo}#${PR}`]: [HEAD] }));
    for (const [i, slug] of [
      PRODUCT.repo,
      'example/temporary',
      PRODUCT.repo,
    ].entries()) {
      const ts = `2026-12-01T00:00:0${i}Z`;
      expect(
        record(
          t.paths,
          () => ({
            by: 'collector:repository',
            op: 'repository',
            subject: 'collector:repository',
            fields: {
              slug,
              id: i ? 102 : 101,
              ...(i === 1 ? { cut: ts } : {}),
            },
          }),
          { now: () => new Date(ts) },
        ).written,
      ).toBe(true);
    }
    for (let i = 0; i < 3; i++)
      expect(t.notice({ kind: 'changes', reviewer: 'G6', comment: 1234 })).toBe(
        true,
      );
    expect(t.lead).toHaveLength(1);
    const saved = JSON.parse(
      readFileSync(join(t.paths.root, 'unowned-pr-alerts.102.json'), 'utf8'),
    );
    expect(saved[`${PRODUCT.repo}#${PR}`]).toEqual([HEAD]);
  });

  test('unverified product targets leave alert receipts and lead delivery alone', () => {
    const t = setup({ issue: 'none' });
    expect(
      record(
        t.paths,
        () => ({
          by: 'collector:repository',
          op: 'repository',
          subject: 'collector:repository',
          fields: { slug: 'example/earlier', id: 999 },
        }),
        { now: () => new Date(NOW) },
      ).written,
    ).toBe(true);
    const file = join(t.paths.root, 'unowned-pr-alerts.json');
    const original = JSON.stringify({ [`${PRODUCT.repo}#${PR}`]: [HEAD] });
    writeFileSync(file, original);
    expect(t.notice({ kind: 'changes', reviewer: 'G6', comment: 1234 })).toBe(
      false,
    );
    expect(t.lead).toHaveLength(0);
    expect(readFileSync(file, 'utf8')).toBe(original);
  });

  test('an unreadable alert receipt cache is retained and delivery retries', () => {
    const t = setup({ issue: 'none' });
    const file = join(t.paths.root, 'unowned-pr-alerts.json');
    writeFileSync(file, '{damaged');
    expect(t.notice({ kind: 'dequeue' })).toBe(false);
    expect(t.lead).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('{damaged');
  });

  test('event-lock contention defers recovery and stale-record cleanup', () => {
    const t = setup();
    const spy = vi.spyOn(stateModule, 'recordBatch').mockImplementation(() => {
      throw new LockBusyError('held');
    });
    try {
      expect(t.notice({ kind: 'dequeue' })).toBe(false);
      expect(
        forgetRecovery(
          t.paths,
          String(ISSUE),
          {
            repo: PRODUCT.repo,
            number: PR,
            head: HEAD,
            owner: OWNER,
            notice: { kind: 'dequeue' },
          },
          () => new Date(NOW),
        ),
      ).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
  });

  test('a CHANGES verdict records the exact comment and does not clear another live claim', () => {
    const otherClaim = `backend-b:${OTHER.slice(0, 8)}`;
    const t = setup({ claim: otherClaim, liveOther: true });
    expect(t.notice({ kind: 'changes', reviewer: 'G6', comment: 1234 })).toBe(
      true,
    );
    const state = current(t.paths);
    const issue = state.subjects[`issue:${ISSUE}`]!;
    expect(issue.fields.claimed_by).toBe(otherClaim);
    expect(issue.fields.pr_recovery).toMatchObject({
      notice: { kind: 'changes', reviewer: 'G6', comment: 1234 },
    });
    expect(
      recoveryStartable(
        state,
        String(ISSUE),
        issue.fields.pr_recovery as Parameters<typeof recoveryStartable>[2],
        t.run,
        new Date(NOW),
      ),
    ).toBe('wait');
  });

  test('a queue request must match the head before a missing request can trigger recovery', () => {
    const t = setup({ ownerStatus: 'closed' });
    const state = current(t.paths);
    const pr = state.subjects[`pr:${PR}`]!;
    Object.assign(pr.fields, {
      labels: [],
      draft: false,
      ci: 'success',
      headAt: '2026-12-20T04:50:00Z',
    });
    const scan = (head: string) => {
      writeFileSync(
        join(t.paths.root, 'queue-requested.json'),
        JSON.stringify({ [PR]: { head, at: Date.parse(NOW) } }),
      );
      return recoverObservedPulls(
        t.paths,
        state,
        t.sessions,
        t.recover,
        new Date(NOW),
        { kind: 'label', label: 'run-heavy', checks: ['Heavy suite'] },
      );
    };
    const commands = join(t.paths.root, 'queue-commands.json');
    writeFileSync(commands, '{broken');
    expect(scan(HEAD)).toBe(false);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    ).toBeUndefined();
    writeFileSync(commands, '[]');
    expect(scan('b'.repeat(40))).toBe(false);
    expect(scan(HEAD)).toBe(true);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    ).toMatchObject({ head: HEAD, notice: { kind: 'checks-not-requested' } });
  });

  test.each(['checks-missing', 'checks-not-requested'] as const)(
    '%s ends when the same head passes every required check',
    (kind) => {
      const t = setup({ ownerStatus: 'closed' });
      expect(t.notice({ kind })).toBe(true);
      const pr = current(t.paths).subjects[`pr:${PR}`]!;
      const recovery = pullRecovery(pr)!;
      expect(recoveryMessage(recovery)).toContain(
        `https://github.com/${PRODUCT.repo}/pull/${PR} at ${HEAD}`,
      );
      expect(recoveryMessage(recovery)).toContain(
        `crewmill-task request-checks pr:${PR}`,
      );
      expect(
        readRecovery({ ...recovery, notice: { kind, extra: true } }),
      ).toBeUndefined();
      pr.fields.requestedChecks = 'success';
      pr.fields.requiredChecksMissing = ['Cheap checks'];
      expect(pullRecovery(pr)).toEqual(recovery);
      pr.fields.requiredChecksMissing = [];
      expect(pullRecovery(pr)).toBeUndefined();
      delete pr.fields.requiredChecksMissing;
      expect(pullRecovery(pr)).toBeUndefined();
    },
  );

  test('an approved head with missing checks and a closed owner goes to a successor', () => {
    const t = setup({ ownerStatus: 'closed' });
    const state = current(t.paths);
    const pr = state.subjects[`pr:${PR}`]!;
    Object.assign(pr.fields, {
      labels: [],
      draft: false,
      g5Verdict: 'APPROVE',
      g5Head: HEAD,
      checks_requested_head: HEAD,
      checks_requested_at: '2026-12-20T04:50:00Z',
      requestedChecks: 'absent',
    });
    const settings = {
      kind: 'label' as const,
      label: 'run-heavy',
      checks: ['Heavy suite'],
    };
    for (const verdict of ['pending', 'failure', 'unknown']) {
      pr.fields.requestedChecks = verdict;
      expect(
        recoverObservedPulls(
          t.paths,
          state,
          t.sessions,
          t.recover,
          new Date(NOW),
          settings,
        ),
      ).toBe(false);
      expect(
        current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
      ).toBeUndefined();
    }
    pr.fields.requestedChecks = 'absent';
    pr.fields.checksReadAt = Date.parse('2026-12-20T04:50:22Z');
    expect(
      recoverObservedPulls(
        t.paths,
        state,
        t.sessions,
        t.recover,
        new Date(NOW),
        settings,
      ),
    ).toBe(false);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    ).toBeUndefined();
    pr.fields.checksReadAt = Date.parse(NOW);
    expect(
      recoverObservedPulls(
        t.paths,
        state,
        t.sessions,
        t.recover,
        new Date(NOW),
        settings,
      ),
    ).toBe(true);
    expect(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    ).toMatchObject({
      head: HEAD,
      notice: { kind: 'checks-missing' },
    });
  });

  test('an approved head that conflicts with the base, whose builder owner is gone, records a conflict recovery', () => {
    const t = setup({ ownerStatus: 'closed' });
    record(
      t.paths,
      () => ({
        by: 'collector:github',
        op: 'set',
        subject: `pr:${PR}`,
        fields: {
          labels: [],
          draft: false,
          g5Verdict: 'APPROVE',
          g5Head: HEAD,
          queueBlockers: ['conflict'],
        },
      }),
      { now: () => new Date(NOW) },
    );
    const attempted: RecoveryNotice[] = [];
    recoverObservedPulls(t.paths, current(t.paths), t.sessions, (target) => {
      attempted.push(target.notice);
      return null;
    });
    expect(attempted).toEqual([{ kind: 'conflict' }]);
  });

  test('an approval with fold-in items still to push, whose builder owner is gone, records a changes recovery for it', () => {
    const t = setup({ ownerStatus: 'closed' });
    const review = {
      head: HEAD,
      reviewer: 'G5',
      word: 'APPROVE',
      at: '2026-12-12T08:00:00Z',
      id: 7650000005,
      foldIns: 1,
    };
    const collect = (extra: object = {}) =>
      record(
        t.paths,
        () => ({
          by: 'collector:github',
          op: 'set',
          subject: `pr:${PR}`,
          fields: {
            labels: [],
            draft: false,
            headReviews: [{ ...review, ...extra }],
          },
        }),
        { now: () => new Date(NOW) },
      );
    collect();
    const attempted: RecoveryNotice[] = [];
    const recover = () =>
      recoverObservedPulls(t.paths, current(t.paths), t.sessions, (target) => {
        attempted.push(target.notice);
        return null;
      });
    recover();
    expect(attempted).toEqual([
      { kind: 'changes', reviewer: 'G5', comment: 7650000005, foldIns: true },
    ]);
    // Released by the lead: nothing is left for the owner's push.
    attempted.length = 0;
    collect({ foldInsDeferred: true });
    recover();
    expect(attempted).toEqual([]);
  });

  test("a hand-off takes the lead's live pull request on a lead branch, and only a hand-off does", () => {
    const t = setup({
      ownerRole: 'lead',
      branch: 'lead/revert-x',
      ownerStatus: 'running',
      noClaim: true,
    });
    expect(t.notice({ kind: 'conflict' })).toBeNull();
    expect(t.notice({ kind: 'conflict' }, true)).toBe(true);
    const state = current(t.paths);
    const recovery = state.subjects[`issue:${ISSUE}`]!.fields.pr_recovery;
    expect(recovery).toEqual({
      repo: PRODUCT.repo,
      number: PR,
      head: HEAD,
      notice: { kind: 'conflict' },
      owner: OWNER,
      handoff: true,
    });
    // The lead stays live: the hand-off is still startable.
    expect(
      recoveryStartable(
        state,
        String(ISSUE),
        recovery as Parameters<typeof recoveryStartable>[2],
        t.run,
        new Date(NOW),
      ),
    ).toBe('ready');
  });

  test("a takeover hands a live builder's pull request to a seat only from the exact owner its deadline was given to, and releases its claim", () => {
    const t = setup({ ownerStatus: 'running' });
    const changes: RecoveryNotice = {
      kind: 'changes',
      reviewer: 'G5',
      comment: 7957000001,
    };
    // A live builder keeps its pull request without a takeover, a hand-off
    // alone included, and a takeover names its owner.
    expect(t.notice(changes)).toBeNull();
    expect(t.notice(changes, true)).toBeNull();
    expect(t.notice(changes, true, { owner: OTHER })).toBeNull();
    expect(t.notice(changes, undefined, { owner: OWNER })).toBeNull();
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
    expect(t.notice(changes, true, { owner: OWNER })).toBe(true);
    const state = current(t.paths);
    const issue = state.subjects[`issue:${ISSUE}`]!;
    expect(issue.fields.claimed_by).toBeUndefined();
    expect(issue.fields.released_claim).toBe(CLAIM);
    const recovery = issue.fields.pr_recovery as Parameters<
      typeof recoveryStartable
    >[2];
    expect(recovery).toEqual({
      repo: PRODUCT.repo,
      number: PR,
      head: HEAD,
      notice: changes,
      owner: OWNER,
      handoff: true,
      takeover: true,
    });
    // The owner, told to stop, is still live: a seat may start.
    expect(
      recoveryStartable(state, String(ISSUE), recovery, t.run, new Date(NOW)),
    ).toBe('ready');
    // A recorded takeover without its hand-off is no recovery.
    expect(readRecovery({ ...recovery, handoff: undefined })).toBeUndefined();
  });

  test.each(['comments', 'queue receipt'])(
    'unreadable %s during mover recovery keeps the claim for retry',
    (source) => {
      const t = setup({ ownerStatus: 'closed' });
      Object.assign(t.pull, { draft: false });
      let unreadable = true;
      const run: Runner = (command, args, options) =>
        unreadable &&
        source === 'comments' &&
        args.some((arg) => arg.includes(`issues/${PR}/comments`))
          ? { code: 1, stdout: '', stderr: 'read failed' }
          : t.run(command, args, options);
      const file = join(t.paths.root, 'queue-commands.json');
      if (source === 'queue receipt') writeFileSync(file, '{bad');
      const retry = () =>
        recoverPull(
          t.paths,
          run,
          () => new Date(NOW),
          () => true,
        )({
          repo: PRODUCT.repo,
          number: PR,
          head: HEAD,
          notice: { kind: 'dequeue' },
          moverDequeue: true,
        });
      expect(retry()).toBe(false);
      expect(
        current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by,
      ).toBe(CLAIM);
      unreadable = false;
      if (source === 'queue receipt') writeFileSync(file, '[]');
      expect(retry()).toBe(true);
      expect(
        current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by,
      ).toBeUndefined();
    },
  );

  test('only the mover can wait out the announcement window, without a live-owner exemption', () => {
    const t = setup({ ownerStatus: 'closed' });
    Object.assign(t.pull, { draft: false });
    const call = (mover: boolean) =>
      recoverPull(
        t.paths,
        t.run,
        () => new Date(Date.parse(NOW) + 3 * 3600000),
        () => true,
      )({
        repo: PRODUCT.repo,
        number: PR,
        head: HEAD,
        notice: { kind: 'dequeue' },
        ...(mover ? { moverDequeue: true as const } : {}),
      });
    expect(call(false)).toBeNull();
    expect(call(true)).toBe(true);
    const recovery = readRecovery(
      current(t.paths).subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    );
    expect(recovery?.notice.kind).toBe('dequeue');
    expect(recovery?.handoff).toBeUndefined();
    expect(recovery?.takeover).toBeUndefined();
  });

  test('a mover verifies the current queue entry again instead of trusting a receipt flag', () => {
    const t = setup({ ownerStatus: 'closed' });
    Object.assign(t.pull, { draft: false });
    const target = {
      repo: PRODUCT.repo,
      number: PR,
      head: HEAD,
      notice: { kind: 'dequeue' as const },
      moverDequeue: true as const,
    };
    const book = join(t.paths.root, 'factory-merge.json');
    const receipt = (head: string, adopted = false) =>
      writeFileSync(
        book,
        JSON.stringify({
          queue: {
            [PRODUCT.repo]: {
              [PR]: {
                head,
                at: '2026-12-20T05:01:00Z',
                adopted,
                dequeued: { at: NOW, reason: 'Failed checks' },
              },
            },
          },
        }),
      );
    const call = () =>
      recoverPull(
        t.paths,
        t.run,
        () => new Date(NOW),
        () => true,
      )(target);
    // No collector proof on the replacement head.
    appendLines(t.paths, [
      JSON.stringify({
        v: 1,
        ts: NOW,
        op: 'set',
        subject: `pr:${PR}`,
        by: 'collector:github',
        sha: 'c'.repeat(40),
        fields: { labels: [] },
      }),
    ]);
    receipt(HEAD, true);
    expect(call()).toBeNull();
    receipt('b'.repeat(40));
    expect(call()).toBeNull();
    expect(current(t.paths).subjects[`issue:${ISSUE}`]!.fields.claimed_by).toBe(
      CLAIM,
    );
  });

  test('a mover drop must still be ready and dequeued at the recovery read', () => {
    const t = setup({ ownerStatus: 'idle' });
    const target = {
      repo: PRODUCT.repo,
      number: PR,
      head: HEAD,
      notice: { kind: 'dequeue' as const },
      moverDequeue: true as const,
      handoff: true as const,
      takeover: { owner: OWNER },
    };
    Object.assign(t.pull, { draft: true });
    expect(t.recover(target)).toBeNull();
    Object.assign(t.pull, { draft: false, labels: [] });
    expect(t.recover(target)).toBeNull();
    Object.assign(t.pull, { labels: [{ name: 'dequeued' }] });
    expect(t.recover(target)).toBe(true);
  });

  test('a gone builder leaves its red draft to the next seat only while it is a draft', () => {
    const t = setup({ ownerStatus: 'closed' });
    Object.assign(t.pull, { draft: true, labels: [] });
    expect(t.notice({ kind: 'draft-red' })).toBe(true);
    const state = current(t.paths);
    const recovery = readRecovery(
      state.subjects[`issue:${ISSUE}`]!.fields.pr_recovery,
    )!;
    expect(recoveryMessage(recovery)).toContain('Draft checks failed');
    const start = () =>
      recoveryStartable(state, String(ISSUE), recovery, t.run, new Date(NOW));
    expect(start()).toBe('ready');
    Object.assign(t.pull, { draft: false });
    expect(start()).toBe('stale');
  });

  test('a stale Self-check head is a recovery of its own, and its message names the head it states', () => {
    const t = setup({ ownerStatus: 'closed' });
    const stated = 'b'.repeat(40);
    expect(t.notice({ kind: 'self-check', stated })).toBe(true);
    const recovery = current(t.paths).subjects[`issue:${ISSUE}`]!.fields
      .pr_recovery as PullRecovery;
    expect(recovery.notice).toEqual({ kind: 'self-check', stated });
    expect(recoveryMessage(recovery)).toBe(
      `The Self-check of https://github.com/${PRODUCT.repo}/pull/${PR} names head ${stated}, but its head is ${HEAD} and the change since is more than merges of ${PRODUCT.base}, so its review cannot be asked. Run crewmill review '${PRODUCT.repo}#${PR}' --checklist, check the whole diff against every item, update the Self-check and its Head line for ${HEAD}, then ask with crewmill review '${PRODUCT.repo}#${PR}' --head ${HEAD}.`,
    );
    expect(
      readRecovery({
        ...recovery,
        notice: { kind: 'self-check', stated: 'b' },
      }),
    ).toBeUndefined();
    expect(
      readRecovery({ ...recovery, notice: { kind: 'self-check' } }),
    ).toBeUndefined();
    expect(
      readRecovery({
        ...recovery,
        notice: { kind: 'self-check', stated: null },
      }),
    ).toBeDefined();
  });

  test('a hand-off whose non-lead owner comes back live is stale, so no seat start is wasted', () => {
    const t = setup({
      branch: 'hotfix/revert-x',
      ownerStatus: 'closed',
      noClaim: true,
    });
    expect(t.notice({ kind: 'conflict' }, true)).toBe(true);
    const state = current(t.paths);
    const recovery = state.subjects[`issue:${ISSUE}`]!.fields
      .pr_recovery as Parameters<typeof recoveryStartable>[2];
    expect(recovery.handoff).toBe(true);
    const startable = () =>
      recoveryStartable(state, String(ISSUE), recovery, t.run, new Date(NOW));
    expect(startable()).toBe('ready');
    t.sessions[0]!.status = 'running';
    expect(startable()).toBe('stale');
  });
});
