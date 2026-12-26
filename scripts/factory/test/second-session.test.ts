import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { tellLiveBuilder } from '../mergify-landed.ts';
import { notifyDequeue } from '../mergify-notice.ts';
import { parseRoster } from '../product.ts';
import { FACTORY, G6_APPROVAL, PRODUCT, PROJECT } from '../project.ts';
import type { ProjectFile } from '../project-types.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import { buildRoster, rewrite, BEGIN, END } from '../roster.ts';
import type { Runner } from '../runner.ts';
import type { ReviewActivity } from '../review-request.ts';
import {
  factoryWait,
  pullWait,
  sessionWait,
  type LivePull,
  type PullFacts,
} from '../second-session.ts';
import { sendToRole } from '../send.ts';
import { BOUND_OWNER, SECOND, setup } from './verdict-fixture.ts';
import {
  isQueueRead,
  onGitHubQueue,
  queueAnswer,
} from './github-queue-fixture.ts';

vi.mock('../project.ts', async (original) =>
  (await import('./github-queue-fixture.ts')).withLandingQueue(
    await original(),
  ),
);

const waitingOnChecks: PullFacts = {
  draft: true,
  labels: [],
  checks: 'pending',
  changes: false,
  conflict: false,
  gateFailed: false,
  g6Owed: false,
  reviewPending: false,
};

describe('what a pull request waits for (issue 4838)', () => {
  test.each<[string, Partial<PullFacts>, string | null]>([
    ['draft checks running', {}, 'running checks'],
    ['a review queued or running', { reviewPending: true }, 'in review'],
    [
      'the merge queue',
      { draft: false, checks: 'success', labels: ['queued'] },
      'in the merge queue',
    ],
    ['G6 owed', { checks: 'success', g6Owed: true }, 'waiting for G6'],
    ['ready and green', { draft: false, checks: 'success' }, 'waiting to land'],
    ['held', { labels: [FACTORY.holdLabel] }, 'held'],
    [
      'CHANGES, even with a review queued',
      { changes: true, reviewPending: true },
      null,
    ],
    ['a red check', { checks: 'failure' }, null],
    ['a conflict', { conflict: true }, null],
    ['dequeued', { checks: 'success', labels: ['dequeued'] }, null],
    [
      'a failed queue gate',
      { draft: false, checks: 'success', gateFailed: true },
      null,
    ],
    [
      'queued after a gate failure was fixed by a rerun',
      { checks: 'success', labels: ['queued'], gateFailed: true },
      'in the merge queue',
    ],
    ['checks not read', { checks: null }, null],
    ['a green draft nobody was asked to review', { checks: 'success' }, null],
  ])('%s', (_, facts, why) => {
    expect(pullWait({ ...waitingOnChecks, ...facts })).toBe(why);
  });
});

const uuid = (digit: string) =>
  `${digit.repeat(8)}-aaaa-4bbb-8ccc-${digit.repeat(12)}`;
const FIRST_ID = uuid('1');
const SECOND_ID = uuid('2');
const LEAD_ID = uuid('3');

const agents = [
  ['platform', FIRST_ID],
  ['platform-2', SECOND_ID],
].map(([role, id]) => ({
  id: id!,
  name: `${role} (Claude)`,
  provider: 'claude/claude-sonnet-5-5',
  status: 'idle',
  labels: { team: PROJECT.team, role: role! },
}));

/** The roster the job writes while a seat runs two sessions. */
function twoSessionRoster() {
  const built = buildRoster(agents, `| Lead | ${LEAD_ID} | Claude |`);
  expect(built.problems).toEqual([]);
  expect(built.warnings.filter((one) => one.includes('platform-2'))).toEqual(
    [],
  );
  const path = join(testTempDir('factory-second-'), 'roster.md');
  const text = rewrite(`## Roster\n${BEGIN}\n${END}\n`, built.rows) as string;
  writeFileSync(path, text);
  return parseRoster(text)!;
}

function paseo() {
  const sent: string[] = [];
  const run: Runner = (command, args) => {
    if (command === 'paseo' && args[0] === 'ls')
      return { code: 0, stdout: JSON.stringify(agents), stderr: '' };
    if (command === 'paseo' && args[0] === 'send') {
      sent.push(args[1]!);
      return { code: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected call ${command} ${args.join(' ')}`);
  };
  return { run, sent };
}

describe('notices reach the session that owns the waiting pull request (issue 4838)', () => {
  const both = [
    ['platform', FIRST_ID],
    ['platform-2', SECOND_ID],
  ] as const;

  test('the roster holds both sessions of the seat', () => {
    expect(twoSessionRoster()).toMatchObject({
      platform: FIRST_ID,
      platform2: SECOND_ID,
    });
  });

  test.each(both)('a factory pull request notice to %s', (_, id) => {
    const { run, sent } = paseo();
    expect(
      tellLiveBuilder(run, twoSessionRoster(), id, 'landed', 'steer'),
    ).toBe(true);
    expect(sent).toEqual([id]);
  });

  test.each(both)('a dequeue notice to %s', (role, id) => {
    const { run, sent } = paseo();
    const roster = twoSessionRoster();
    const receipts: string[] = [];
    expect(
      notifyDequeue(
        (to, message) =>
          sendToRole(
            { run, roster, env: {}, out: () => undefined },
            to,
            message,
          ).code === 0,
        [role],
        false,
        'dequeued',
        receipts,
      ),
    ).toEqual([]);
    expect([receipts, sent]).toEqual([[role], [id]]);
  });

  test.each([BOUND_OWNER, SECOND])('a review verdict to %s', (owner) => {
    const { verdict, calls, err } = setup({ second: true, owner });
    expect([verdict('CHANGES'), err]).toEqual([0, []]);
    expect(
      calls.filter(([command, verb]) => command === 'paseo' && verb === 'send'),
    ).toEqual([expect.arrayContaining([owner])]);
  });

  test('sessionWait reports waiting for G6 on ready G6-only PRs under explicit review.policy without treating drafts as owed', () => {
    const g6Only = compiledReviewPolicy({
      g6Approval: G6_APPROVAL,
      roles: {
        g5: {
          label: 'reviewer',
          header: '### G5 review of #{number} at {head}',
        },
        g6: {
          label: 'security',
          header: 'g6-{verdict} {head}',
          verdicts: {
            APPROVE: 'approved',
            CHANGES: 'changes',
            WITHDRAWN: 'withdrawn',
          },
        },
      },
      exempt: [{ source: '^docs/', flags: '' }],
      scriptReadMarkdown: ['AGENTS.md', 'CLAUDE.md'],
      policy: {
        maxRounds: 2,
        default: ['g6'],
        classes: [
          { name: 'docs', paths: [{ source: '^docs/', flags: '' }], gates: [] },
        ],
      },
    } satisfies ProjectFile['review']);
    const head = 'a'.repeat(40);
    const noopRun: Runner = () => {
      throw new Error('no GitHub calls expected for product PRs');
    };
    const waitFor = (draft: boolean, fields: Record<string, unknown>) =>
      sessionWait(
        {
          run: noopRun,
          subjects: {
            'pr:901': {
              kind: 'pr',
              id: '901',
              state: draft ? 'draft' : 'review',
              title: null,
              role: null,
              sha: head,
              since: '2026-12-19T08:00:00Z',
              updated: '2026-12-19T08:00:00Z',
              eta: null,
              eta_by: null,
              links: [],
              notes: 0,
              fields: { ci: 'success', labels: [], ...fields },
            },
          },
          reviews: [],
          gateFailures: new Set(),
          reviewPolicy: g6Only,
        },
        [
          {
            repo: PRODUCT.repo,
            number: 901,
            head,
            draft,
            owner: FIRST_ID,
            role: 'platform',
            branch: 'platform/issue-1',
            ours: true,
          },
        ],
        FIRST_ID,
        'platform',
      );

    expect(waitFor(false, { reviewGates: ['g6'], reviewGuarded: true })).toBe(
      '#901 is waiting for G6',
    );
    expect(waitFor(false, { reviewGates: [], reviewGuarded: false })).toBe(
      '#901 is waiting to land',
    );
    expect(
      waitFor(true, {
        reviewGates: ['g6'],
        reviewGuarded: true,
        labels: [PRODUCT.labels.needsG6],
      }),
    ).toBeNull();
  });
});

describe('what a pull request waits on the factory or CI for (issue 54)', () => {
  const head = 'a'.repeat(40);
  const older = 'b'.repeat(40);
  const pull = (more: Partial<LivePull> = {}): LivePull => ({
    repo: PRODUCT.repo,
    number: 901,
    head,
    draft: true,
    owner: FIRST_ID,
    role: 'platform',
    branch: 'platform/issue-1',
    ours: true,
    ...more,
  });
  const subject = (
    fields: Record<string, unknown>,
    more: { sha?: string; state?: string } = {},
  ) => ({
    'pr:901': {
      kind: 'pr' as const,
      id: '901',
      state: more.state ?? 'draft',
      title: null,
      role: null,
      sha: more.sha ?? head,
      since: '2026-12-19T08:00:00Z',
      updated: '2026-12-19T08:00:00Z',
      eta: null,
      eta_by: null,
      links: [],
      notes: 0,
      fields: { ci: 'success', labels: [], ...fields },
    },
  });
  const review = (
    status: ReviewActivity['status'],
    more: Partial<ReviewActivity> = {},
  ) =>
    ({
      repo: PRODUCT.repo,
      number: 901,
      reviewer: 'g5',
      proofPlan: false,
      head,
      status,
      ...more,
    }) as ReviewActivity;
  const noGitHub: Runner = () => {
    throw new Error('no GitHub calls expected for product pull requests');
  };

  test.each<
    [string, ReturnType<typeof subject>, ReviewActivity[], string | null]
  >([
    [
      'checks queued or running on the head',
      subject({ ci: 'pending' }),
      [],
      '#901 is running checks',
    ],
    [
      'the queued label',
      subject({ labels: ['queued'] }),
      [],
      '#901 is in the merge queue',
    ],
    [
      'the queued state',
      subject({}, { state: 'queued' }),
      [],
      '#901 is in the merge queue',
    ],
    [
      'a final review queued',
      subject({}),
      [review('queued')],
      '#901 is in review',
    ],
    [
      'a final review starting',
      subject({}),
      [review('starting')],
      '#901 is in review',
    ],
    [
      'a final review running',
      subject({}),
      [review('active')],
      '#901 is in review',
    ],
    ['green checks and nothing asked', subject({}), [], null],
    ['red checks', subject({ ci: 'failure' }), [], null],
    [
      'checks pending on an older head',
      subject({ ci: 'pending' }, { sha: older }),
      [],
      null,
    ],
    [
      'the queued label on an older head',
      subject({ labels: ['queued'] }, { sha: older }),
      [],
      null,
    ],
    [
      'a review of an older head',
      subject({}),
      [review('active', { head: older })],
      null,
    ],
    ['a finished review', subject({}), [review('finished')], null],
    ['a stale review', subject({}), [review('stale')], null],
    [
      'a proof-plan review',
      subject({}),
      [review('active', { proofPlan: true })],
      null,
    ],
    ['held but not queued', subject({ labels: [FACTORY.holdLabel] }), [], null],
  ])('a product pull request with %s', (_, subjects, reviews, why) => {
    expect(factoryWait({ run: noGitHub, subjects, reviews }, [pull()])).toBe(
      why,
    );
  });

  test('one waiting pull request is enough, and one with no head waits on nothing', () => {
    const subjects = subject({ ci: 'pending' });
    const other = pull({ number: 902 });
    expect(
      factoryWait({ run: noGitHub, subjects, reviews: [] }, [other, pull()]),
    ).toBe('#901 is running checks');
    expect(
      factoryWait({ run: noGitHub, subjects, reviews: [] }, [
        pull({ head: null }),
      ]),
    ).toBeNull();
    expect(
      factoryWait({ run: noGitHub, subjects: {}, reviews: [] }, [pull()]),
    ).toBeNull();
  });

  // GitHub's view of a factory pull request: its head, labels and the required check's runs.
  const github = (live: {
    head?: string;
    labels?: string[];
    check?: { status: string; conclusion?: string | null } | null;
    mergeable?: boolean | null;
    fails?: boolean;
  }) => {
    const calls: string[] = [];
    const [required] = FACTORY.requiredChecks;
    const run: Runner = (command, args) => {
      const endpoint = args[1] ?? '';
      calls.push(endpoint);
      if (command !== 'gh' || args[0] !== 'api' || live.fails)
        return { code: 1, stdout: '', stderr: 'rate limited' };
      if (endpoint === `repos/${FACTORY.repo}/pulls/77`)
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            head: { sha: live.head ?? head },
            labels: (live.labels ?? []).map((name) => ({ name })),
            mergeable: live.mergeable === undefined ? true : live.mergeable,
          }),
        };
      if (
        endpoint.startsWith(`repos/${FACTORY.repo}/commits/${head}/check-runs?`)
      )
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            check_runs: live.check
              ? [
                  {
                    id: 1,
                    name: required!.name,
                    head_sha: head,
                    app: required!.app,
                    conclusion: null,
                    ...live.check,
                  },
                ]
              : [],
          }),
        };
      if (endpoint.startsWith(`repos/${FACTORY.repo}/issues/77/comments?`))
        return { code: 0, stderr: '', stdout: '[]' };
      throw new Error(`unexpected call ${command} ${args.join(' ')}`);
    };
    return { run, calls };
  };
  const factoryPull = pull({ repo: FACTORY.repo, number: 77 });

  test("a ready, green factory pull request waits to land, but not once a contract suite failed on its head: that is its builder's to fix (issue 190)", () => {
    const { run } = github({
      check: { status: 'completed', conclusion: 'success' },
    });
    const ready = { ...factoryPull, draft: false };
    const input = {
      run,
      subjects: {},
      reviews: [],
      gateFailures: new Set<string>(),
    };
    expect(sessionWait(input, [ready], FIRST_ID, 'platform')).toBe(
      'factory #77 is waiting to land',
    );
    const asked: string[] = [];
    expect(
      sessionWait(
        {
          ...input,
          contractRed: (number, at) => {
            asked.push(`${number} ${at}`);
            return true;
          },
        },
        [ready],
        FIRST_ID,
        'platform',
      ),
    ).toBeNull();
    expect(asked).toEqual([`77 ${head}`]);
  });

  test.each<[string, Parameters<typeof github>[0], string | null]>([
    [
      'in the merge queue',
      {
        labels: ['queued'],
        check: { status: 'completed', conclusion: 'success' },
      },
      'factory #77 is in the merge queue',
    ],
    [
      'with its check queued',
      { check: { status: 'queued' } },
      'factory #77 is running checks',
    ],
    [
      'with its check running',
      { check: { status: 'in_progress' } },
      'factory #77 is running checks',
    ],
    [
      'with its check not reported yet',
      { check: null },
      'factory #77 is running checks',
    ],
    [
      'green with nothing asked',
      { check: { status: 'completed', conclusion: 'success' } },
      null,
    ],
    ['red', { check: { status: 'completed', conclusion: 'failure' } }, null],
    ['moved to another head', { head: older, labels: ['queued'] }, null],
    ['unreadable', { fails: true }, null],
    [
      'conflicting with no check reported',
      { mergeable: false, check: null },
      null,
    ],
    [
      'conflicting with its check running',
      { mergeable: false, check: { status: 'in_progress' } },
      null,
    ],
    [
      'conflicting in the merge queue',
      { mergeable: false, labels: ['queued'] },
      null,
    ],
    [
      'still computing mergeability with its check running',
      { mergeable: null, check: { status: 'in_progress' } },
      'factory #77 is running checks',
    ],
  ])('a factory pull request %s', (_, live, why) => {
    const { run } = github(live);
    expect(factoryWait({ run, subjects: {}, reviews: [] }, [factoryPull])).toBe(
      why,
    );
  });

  test('a factory review in progress answers without reading GitHub', () => {
    const { run, calls } = github({ fails: true });
    const reviews = [review('active', { repo: FACTORY.repo, number: 77 })];
    expect(factoryWait({ run, subjects: {}, reviews }, [factoryPull])).toBe(
      'factory #77 is in review',
    );
    expect(calls).toEqual([]);
  });

  test('a product wait answers before any factory pull request is read', () => {
    const { run, calls } = github({ fails: true });
    expect(
      factoryWait({ run, subjects: subject({ ci: 'pending' }), reviews: [] }, [
        factoryPull,
        pull(),
      ]),
    ).toBe('#901 is running checks');
    expect(calls).toEqual([]);
  });
});

describe("on GitHub's merge queue, which shows in no label (issue 166)", () => {
  onGitHubQueue({ factory: true });
  const head = 'a'.repeat(40);
  const live = (more: Partial<LivePull> = {}): LivePull => ({
    repo: PRODUCT.repo,
    number: 901,
    head,
    draft: false,
    owner: FIRST_ID,
    role: 'platform',
    branch: 'platform/issue-1',
    ours: true,
    ...more,
  });
  const subjects = (fields: Record<string, unknown>) => ({
    'pr:901': {
      kind: 'pr' as const,
      id: '901',
      state: 'review',
      title: null,
      role: null,
      sha: head,
      since: '2026-12-19T08:00:00Z',
      updated: '2026-12-19T08:00:00Z',
      eta: null,
      eta_by: null,
      links: [],
      notes: 0,
      fields: { ci: 'success', labels: [], ...fields },
    },
  });
  const noGitHub: Runner = () => {
    throw new Error('no GitHub calls expected for product pull requests');
  };

  test.each<[string, Partial<PullFacts>, string | null]>([
    ['queued', { queueEntry: { state: 'queued' } }, 'in the merge queue'],
    ['tested', { queueEntry: { state: 'checking' } }, 'in the merge queue'],
    ['not in the queue', { queueEntry: null }, 'waiting to land'],
    [
      'a queued label but no entry',
      { labels: ['queued'], queueEntry: null },
      'waiting to land',
    ],
    ['the queue not read', {}, 'waiting to land'],
  ])('a pull request %s', (_, facts, why) => {
    expect(
      pullWait({
        ...waitingOnChecks,
        draft: false,
        checks: 'success',
        ...facts,
      }),
    ).toBe(why);
  });

  test("a product pull request waits in the queue by the collector's read of it", () => {
    const input = (fields: Record<string, unknown>) => ({
      run: noGitHub,
      subjects: subjects(fields),
      reviews: [],
      gateFailures: new Set<string>(),
    });
    for (const entry of ['queued', 'checking']) {
      expect(
        sessionWait(
          input({ queueEntry: entry }),
          [live()],
          FIRST_ID,
          'platform',
        ),
      ).toBe('#901 is in the merge queue');
      expect(factoryWait(input({ queueEntry: entry }), [live()])).toBe(
        '#901 is in the merge queue',
      );
    }
    for (const fields of [{ queueEntry: 'none' }, { labels: ['queued'] }]) {
      expect(sessionWait(input(fields), [live()], FIRST_ID, 'platform')).toBe(
        '#901 is waiting to land',
      );
      expect(factoryWait(input(fields), [live()])).toBeNull();
    }
  });

  // A factory pull request's queue entry is read from GitHub's queue, once.
  const factoryGitHub = (queue: Record<number, string> | 'fails') => {
    const calls: string[][] = [];
    const [required] = FACTORY.requiredChecks;
    const ok = (value: unknown) => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify(value),
    });
    const run: Runner = (command, args) => {
      calls.push(args);
      if (isQueueRead(args)) {
        expect(args).toContain(`owner=${FACTORY.repo.split('/')[0]}`);
        expect(args).toContain(`name=${FACTORY.repo.split('/')[1]}`);
        return queue === 'fails'
          ? { code: 1, stdout: '', stderr: 'HTTP 502' }
          : queueAnswer(queue);
      }
      const endpoint = args[1] ?? '';
      const pulled = new RegExp(`^repos/${FACTORY.repo}/pulls/(\\d+)$`).exec(
        endpoint,
      );
      if (pulled)
        return ok({ head: { sha: head }, labels: [], mergeable: true });
      if (
        endpoint.startsWith(`repos/${FACTORY.repo}/commits/${head}/check-runs?`)
      )
        return ok({
          check_runs: [
            {
              id: 1,
              name: required!.name,
              head_sha: head,
              app: required!.app,
              status: 'completed',
              conclusion: 'success',
            },
          ],
        });
      if (/^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments\?/.test(endpoint))
        return ok([]);
      throw new Error(`unexpected call ${command} ${args.join(' ')}`);
    };
    return { run, queueReads: () => calls.filter(isQueueRead).length };
  };
  const factoryPulls = [
    live({ repo: FACTORY.repo, number: 77 }),
    live({ repo: FACTORY.repo, number: 78 }),
  ];

  test("a factory pull request waits in the queue by the factory queue's read, made once", () => {
    const queued = factoryGitHub({ 78: 'AWAITING_CHECKS' });
    const input = {
      run: queued.run,
      subjects: {},
      reviews: [],
      gateFailures: new Set<string>(),
    };
    expect(sessionWait(input, factoryPulls, FIRST_ID, 'platform')).toBe(
      'factory #77 is waiting to land, factory #78 is in the merge queue',
    );
    expect(queued.queueReads()).toBe(1);
    expect(factoryWait(input, factoryPulls)).toBe(
      'factory #78 is in the merge queue',
    );
    expect(queued.queueReads()).toBe(2);
    expect(
      factoryWait({ ...input, run: factoryGitHub({}).run }, factoryPulls),
    ).toBeNull();
    // An unread queue is work to do, and waits on nothing.
    const unread = factoryGitHub('fails');
    expect(
      sessionWait(
        { ...input, run: unread.run },
        factoryPulls,
        FIRST_ID,
        'platform',
      ),
    ).toBeNull();
    expect(factoryWait({ ...input, run: unread.run }, factoryPulls)).toBeNull();
  });
});
