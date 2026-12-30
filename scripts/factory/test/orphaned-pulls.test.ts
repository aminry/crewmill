import { writeFileSync } from 'node:fs';
import { ROW } from '../roster.ts';
import { rosterPath } from '../seat-state.ts';
import { run as task } from '../task-main.ts';
import { deriveState } from '../pr-mover.ts';
import { pullProblem } from '../factory-merge.ts';
import { describe, expect, test, vi } from 'vitest';
import { escalationLines } from '../escalate.ts';
import { appendLines, factoryPaths } from '../log.ts';
import { ORPHANED_QUIET_MS, orphanedPulls } from '../orphaned-pulls.ts';
import { PRODUCT, FACTORY } from '../project.ts';
import type { Runner } from '../runner.ts';
import { current } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { onGitHubQueue } from './github-queue-fixture.ts';

vi.mock('../project.ts', async (original) =>
  (await import('./github-queue-fixture.ts')).withLandingQueue(
    await original(),
  ),
);

const HEAD = 'a'.repeat(40);
const PUSHED = 'b'.repeat(40);
const OWNER = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
const T0 = Date.parse('2026-12-22T18:00:00Z');
const url = `https://github.com/${PRODUCT.repo}/pull/9798`;
/** The interface pull request whose landing closed the issue. */
const PARTIAL_LANDING = {
  __typename: 'PullRequest',
  number: 9695,
  body: 'Part of #9685\nNo-task: the full implementation PR will close #9685.',
};

interface Options {
  issueState?: 'open' | 'closed';
  refs?: readonly string[];
  fixedIssues?: readonly string[];
  owner?: string;
  live?: readonly string[];
  ci?: string;
  labels?: readonly string[];
  /** The collector's read of GitHub's merge queue (`queueEntry`). */
  queueEntry?: string;
  /** What the GraphQL read of #9685 answers; null fails it. */
  read?: {
    state: string;
    stateReason: string | null;
    closer: { __typename: string; number?: number; body?: string } | null;
  } | null;
  /** The comment POST fails this many times. */
  commentFailures?: number;
  /** A second linked issue, #9686, also closed. */
  second?: boolean;
}

function setup(options: Options = {}) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('orphaned-') });
  const event = (subject: string, rest: object) =>
    JSON.stringify({
      v: 1,
      ts: '2026-12-22T17:00:00Z',
      op: 'set',
      subject,
      by: subject.startsWith('pr:') ? 'collector:github' : 'collector:backlog',
      ...rest,
    });
  const pull = (sha: string) =>
    event('pr:9798', {
      state: 'draft',
      sha,
      fields: {
        branch: 'platform/issue-9685-pr2',
        refs: options.refs ?? ['issue:9685', 'task:2d-E6-04'],
        ...(options.fixedIssues ? { fixedIssues: options.fixedIssues } : {}),
        ci: options.ci ?? 'failure',
        failed: { jobs: ['Pre-queue_checks'], run: 1 },
        labels: options.labels ?? [],
        ...(options.owner ? { owner: options.owner } : {}),
        ...(options.queueEntry ? { queueEntry: options.queueEntry } : {}),
      },
    });
  appendLines(paths, [
    event('issue:9685', {
      state: options.issueState ?? 'closed',
      fields: { labels: ['role:frontend'] },
    }),
    ...(options.second
      ? [event('issue:9686', { state: 'closed', fields: {} })]
      : []),
    pull(HEAD),
  ]);
  const calls: string[][] = [];
  const lines: string[] = [];
  const read =
    options.read === undefined
      ? { state: 'CLOSED', stateReason: 'COMPLETED', closer: PARTIAL_LANDING }
      : options.read;
  let commentFailures = options.commentFailures ?? 0;
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    const ok = (body: unknown) => ({
      code: 0,
      stdout: JSON.stringify(body),
      stderr: '',
    });
    if (args.includes('PATCH')) return ok({ number: 9685, state: 'open' });
    if (args.includes('POST')) {
      if (commentFailures-- > 0) return { code: 1, stdout: '', stderr: 'no' };
      return ok({ id: 1 });
    }
    const asked = args.find((arg) => arg.startsWith('number='))?.slice(7);
    if (args[1] === 'graphql' && (asked === '9685' || asked === '9686')) {
      if (!read) return { code: 1, stdout: '', stderr: 'no' };
      return ok({
        data: {
          repository: {
            issue: {
              number: Number(asked),
              state: read.state,
              stateReason: read.stateReason,
              timelineItems: { nodes: [{ closer: read.closer }] },
            },
          },
        },
      });
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  let minutesNow = 0;
  const pass = (minutes = 0, dry = false) => {
    minutesNow = minutes;
    return orphanedPulls({
      paths,
      state: current(paths),
      run,
      now: new Date(T0 + minutes * 60_000),
      sessions: (options.live ?? []).map((id) => ({ id, status: 'idle' })),
      out: (line) => lines.push(line),
      dry,
    });
  };
  const push = () => appendLines(paths, [pull(PUSHED)]);
  const writes = () =>
    calls.filter((call) => call.includes('PATCH') || call.includes('POST'));
  /** The causes raised for the lead, as the watch reads them now. */
  const raised = () =>
    escalationLines(paths, new Date(T0 + minutesNow * 60_000)).texts;
  return { paths, pass, calls, lines, writes, push, raised, event };
}

test('a Part-of issue closed by a landing that declared it only as partial is reopened once per head, with a comment naming the pull request', () => {
  const t = setup();
  expect(t.pass()).toBe(true);
  expect(t.writes()).toEqual([
    [
      'gh',
      'api',
      '--method',
      'PATCH',
      `repos/${PRODUCT.repo}/issues/9685`,
      '-f',
      'state=open',
    ],
    [
      'gh',
      'api',
      '--method',
      'POST',
      `repos/${PRODUCT.repo}/issues/9685/comments`,
      '-f',
      expect.stringContaining(
        `body=Reopened by the factory: ${url} declares this issue \`Part of\``,
      ),
    ],
  ]);
  expect([...t.raised().keys()]).toEqual([]);
  expect(t.lines).toContain(
    `orphaned: reopened issue #9685 for ${url} at ${HEAD}`,
  );
  // Once per head: the collector has not folded the reopen yet.
  t.pass(1);
  expect(t.writes()).toHaveLength(2);
});

test.each([
  [
    'closed by a person',
    { read: { state: 'CLOSED', stateReason: 'COMPLETED', closer: null } },
    '#9685 was closed by a person or a commit',
  ],
  [
    'closed as not planned',
    {
      read: {
        state: 'CLOSED',
        stateReason: 'NOT_PLANNED',
        closer: PARTIAL_LANDING,
      },
    },
    '#9685 was closed as not planned',
  ],
  [
    'closed by a landing that fixes it (G6 #530 finding 2)',
    {
      read: {
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        closer: {
          __typename: 'PullRequest',
          number: 9700,
          body: 'Fixes #9685',
        },
      },
    },
    '#9685 was closed by the landing of #9700, which declares it fixed',
  ],
  [
    'a Fixes declaration',
    { refs: [], fixedIssues: ['9685'] },
    'it declares #9685 as fixed, not Part of',
  ],
] as const)(
  'an open pull request whose issue closed is raised once for the lead with %s, never reopened',
  (_case, options, why) => {
    const t = setup(options);
    t.pass();
    t.pass(5);
    expect(t.writes()).toEqual([]);
    expect([...t.raised()]).toEqual([
      [
        'esc:orphaned-closed:9798:9685',
        `${url} is open while its linked issue #9685 is closed, ${why}; the pull request has no live owner (head ${HEAD}), tried: the factory did not reopen #9685, decide: reopen #9685, close the pull request, or link it to another issue`,
      ],
    ]);
    // A push is the same cause, not a new one (G6 #530 finding 4).
    t.push();
    t.pass(6);
    expect([...t.raised().keys()]).toEqual(['esc:orphaned-closed:9798:9685']);
  },
);

test('a live owner keeps a pull request with a closed issue off the reopen and the lead', () => {
  const t = setup({ owner: OWNER, live: [OWNER] });
  expect(t.pass()).toBe(true);
  t.push();
  t.pass(1);
  expect(t.calls).toEqual([]);
  expect([...t.raised().keys()]).toEqual([]);
});

test('a failed comment after a reopen is retried alone and the log says the reopen happened', () => {
  const t = setup({ commentFailures: 1 });
  expect(t.pass()).toBe(false);
  expect(t.lines).toContain(
    `orphaned: reopened issue #9685 for ${url}, but its comment could not be posted; will retry`,
  );
  expect(t.writes().filter((call) => call.includes('PATCH'))).toHaveLength(1);
  expect(t.pass(1)).toBe(true);
  // The issue is not reopened again; only the comment is posted.
  expect(t.writes().filter((call) => call.includes('PATCH'))).toHaveLength(1);
  expect(t.writes().filter((call) => call.includes('POST'))).toHaveLength(2);
  t.pass(2);
  expect(t.writes().filter((call) => call.includes('POST'))).toHaveLength(2);
});

test('an unreadable issue is retried and nothing is written or raised', () => {
  const t = setup({ read: null });
  expect(t.pass()).toBe(false);
  expect(t.lines).toContain(
    'orphaned: #9798: could not read issue #9685; will retry',
  );
  expect(t.writes()).toEqual([]);
  expect([...t.raised().keys()]).toEqual([]);
});

test('every closed linked issue is handled, not only the first (G6 #530 finding 7)', () => {
  const t = setup({ refs: ['issue:9685', 'issue:9686'], second: true });
  expect(t.pass()).toBe(true);
  // #9685's closer declared it partial; it names #9686 nowhere.
  expect(t.writes().filter((call) => call.includes('PATCH'))).toEqual([
    [
      'gh',
      'api',
      '--method',
      'PATCH',
      `repos/${PRODUCT.repo}/issues/9685`,
      '-f',
      'state=open',
    ],
  ]);
  expect([...t.raised().keys()]).toEqual(['esc:orphaned-closed:9798:9686']);
});

test('an ownerless red pull request with an open issue no seat takes is raised after an hour, keyed by the pull request', () => {
  const t = setup({ issueState: 'open' });
  const quiet = ORPHANED_QUIET_MS / 60_000;
  t.pass(0);
  t.pass(quiet - 1);
  expect([...t.raised().keys()]).toEqual([]);
  t.pass(quiet);
  expect([...t.raised()]).toEqual([
    [
      'esc:orphaned-red:9798',
      `${url} has no live owner and red checks (Pre-queue checks), no seat took issue #9685 for 60 min at head ${HEAD}, tried: the issue stayed claimable for any free seat, decide: free a seat, hand it with crewmill-task adopt --to, or close it`,
    ],
  ]);
  expect(t.calls).toEqual([]);
  // A push starts the clock again: the cause is no longer raised and goes stale.
  t.push();
  t.pass(quiet + 31);
  expect([...t.raised().keys()]).toEqual([]);
  t.pass(2 * quiet + 31);
  expect([...t.raised().keys()]).toEqual(['esc:orphaned-red:9798']);
});

test.each([
  PRODUCT.labels.trainPriority,
  PRODUCT.labels.queuePriority!,
  PRODUCT.labels.releaseCritical,
])(
  'an ownerless red priority pull request (%s) is raised after 20 minutes (issue 505, item 8)',
  (label) => {
    const t = setup({ issueState: 'open', labels: [label] });
    t.pass(0);
    t.pass(19);
    expect([...t.raised().keys()]).toEqual([]);
    t.pass(20);
    expect(t.raised().get('esc:orphaned-red:9798')).toContain(
      'no seat took issue #9685 for 20 min',
    );
  },
);

test('a live owner, green checks or a hold keep an open-issue pull request off the escalation', () => {
  for (const options of [
    { owner: OWNER, live: [OWNER] },
    { ci: 'success' },
    { labels: ['hold'] },
  ]) {
    const t = setup({ issueState: 'open', ...options });
    t.pass(0);
    t.pass(ORPHANED_QUIET_MS / 60_000 + 1);
    expect([...t.raised().keys()]).toEqual([]);
  }
});

test('dry mode writes nothing, reopens nothing and raises nothing', () => {
  const t = setup();
  t.pass(0, true);
  expect(t.writes()).toEqual([]);
  expect(t.lines).toContain(`DRY: would reopen issue #9685 for ${url}`);
  t.pass(1);
  expect(t.writes()).toHaveLength(2);

  const escalated = setup({ refs: [], fixedIssues: ['9685'] });
  escalated.pass(0, true);
  expect([...escalated.raised().keys()]).toEqual([]);
  expect(escalated.lines).toContainEqual(
    expect.stringMatching(/^DRY: would escalate orphaned-closed:9798:9685: /),
  );
});

describe("on GitHub's merge queue, which shows in no label (issue 166)", () => {
  onGitHubQueue();

  test('a pull request in the queue is left alone; one the queue does not hold is reopened for or raised', () => {
    for (const queueEntry of ['queued', 'checking']) {
      const closed = setup({ queueEntry });
      expect(closed.pass()).toBe(true);
      expect(closed.writes()).toEqual([]);
      const open = setup({ issueState: 'open', queueEntry });
      open.pass(0);
      open.pass(ORPHANED_QUIET_MS / 60_000 + 1);
      expect([...open.raised().keys()]).toEqual([]);
    }
    // A label says nothing of GitHub's queue.
    for (const options of [{ queueEntry: 'none' }, { labels: ['queued'] }]) {
      const closed = setup(options);
      expect(closed.pass()).toBe(true);
      expect(closed.writes()).toHaveLength(2);
      const open = setup({ issueState: 'open', ...options });
      open.pass(0);
      open.pass(ORPHANED_QUIET_MS / 60_000 + 1);
      expect([...open.raised().keys()]).toEqual(['esc:orphaned-red:9798']);
    }
  });
});

const builderId = '3c7d9fd3-1111-42c7-9efb-a6b10827ca31';
function holdFixture(
  options: {
    read?: string;
    afterRead?: () => void;
    lostResponse?: boolean;
    label?: string;
  } = {},
) {
  const label = options.label ?? 'hold';
  const t = setup({ issueState: 'open' });
  writeFileSync(
    rosterPath(t.paths.root),
    `## Roster\n\n| Role | Agent ID |\n| --- | --- |\n| Lead | ${OWNER} |\n| ${ROW.platform} | ${builderId} |\n`,
  );
  const labels = new Set<string>();
  const messages: string[] = [];

  let offline = false;
  const runner: Runner = (command, args) => {
    expect(command).toBe('gh');
    const ok = (body: unknown) => ({
      code: 0,
      stdout: JSON.stringify(body),
      stderr: '',
    });
    const number = args.some((arg) => arg.includes('/9799')) ? '9799' : '9798';
    const endpoint = `repos/${PRODUCT.repo}/issues/${number}/labels`;
    if (args.includes(`repos/${PRODUCT.repo}/pulls/${number}`)) {
      options.afterRead?.();
      if (options.read !== undefined)
        return {
          code: options.read === 'offline' ? 1 : 0,
          stdout: options.read,
          stderr: '',
        };
      return ok({
        state: 'open',
        draft: true,
        labels: [...labels].map((name) => ({ name })),
      });
    }
    if (offline) return { code: 1, stdout: '', stderr: 'offline' };
    if (
      args.includes('POST') &&
      args.includes(endpoint) &&
      args.includes(`labels[]=${label}`)
    )
      labels.add(label);
    else if (
      args.includes('DELETE') &&
      args.includes(endpoint + '/' + encodeURIComponent(label))
    )
      labels.delete(label);
    else throw new Error('unexpected label request');
    return options.lostResponse
      ? { code: 1, stdout: '', stderr: 'timeout' }
      : ok([]);
  };
  const command = (
    verb: string,
    role = 'lead',
    id = OWNER,
    number = '9798',
  ) => {
    messages.length = 0;
    return task(
      [verb, number, ...(verb === 'blocked' ? ['Waiting for a decision'] : [])],
      {
        paths: t.paths,
        runner,
        now: () => new Date(T0),
        env: { FACTORY_AGENT_ROLE: role, CREWMILL_SESSION_ID: id },
        out: (line) => messages.push(line),
        err: (line) => messages.push(line),
      },
    );
  };
  const pull = () => current(t.paths).subjects['pr:9798']!;
  return {
    ...t,
    labels,
    command,
    pull,
    messages,
    offline: (value: boolean) => {
      offline = value;
    },
  };
}

test('a command hold pauses the mover, merge and orphan escalation until release', () => {
  const t = holdFixture();
  const observe = (held: boolean) => {
    const labels = [...t.labels];
    appendLines(t.paths, [t.event('pr:9798', { fields: { labels } })]);
    expect(
      deriveState(t.pull(), {
        pending: new Set(),
        checks: undefined,
        told: false,
      }).state === 'held',
    ).toBe(held);
    const problem = pullProblem(
      { ...FACTORY, repo: PRODUCT.repo },
      {
        number: 9798,
        base: { ref: FACTORY.base },
        head: { sha: HEAD, repo: { full_name: PRODUCT.repo } },
        draft: false,
        labels: labels.map((name) => ({ name })),
      },
    );
    expect(problem).toBe(held ? 'it has the hold label' : null);
  };
  expect(t.command('blocked')).toBe(0);
  observe(true);
  t.pass(0);
  t.pass(65);
  expect([...t.raised().keys()]).toEqual([]);
  expect(t.command('unblock')).toBe(0);
  observe(false);
  t.pass(66);
  t.pass(132);
  expect([...t.raised().keys()]).toEqual(['esc:orphaned-red:9798']);
});

test('builder and stale lead blocks keep deadlines running, and a current lead can adopt the block', () => {
  const t = holdFixture();
  for (const role of ['platform', 'lead']) {
    expect(t.command('blocked', role, builderId)).toBe(0);
    expect(t.pull().state).toBe('blocked');
    expect(t.labels.size).toBe(0);
    expect(t.messages).toContainEqual(
      expect.stringContaining('deadlines continue'),
    );
  }
  expect(t.command('blocked')).toBe(0);
  expect(t.labels.has('hold')).toBe(true);
  expect(t.command('blocked')).toBe(0);
  expect(t.command('unblock')).toBe(0);
  expect(t.labels.size).toBe(0);
  expect(t.pull().state).toBe('draft');
});

test('a stale lead can restore workflow state but only the live lead can release the label', () => {
  const t = holdFixture();
  expect(t.command('blocked')).toBe(0);
  expect(t.command('unblock', 'lead', builderId)).toBe(0);
  expect(t.messages).toContain('No pull request labels changed.');
  expect(t.labels.has('hold')).toBe(true);
  expect(t.command('unblock')).toBe(0);
  expect(t.labels.size).toBe(0);
  expect(t.pull().state).toBe('draft');
});

test('a manual hold survives unblock', () => {
  const t = holdFixture();
  t.labels.add('hold');
  expect(t.command('blocked')).toBe(0);
  expect(t.command('unblock')).toBe(0);
  expect(t.labels.has('hold')).toBe(true);
});

test('failed label writes leave the previous state for retry in both directions', () => {
  const t = holdFixture();
  t.offline(true);
  expect(t.command('blocked')).toBe(1);
  expect(t.messages.at(-1)).toContain('hold');
  expect(t.pull().state).toBe('draft');
  t.offline(false);
  expect(t.command('blocked')).toBe(0);
  t.offline(true);
  expect(t.command('unblock')).toBe(1);
  expect(t.pull().state).toBe('blocked');
  t.offline(false);
  expect(t.command('unblock')).toBe(0);
  expect(t.labels.size).toBe(0);
});

test('a lead can release a pull request held before its first collection', () => {
  const t = holdFixture();
  expect(t.command('blocked', 'lead', OWNER, '9799')).toBe(0);
  expect(t.labels.has('hold')).toBe(true);
  expect(t.command('unblock', 'lead', OWNER, '9799')).toBe(0);
  expect(t.labels.size).toBe(0);
  expect(current(t.paths).subjects['pr:9799']?.state).toBe('draft');
});

test.each([
  'offline',
  '{',
  'null',
  '{"state":"open","labels":[{}]}',
  '{"state":"open","labels":"hold"}',
  '{"state":"open","labels":[],"draft":"true"}',
  '{"state":"closed","labels":[],"draft":false}',
])('refuses a missing, malformed or closed pull before writing: %s', (read) => {
  const t = holdFixture({ read });
  expect(t.command('blocked', 'lead', OWNER, '9799')).toBe(1);
  expect(t.labels.size).toBe(0);
  expect(current(t.paths).subjects['pr:9799']).toBeUndefined();
});

test('a lead rotation during the read cancels the write', () => {
  const t = holdFixture({
    afterRead: () => writeFileSync(rosterPath(t.paths.root), ''),
  });
  expect(t.command('blocked')).toBe(1);
  expect(t.labels.size).toBe(0);
  expect(t.pull().state).toBe('draft');
});

test('a lost response after the write still records ownership and release', () => {
  const t = holdFixture({ lostResponse: true });
  expect(t.command('blocked')).toBe(0);
  expect(t.pull().fields.task_hold_label).toBe('hold');
  expect(t.labels.has('hold')).toBe(true);
  expect(t.command('unblock')).toBe(0);
  expect(t.labels.size).toBe(0);
  expect(t.pull().fields.task_hold_label).toBeUndefined();
});

test('the configured label applies to a shared repository even when its spelling differs', () => {
  const original = { repo: FACTORY.repo, holdLabel: FACTORY.holdLabel };
  try {
    FACTORY.repo = PRODUCT.repo.toUpperCase();
    FACTORY.holdLabel = 'pause/merge';
    const t = holdFixture({ label: FACTORY.holdLabel });
    expect(t.command('blocked')).toBe(0);
    expect(t.labels.has('pause/merge')).toBe(true);
    expect(t.command('unblock')).toBe(0);
    expect(t.labels.size).toBe(0);
  } finally {
    Object.assign(FACTORY, original);
  }
});

test('a ledger value cannot direct label writes to another label', () => {
  const t = holdFixture();
  t.labels.add('approved');
  appendLines(t.paths, [
    t.event('pr:9798', {
      by: 'lead:db9944b3',
      fields: { task_hold_label: 'approved' },
    }),
  ]);
  expect(t.command('blocked')).toBe(0);
  expect(t.labels.has('hold')).toBe(true);
  expect(t.command('unblock')).toBe(0);
  expect([...t.labels]).toEqual(['approved']);
});

test('a builder cannot claim a manual label for deletion by a later lead release', () => {
  const t = holdFixture();
  t.labels.add('hold');
  expect(t.command('blocked', 'platform', builderId)).toBe(0);
  appendLines(t.paths, [
    t.event('pr:9798', {
      by: 'platform:' + builderId.slice(0, 8),
      fields: { task_hold_label: 'hold' },
    }),
  ]);
  expect(t.pull().fields.task_hold_label).toBeUndefined();
  expect(t.command('unblock')).toBe(0);
  expect(t.labels.has('hold')).toBe(true);
});
