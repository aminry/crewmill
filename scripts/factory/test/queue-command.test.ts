import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT } from '../project.ts';
import { queueCommand, watchQueueCommands } from '../queue-command.ts';
import type { QueueGate } from '../queue-gate.ts';
import type { Runner } from '../runner.ts';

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
      expect(gate).toHaveBeenLastCalledWith(PR, HEAD, 'builder/issue');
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
});
