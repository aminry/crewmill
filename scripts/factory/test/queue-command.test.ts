import { writeRefreshState } from '../workflow-refresh-state.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT } from '../project.ts';
import {
  queueCommand,
  submitQueueCommand,
  watchQueueCommands,
} from '../queue-command.ts';
import type { QueueGate } from '../queue-gate.ts';
import type { Runner } from '../runner.ts';
import { observeLandings } from '../base-recheck.ts';
import { baseHistory, recheckSettings } from './base-recheck-fixture.ts';

// PR #3814: the prose command (7630754696) was ignored; the bare command
// (7632463505) got a Mergify reaction and a queue status linking to it.
const PR = 3814;
const HEAD = 'a'.repeat(40);
const PROSE = 7630754696;
const BARE = 7632463505;
const AT = '2026-12-11T19:42:07Z';
const issue = `repos/${PRODUCT.repo}/issues/${PR}`;
const original = `repos/${PRODUCT.repo}/issues/comments/${BARE}`;
const reaction = { user: { login: PRODUCT.mergeQueue.bot }, content: '+1' };
const reply = {
  id: 7632467121,
  user: reaction.user,
  body: `triggered by the [queue command](https://github.com/${PRODUCT.repo}/pull/${PR}#issuecomment-${BARE})`,
};
const reviewer = { login: 'builder' };
const ok = (data: unknown) => ({
  code: 0,
  stdout: JSON.stringify(data),
  stderr: '',
});
const unavailable = { code: 1, stdout: '', stderr: 'unavailable' };

function fixture() {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-ack-') });
  const world = {
    comments: [
      {
        id: PROSE,
        user: reviewer,
        body: 'The runner was reclaimed.\n@mergifyio requeue',
      },
    ],
    posts: [] as string[],
    pull: {
      number: PR,
      state: 'open',
      draft: false,
      body: '<!-- factory-owner-role: realtime -->',
      labels: [] as { name: string }[],
      base: { ref: PRODUCT.base },
      head: {
        sha: HEAD,
        ref: 'builder/issue',
        repo: { full_name: PRODUCT.repo },
      },
    },
    reactions: [] as (typeof reaction)[],
    coreRemaining: 5_000,
    noGitHub: false,
    loseRetryReply: false,
    failNotice: '',
    /** The issues GitHub closes when the pull request lands. */
    closing: [] as number[],
    /** The pull request's issue events GitHub lists (`base_ref_changed`). */
    events: [] as { event: string; created_at: string }[],
    committed: '2026-12-11T18:00:00Z',
  };
  let nextId = BARE;
  const run = vi.fn<Runner>((command, args) => {
    expect(command).toBe('gh');
    if (world.noGitHub) return unavailable;
    const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? args[1];
    if (endpoint === 'rate_limit')
      return ok({
        resources: { core: { remaining: world.coreRemaining, limit: 5_000 } },
      });
    if (endpoint === `repos/${PRODUCT.repo}/pulls/${PR}`) return ok(world.pull);
    if (args[1] === 'graphql')
      return ok({
        data: {
          repository: {
            [`p${PR}`]: {
              mergeable: 'MERGEABLE',
              closingIssuesReferences: {
                totalCount: world.closing.length,
                nodes: world.closing.map((number) => ({ number })),
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: world.pull.head.sha,
                      statusCheckRollup: { contexts: { nodes: [] } },
                    },
                  },
                ],
              },
            },
          },
        },
      });
    if (endpoint === `${issue}/events?per_page=100`) return ok([world.events]);
    if (endpoint === `repos/${PRODUCT.repo}/git/commits/${HEAD}`)
      return ok({ committer: { date: world.committed } });
    if (endpoint === `${issue}/comments` && args.includes('POST')) {
      const body = args[args.indexOf('-f') + 1]!.slice('body='.length);
      world.posts.push(body);
      // An explanation has a different ID from the incident's command.
      const id = body.startsWith('@mergifyio ') ? nextId++ : BARE - 1;
      world.comments.push({ id, body, user: reviewer });
      return id > BARE && world.loseRetryReply
        ? unavailable
        : ok({ id, created_at: AT });
    }
    if (endpoint?.startsWith(`${issue}/comments?`)) return ok([world.comments]);
    if (endpoint?.startsWith(`${original}/reactions?`))
      return ok([world.reactions]);
    throw new Error(`Unexpected request ${args.join(' ')}`);
  });
  const out = vi.fn<(line: string) => void>();
  const err = vi.fn<(line: string) => void>();
  const notify = vi.fn<(role: string, message: string) => boolean>(
    (role) => role !== world.failNotice,
  );
  const command = (
    verb: 'queue' | 'requeue',
    args = [String(PR)],
    gate?: QueueGate,
  ) => queueCommand(verb, args, { paths, run, out, err, gate });
  const check = (elapsed = 300_000, write = true) =>
    watchQueueCommands({
      paths,
      run,
      now: new Date(Date.parse(AT) + elapsed),
      write,
      owner: () => null,
      notify,
      out,
    });
  return { command, check, world, paths, run, notify, err };
}

describe('queue command and acknowledgement watch', () => {
  test('an escalated refresh explains when the queue hold ends', () => {
    const { paths, command, world, err } = fixture();
    writeRefreshState(paths.root, {
      work: [],
      closed: {},
      verify: { [PR]: { head: HEAD, at: Date.now(), escalated: true } },
    });
    expect(command('queue')).toBe(1);
    expect(err).toHaveBeenCalledWith(
      expect.stringMatching(
        /escalated.*Pre-queue checks.*push.*closure.*24 hours/,
      ),
    );
    expect(world.posts).toEqual([]);
  });

  test('the final locked read refuses both writers before reserving or posting', () => {
    const { paths, run, world } = fixture();
    const reserve = vi.fn(() => true);
    writeRefreshState(paths.root, {
      work: [],
      closed: {},
      verify: { [PR]: { head: HEAD, at: Date.now() } },
    });
    expect(() => submitQueueCommand({ paths, run }, PR, HEAD, 'queue')).toThrow(
      /Pre-queue checks/,
    );
    expect(
      submitQueueCommand({ paths, run }, PR, HEAD, 'requeue', 'Retry', {
        notifyOwner: false,
        reserve,
      }),
    ).toBeNull();
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(world.posts).toEqual([]);
  });

  test.each(['queue', 'requeue'] as const)(
    '%s explains the refresh hold',
    (verb) => {
      const { paths, command, world, err } = fixture();
      writeRefreshState(paths.root, {
        work: [],
        closed: {},
        verify: { [PR]: { head: HEAD, at: Date.now() } },
      });
      expect(command(verb)).toBe(1);
      expect(err).toHaveBeenCalledWith(
        expect.stringContaining('Pre-queue checks after the workflow refresh'),
      );
      expect(world.posts).toEqual([]);
    },
  );

  test.each(['queue', 'requeue'] as const)(
    '%s posts a bare command and leaves the explanation in its own comment',
    (verb) => {
      const { command, world } = fixture();
      expect(
        command(verb, [String(PR), '--reason', 'CI lost its runner.']),
      ).toBe(0);
      expect(world.posts).toEqual([
        'CI lost its runner.',
        `@mergifyio ${verb}`,
      ]);
    },
  );

  test.each(['queue', 'requeue'] as const)(
    '%s posts nothing until the queue gate passes the head',
    (verb) => {
      const { command, world, err } = fixture();
      const gate = vi.fn<QueueGate>(() => ({ state: 'pending', runs: [] }));
      expect(command(verb, [String(PR)], gate)).toBe(1);
      expect(gate).toHaveBeenLastCalledWith(
        PR,
        HEAD,
        'builder/issue',
        false,
        PRODUCT.base,
      );
      gate.mockReturnValue({ state: 'failed', runs: [41] });
      expect(command(verb, [String(PR)], gate)).toBe(1);
      expect(err).toHaveBeenLastCalledWith(
        expect.stringContaining(
          `https://github.com/${PRODUCT.repo}/actions/runs/41`,
        ),
      );
      expect(world.posts).toEqual([]);
      gate.mockReturnValue({ state: 'passed', runs: [] });
      expect(command(verb, [String(PR)], gate)).toBe(0);
      expect(world.posts).toEqual([`@mergifyio ${verb}`]);
    },
  );

  test.each([
    ['capacity', undefined, '(waiting on capacity)'],
    ['running', undefined, '(running proofs)'],
    ['fault', undefined, '(gate fault)'],
    ['fault', 'no-online-runner', '(gate fault: no-online-runner)'],
  ] as const)(
    'queue reports when a pending gate is waiting on %s (%s)',
    (waiting, reason, detail) => {
      const { command, err } = fixture();
      const gate = vi.fn<QueueGate>(() => ({
        state: 'pending',
        runs: [],
        waiting,
        ...(reason ? { reason } : {}),
      }));
      expect(command('queue', [String(PR)], gate)).toBe(1);
      expect(err).toHaveBeenLastCalledWith(expect.stringContaining(detail));
    },
  );

  test('posts nothing when the gate cannot run', () => {
    const { command, world, err } = fixture();
    const gate = vi.fn<QueueGate>(() => {
      throw new Error('no network');
    });
    expect(command('queue', [String(PR)], gate)).toBe(1);
    expect(err).toHaveBeenLastCalledWith(
      expect.stringContaining('could not run, so nothing was posted'),
    );
    expect(world.posts).toEqual([]);
  });

  test('posts nothing when the head changes while the gate runs', () => {
    const { command, world, err } = fixture();
    const gate = vi.fn<QueueGate>(() => {
      world.pull.head.sha = 'b'.repeat(40);
      return { state: 'passed', runs: [] };
    });
    expect(command('queue', [String(PR)], gate)).toBe(1);
    expect(err).toHaveBeenLastCalledWith(
      expect.stringContaining('changed while the queue gate ran'),
    );
    expect(world.posts).toEqual([]);
  });

  test('queues a fix into a release branch, but posts nothing if it is retargeted while the gate runs', () => {
    // Release flow (issue 505): release/N has its own Mergify queue.
    const release = fixture();
    release.world.pull.base = { ref: 'release/25' };
    expect(release.command('queue')).toBe(0);
    expect(release.world.posts).toEqual(['@mergifyio queue']);
    const gated = fixture();
    gated.world.pull.base = { ref: 'release/25' };
    const passes = vi.fn<QueueGate>(() => ({ state: 'passed', runs: [] }));
    expect(gated.command('queue', [String(PR)], passes)).toBe(0);
    expect(passes).toHaveBeenCalledExactlyOnceWith(
      PR,
      HEAD,
      'builder/issue',
      false,
      'release/25',
    );
    const moved = fixture();
    moved.world.pull.base = { ref: 'release/25' };
    const gate = vi.fn<QueueGate>(() => {
      moved.world.pull.base = { ref: PRODUCT.base };
      return { state: 'passed', runs: [] };
    });
    expect(moved.command('queue', [String(PR)], gate)).toBe(1);
    expect(moved.err).toHaveBeenLastCalledWith(
      expect.stringContaining('changed while the queue gate ran'),
    );
    expect(moved.world.posts).toEqual([]);
    const other = fixture();
    other.world.pull.base = { ref: 'feature/x' };
    expect(other.command('queue')).toBe(1);
    expect(other.err).toHaveBeenLastCalledWith(
      expect.stringContaining('or a release branch'),
    );
  });

  test.each(['release/25', PRODUCT.base])(
    'refuses a pull request retargeted onto %s after its head was made, before the gate runs',
    (base) => {
      const moved = fixture();
      moved.world.pull.base = { ref: base };
      moved.world.events = [
        { event: 'base_ref_changed', created_at: '2026-12-11T18:30:00Z' },
      ];
      const gate = vi.fn<QueueGate>(() => ({ state: 'passed', runs: [] }));
      expect(moved.command('queue', [String(PR)], gate)).toBe(1);
      expect(moved.err).toHaveBeenLastCalledWith(
        expect.stringContaining('its base changed at 2026-12-11T18:30:00.000Z'),
      );
      expect(gate).not.toHaveBeenCalled();
      expect(moved.world.posts).toEqual([]);
      // A retarget before the head was made leaves it queueable.
      const early = fixture();
      early.world.pull.base = { ref: base };
      early.world.events = [
        { event: 'base_ref_changed', created_at: '2026-12-11T17:30:00Z' },
      ];
      expect(early.command('queue')).toBe(0);
      expect(early.world.posts).toEqual(['@mergifyio queue']);
      // An unreadable event list posts nothing.
      const unread = fixture();
      unread.world.events = [{ event: 'base_ref_changed', created_at: 'x' }];
      expect(unread.command('queue')).toBe(1);
      expect(unread.world.posts).toEqual([]);
    },
  );

  test('refuses stray arguments and an explanation containing a bot command', () => {
    const { command, run } = fixture();
    expect(command('queue', ['0'])).toBe(2);
    expect(
      command('queue', [String(PR), '--reason', '@Mergifyio requeue']),
    ).toBe(2);
    expect(run).not.toHaveBeenCalled();
  });

  test('waits five minutes, retries once and tells the live owner and the lead', () => {
    const { command, check, world, run, notify } = fixture();
    expect(command('requeue')).toBe(0);
    run.mockClear();
    expect(check(299_999)).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(check()).toBe(true);
    expect(check(600_000)).toBe(true);
    expect(world.posts).toEqual(['@mergifyio requeue', '@mergifyio requeue']);
    expect(notify.mock.calls.map(([role]) => role)).toEqual([
      'realtime',
      'lead',
    ]);
    expect(notify.mock.calls[0]?.[1]).toContain('posted one standalone retry');
  });

  test.each(['reaction', 'status'] as const)(
    'leaves an acknowledged command alone when the bot posts a %s',
    (acknowledgement) => {
      const { command, check, world, notify, run } = fixture();
      expect(command('requeue')).toBe(0);
      if (acknowledgement === 'reaction') world.reactions.push(reaction);
      else world.comments.push(reply);
      expect(check()).toBe(true);
      run.mockClear();
      expect(check(600_000)).toBe(true);
      expect(run).not.toHaveBeenCalled();
      expect(world.posts).toEqual(['@mergifyio requeue']);
      expect(notify).not.toHaveBeenCalled();
    },
  );

  test('ignores a human reaction, a copied status and a previous Mergify response', () => {
    const { command, check, world } = fixture();
    expect(command('requeue')).toBe(0);
    world.reactions.push({ ...reaction, user: reviewer });
    world.comments.push(
      { ...reply, user: { login: 'another-user' } },
      { ...reply, body: reply.body.replace(String(BARE), String(PROSE)) },
    );
    expect(check()).toBe(true);
    expect(world.posts).toEqual(['@mergifyio requeue', '@mergifyio requeue']);
  });

  test('an ambiguous retry response or a failed notice never repeats the POST', () => {
    const { command, check, world, notify } = fixture();
    expect(command('queue')).toBe(0);
    world.loseRetryReply = true;
    world.failNotice = 'lead';
    expect(check()).toBe(false);
    world.failNotice = '';
    expect(check(600_000)).toBe(true);
    expect(check(900_000)).toBe(true);
    expect(world.posts).toEqual(['@mergifyio queue', '@mergifyio queue']);
    expect(notify.mock.calls.map(([role]) => role)).toEqual([
      'realtime',
      'lead',
      'lead',
    ]);
    expect(notify.mock.calls[0]?.[1]).toContain('did not confirm');
  });

  test.each([
    ['closed', { state: 'closed' }],
    ['draft', { draft: true }],
    ['held', { labels: [{ name: 'hold' }] }],
    ['already queued', { labels: [{ name: 'queued' }] }],
    ['retargeted', { base: { ref: 'integration' } }],
    [
      'different head',
      { head: { sha: 'b'.repeat(40), repo: { full_name: PRODUCT.repo } } },
    ],
    [
      'foreign head',
      { head: { sha: HEAD, repo: { full_name: 'fork/product' } } },
    ],
  ] as const)('withholds a retry when the PR is %s', (_label, changes) => {
    const { command, check, world, notify } = fixture();
    expect(command('queue')).toBe(0);
    Object.assign(world.pull, changes);
    expect(check()).toBe(true);
    expect(world.posts).toEqual(['@mergifyio queue']);
    expect(notify).not.toHaveBeenCalled();
  });

  test('a later dequeue by the original commenter cancels the retry', () => {
    const { command, check, world } = fixture();
    expect(command('queue')).toBe(0);
    world.comments.push({
      id: BARE + 1,
      body: '@mergifyio dequeue',
      user: reviewer,
    });
    expect(check()).toBe(true);
    expect(world.posts).toEqual(['@mergifyio queue']);
  });

  test('a quiet or dry watch spends no GitHub requests', () => {
    const { command, check, paths, run, notify } = fixture();
    expect(check()).toBe(true);
    expect(existsSync(join(paths.root, 'queue-commands.json'))).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(command('queue')).toBe(0);
    run.mockClear();
    expect(check(300_000, false)).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  test('unavailable GitHub and low quota defer a retry', () => {
    const { command, check, world } = fixture();
    expect(command('queue')).toBe(0);
    world.noGitHub = true;
    expect(check()).toBe(false);
    world.noGitHub = false;
    world.coreRemaining = 1_000;
    expect(check(600_000)).toBe(true);
    expect(world.posts).toEqual(['@mergifyio queue']);
    world.coreRemaining = 5_000;
    expect(check(900_000)).toBe(true);
    expect(world.posts).toEqual(['@mergifyio queue', '@mergifyio queue']);
  });

  test('reserved requeue with notifyOwner: false checks pending rows before reserving and skips builder ack notice', () => {
    const { paths, run, world, check, notify } = fixture();
    const reserve = vi.fn(() => true);
    const id = submitQueueCommand(
      { paths, run },
      PR,
      HEAD,
      'requeue',
      'Reason comment',
      { notifyOwner: false, reserve },
    );
    expect(id).toBe(BARE);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(world.posts).toEqual(['Reason comment', '@mergifyio requeue']);

    // A second reserved request for the same head declines before calling reserve.
    const reserveAgain = vi.fn(() => true);
    expect(
      submitQueueCommand({ paths, run }, PR, HEAD, 'requeue', 'Duplicate', {
        notifyOwner: false,
        reserve: reserveAgain,
      }),
    ).toBeNull();
    expect(reserveAgain).not.toHaveBeenCalled();

    // Once Mergify acknowledges, the row clears without waking the builder.
    world.reactions.push(reaction);
    expect(check()).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  test('reserved requeue with supersedeQueueBefore supersedes an older pre-dequeue queue row but not a newer one', () => {
    const { paths, run, world } = fixture();
    expect(submitQueueCommand({ paths, run }, PR, HEAD, 'queue')).toBe(BARE);
    const queuedAt = Date.parse(AT);

    // Pre-dequeue queue row (at < supersedeQueueBefore) is superseded by requeue.
    const reserve = vi.fn(() => true);
    expect(
      submitQueueCommand({ paths, run }, PR, HEAD, 'requeue', 'Area requeue', {
        notifyOwner: false,
        supersedeQueueBefore: queuedAt + 60_000,
        reserve,
      }),
    ).toBe(BARE + 1);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(world.posts).toEqual([
      '@mergifyio queue',
      'Area requeue',
      '@mergifyio requeue',
    ]);

    // A pending requeue row still blocks another automatic requeue.
    const reserveBlocked = vi.fn(() => true);
    expect(
      submitQueueCommand({ paths, run }, PR, HEAD, 'requeue', 'Second', {
        notifyOwner: false,
        supersedeQueueBefore: queuedAt + 120_000,
        reserve: reserveBlocked,
      }),
    ).toBeNull();
    expect(reserveBlocked).not.toHaveBeenCalled();
  });
});

describe('a closing reference to a Part-of issue', () => {
  const partOf = [
    '<!-- factory-owner-role: realtime -->',
    'Part of #9685',
    'No-task: Interface-first PR; the full implementation PR will close #9685.',
  ].join('\n');

  test('crewmill queue refuses it, names the issue and posts nothing', () => {
    const { command, world, err } = fixture();
    world.pull.body = partOf;
    world.closing = [9685];
    expect(command('queue')).toBe(1);
    expect(world.posts).toEqual([]);
    expect(err).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^#\d+ at [0-9a-f]{40} is not queued: GitHub would close #9685 when this lands.*Rephrase/,
      ),
    );
  });

  test('a Fixes declaration, or no closing reference, queues as before', () => {
    const fixes = fixture();
    fixes.world.pull.body = `${partOf}\nFixes: #9685`;
    fixes.world.closing = [9685];
    expect(fixes.command('queue')).toBe(0);
    const none = fixture();
    none.world.pull.body = partOf;
    expect(none.command('queue')).toBe(0);
    expect(none.world.posts).toEqual(['@mergifyio queue']);
  });

  test('an unreadable closing reference posts nothing', () => {
    const { command, world, run, err } = fixture();
    const real = run.getMockImplementation()!;
    run.mockImplementation((cmd, args, opts) =>
      args[1] === 'graphql' ? unavailable : real(cmd, args, opts),
    );
    expect(command('queue')).toBe(1);
    expect(world.posts).toEqual([]);
    expect(err).toHaveBeenCalled();
  });
});

describe('a landing that deletes or renames source files', () => {
  const RUN = 51234567890;
  // The head's checks ran at 19:00, the move landed at 19:10.
  function moved() {
    const made = fixture();
    const history = baseHistory('2026-12-11T18:00:00Z');
    history.world.checkoutHead = HEAD;
    const checks = { created: '2026-12-11T19:00:00Z', labels: 0 };
    const run = history.wrap((command, args, options) => {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (endpoint.startsWith(`repos/${PRODUCT.repo}/pulls?state=open&head=`)) {
        expect(new URLSearchParams(endpoint.split('?')[1]).get('head')).toBe(
          `${PRODUCT.owner}:builder/issue`,
        );
        return ok([world.pull]);
      }
      if (endpoint.includes('/actions/workflows/draft-checks.yml/runs?')) {
        const event = new URLSearchParams(endpoint.split('?')[1]).get('event');
        const runs =
          event === 'pull_request'
            ? [
                {
                  id: RUN,
                  run_attempt: 1,
                  path: '.github/workflows/draft-checks.yml',
                  created_at: checks.created,
                  event: 'pull_request',
                  head_sha: HEAD,
                  head_branch: 'builder/issue',
                  head_repository: { full_name: PRODUCT.repo },
                  pull_requests: [{ number: PR }],
                  status: 'completed',
                  conclusion: 'success',
                },
              ]
            : [];
        return ok({ total_count: runs.length, workflow_runs: runs });
      }
      if (
        endpoint.endsWith(`/actions/runs/${RUN}/attempts/1/jobs?per_page=100`)
      )
        return ok({
          total_count: 3,
          jobs: [
            'Draft checks',
            'Draft criterion coverage',
            'Pre-queue checks',
          ].map((name) => ({
            id: PR,
            name,
            status: 'completed',
            conclusion: 'success',
          })),
        });
      if (endpoint === `${issue}/labels` && args.includes('POST')) {
        expect(options?.input).toBe(
          JSON.stringify({ labels: [recheckSettings.label] }),
        );
        checks.labels++;
        return ok([]);
      }
      return made.run(command, args);
    });
    const { world } = made;
    observeLandings({
      root: made.paths.root,
      run,
      settings: recheckSettings,
      now: new Date('2026-12-11T18:30:00Z'),
      out: vi.fn(),
    });
    const landed = history.land('2026-12-11T19:10:00Z', [
      history.rename('src/cart.ts', 'src/basket.ts'),
    ]);
    const command = (verb: 'queue' | 'requeue') =>
      queueCommand(verb, [String(PR)], {
        paths: made.paths,
        run,
        out: vi.fn(),
        err: made.err,
        checkRequest: recheckSettings,
        now: new Date(AT),
      });
    return { ...made, checks, command, landed, history };
  }

  test('a manual queue request cannot bypass a stale checkout with a recent result', () => {
    const { command, checks, world, history } = moved();
    checks.created = '2026-12-11T19:30:00Z';
    expect(command('queue')).toBe(1);
    expect(checks.labels).toBe(1);
    history.world.unreadableLog = true;
    expect(command('queue')).toBe(1);
    expect(world.posts).toEqual([]);
  });

  test.each(['queue', 'requeue'] as const)(
    '%s posts nothing for a head whose checks last passed before it, and asks them again once',
    (verb) => {
      const { command, world, err, checks, landed, history } = moved();
      expect(command(verb)).toBe(1);
      expect(err).toHaveBeenLastCalledWith(
        `#${PR} at ${HEAD} is not queued: its checks last passed before ${landed.slice(0, 8)} deleted or renamed source files; asked again. ${verb === 'queue' ? 'The factory queues it once they pass.' : 'Run requeue again once they pass.'}`,
      );
      expect(command(verb)).toBe(1);
      expect(checks.labels).toBe(1);
      expect(world.posts).toEqual([]);
      // They passed again on the new base.
      history.world.checkoutBase = landed;
      checks.created = '2026-12-11T19:30:00Z';
      expect(command(verb)).toBe(0);
      expect(world.posts).toEqual([`@mergifyio ${verb}`]);
    },
  );
});
