import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { PRODUCT } from '../project.ts';
import { factoryPaths } from '../log.ts';
import { submitQueueCommand } from '../queue-command.ts';
import { checkoutGit } from '../project-bootstrap.ts';
import { realRunner, type Runner } from '../runner.ts';
import { refreshWorkflows } from '../workflow-refresh.ts';
import { isRefreshClosure } from '../workflow-refresh-state.ts';

const workflow = '.github/workflows/draft-checks.yml';
const elapsed = '2026-12-15T08:00:00Z';
const owner = '<!-- factory-owner-role: design -->';

function fixture() {
  const root = testTempDir('workflow-refresh-');
  const checkout = join(root, 'product');
  const scratch = join(root, 'scratch');
  mkdirSync(join(checkout, '.github/workflows'), { recursive: true });
  const git = (...args: string[]) => checkoutGit(checkout, ...args).trim();
  const put = (path: string, data: string) =>
    writeFileSync(join(checkout, path), data);
  const commit = (message: string) => {
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', PRODUCT.base);
  git('config', 'user.name', 'Factory test');
  git('config', 'user.email', 'factory@example.test');
  git('config', 'commit.gpgsign', 'false');
  put(workflow, 'name: Draft checks\non: [pull_request]\n');
  put('conflict.txt', 'common\n');
  const oldBase = commit('old workflow');

  git('switch', '-qc', 'clean');
  put('clean.txt', 'clean\n');
  const clean = commit('clean PR');
  git('switch', '-qc', 'conflict', oldBase);
  put('conflict.txt', 'PR\n');
  const conflict = commit('conflicting PR');
  git('switch', '-q', PRODUCT.base);

  const land = (path = workflow) => {
    put(path, 'name: Updated checks\non: [pull_request]\n');
    put('conflict.txt', 'base\n');
    return commit('land updated workflow');
  };

  const pulls = [clean, conflict].map((sha, i) => ({
    number: i + 1,
    state: 'open',
    body: owner,
    merged: false,
    closed_at: null as string | null,
    // GitHub reports a mergeable test merge built with oldBase even for #2.
    mergeable: true,
    merge_commit_sha: (i + 1).toString().repeat(40),
    base: { ref: PRODUCT.base, repo: { full_name: PRODUCT.repo } },
    head: {
      sha,
      ref: `design/branch-${i + 1}`,
      repo: { full_name: PRODUCT.repo },
    },
    labels: [] as { name: string }[],
  }));
  const mergeBases = new Map(pulls.map((pull) => [pull.number, oldBase]));
  const writes: [number, string][] = [];
  const notices: string[] = [];
  let refuseReopen = false;
  let loseClose = false;
  let closeActor = 42;
  let remoteBase: string | undefined;
  let afterMerge: () => void = () => undefined;
  let apiCalls = 0;
  let onClose: (pull: (typeof pulls)[number]) => void = () => undefined;
  const answer = (body: unknown) => ({
    code: 0,
    stdout: JSON.stringify(body),
    stderr: '',
  });
  const run: Runner = (cmd, args, options) => {
    if (cmd === 'git') {
      const result = realRunner(cmd, args, options);
      if (args.includes('merge-tree')) afterMerge();
      return result;
    }
    apiCalls++;
    const path = args[1]!;
    if (path === 'user') return answer({ id: 42 });
    if (path === 'graphql') {
      return answer({
        data: {
          repository: {
            pullRequest: {
              timelineItems: {
                nodes: [
                  {
                    __typename: 'ClosedEvent',
                    createdAt: pulls[0]!.closed_at,
                    actor: { __typename: 'User', databaseId: closeActor },
                  },
                ],
              },
            },
          },
        },
      });
    }
    if (path === 'rate_limit') return answer({ resources: {} });
    if (path.startsWith(`repos/${PRODUCT.repo}/pulls?`))
      return answer(pulls.filter((pull) => pull.state === 'open'));
    if (path === `repos/${PRODUCT.repo}/git/ref/heads/${PRODUCT.base}`)
      return answer({
        object: { sha: remoteBase ?? git('rev-parse', 'HEAD') },
      });
    if (path.startsWith(`repos/${PRODUCT.repo}/git/commits/`)) {
      const pull = pulls.find(({ merge_commit_sha }) =>
        path.endsWith(merge_commit_sha),
      )!;
      return answer({
        parents: [{ sha: mergeBases.get(pull.number) }, { sha: pull.head.sha }],
      });
    }

    const pull = pulls.find(
      ({ number }) => path === `repos/${PRODUCT.repo}/pulls/${number}`,
    );
    if (!pull) throw new Error(`unexpected API request: ${path}`);
    if (args.includes('PATCH')) {
      const state = args.includes('state=closed') ? 'closed' : 'open';
      writes.push([pull.number, state]);
      if (state === 'open' && refuseReopen)
        return { code: 1, stdout: '', stderr: 'unavailable' };
      pull.state = state;
      pull.closed_at = state === 'closed' ? elapsed : null;
      if (state === 'closed') {
        onClose(pull);
        if (loseClose) return { code: 1, stdout: '', stderr: 'response lost' };
      }
    }
    return answer(pull);
  };
  const tick = () =>
    refreshWorkflows({
      root,
      checkout,
      scratch,
      base: git('rev-parse', 'HEAD'),
      run,
      now: () => new Date(elapsed),
      notify: (_pull, message) => {
        notices.push(message);
        return true;
      },
      out: () => undefined,
    });
  return {
    tick,
    land,
    root,
    pulls,
    writes,
    notices,
    git,
    put,
    commit,
    atClose: (fn: typeof onClose) => {
      onClose = fn;
    },
    mergeBases,
    afterMerge: (fn: typeof afterMerge) => {
      afterMerge = fn;
    },
    overrideRemoteBase: (base: string) => {
      remoteBase = base;
    },
    closeActor: (actor: number) => {
      closeActor = actor;
    },
    loseClose: () => {
      loseClose = true;
    },
    apiCalls: () => apiCalls,
    failReopen: (fail: boolean) => {
      refuseReopen = fail;
    },
  };
}

test('a landed PR workflow refreshes clean stale merges and tells conflicting owners', () => {
  const { tick, land, root, pulls, writes, notices, atClose } = fixture();
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
  const heads = pulls.map((pull) => pull.head.sha);
  atClose((pull) => {
    expect(isRefreshClosure(root, pull)).toBe(true);
    expect(isRefreshClosure(root, { ...pull, number: 2 })).toBe(false);
  });

  land();
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
  expect(pulls.map((pull) => [pull.state, pull.head.sha])).toEqual(
    heads.map((head) => ['open', head]),
  );
  expect(notices).toEqual([
    expect.stringMatching(/reopened.*#1.*Draft checks/),
    expect.stringMatching(/#2.*conflicts/),
  ]);
});

test('a failed reopen preserves the claim guard and retries only reopening', () => {
  const { tick, land, root, pulls, writes, notices, failReopen } = fixture();
  expect(tick()).toBe(true);
  land();
  failReopen(true);
  expect(tick()).toBe(false);
  const closed = { ...pulls[0]! };
  expect(closed.state).toBe('closed');
  expect(isRefreshClosure(root, closed)).toBe(true);
  expect(isRefreshClosure(root, { ...closed, merged: true })).toBe(false);
  failReopen(false);
  expect(tick()).toBe(true);
  expect(writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
    [1, 'open'],
  ]);
  expect(isRefreshClosure(root, closed)).toBe(true);
  expect(
    isRefreshClosure(root, { ...closed, closed_at: '2026-12-15T08:01:00Z' }),
  ).toBe(false);
  expect(notices.filter((notice) => notice.includes('#1'))).toHaveLength(1);
});

test('a non-PR workflow landing leaves open pull requests alone', () => {
  const { tick, commit, put, writes, notices } = fixture();
  expect(tick()).toBe(true);
  put('.github/workflows/push.yml', 'name: Push\non: [push]\n');
  commit('push workflow change');
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
  expect(notices).toEqual([]);
});

test('current workflows and the merge queue are left alone', () => {
  const { tick, land, pulls, mergeBases, writes, notices } = fixture();
  expect(tick()).toBe(true);
  mergeBases.set(1, land());
  pulls[1]!.labels.push({ name: 'queued' });
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
  expect(notices).toEqual([]);

  pulls[1]!.labels = [];
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
  expect(notices).toEqual([expect.stringMatching(/#2.*conflicts/)]);
});

test('a PR opened between a workflow landing and revert still gets refreshed', () => {
  const { tick, land, commit, put, mergeBases, writes } = fixture();
  expect(tick()).toBe(true);
  mergeBases.set(1, land());
  put(workflow, 'name: Draft checks\non: [pull_request]\n');
  commit('revert workflow change');
  expect(tick()).toBe(true);
  expect(writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});

test.each(['clock skew', 'concurrent push'] as const)(
  'a confirmed close reopens and preserves the claim with %s',
  (race) => {
    const { tick, land, root, atClose, writes, notices } = fixture();
    expect(tick()).toBe(true);
    atClose((pull) => {
      if (race === 'clock skew') pull.closed_at = '2026-12-15T07:59:59Z';
      else pull.head.sha = 'f'.repeat(40);
      expect(isRefreshClosure(root, pull)).toBe(true);
    });
    land();
    expect(tick()).toBe(true);
    expect(writes).toEqual([
      [1, 'closed'],
      [1, 'open'],
    ]);
    expect(notices[0]).toMatch(/reopened.*#1/);
  },
);

test.each([42, 99])(
  'lost close receipt checks GitHub’s close actor %i',
  (actor) => {
    const { tick, land, root, pulls, atClose, closeActor, loseClose, writes } =
      fixture();
    expect(tick()).toBe(true);
    atClose((pull) => {
      pull.head.sha = 'f'.repeat(40);
      pull.closed_at = '2026-12-15T07:59:59Z';
    });
    closeActor(actor);
    loseClose();
    land();
    expect(tick()).toBe(false);
    expect(isRefreshClosure(root, pulls[0]!)).toBe(true);
    expect(tick()).toBe(true);
    expect(writes).toEqual(
      actor === 42
        ? [
            [1, 'closed'],
            [1, 'open'],
          ]
        : [[1, 'closed']],
    );
    expect(pulls[0]!.state).toBe(actor === 42 ? 'open' : 'closed');
  },
);

test('a pending factory queue request for the head defers refresh', () => {
  const { tick, land, root, pulls, writes, notices } = fixture();
  expect(tick()).toBe(true);
  land();
  const file = join(root, 'queue-commands.json');
  writeFileSync(
    file,
    JSON.stringify([
      {
        number: 1,
        head: pulls[0]!.head.sha,
        command: 'queue',
        id: 123,
        at: Date.parse(elapsed),
      },
    ]),
  );
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
  expect(notices).toEqual([expect.stringMatching(/#2.*conflicts/)]);
  writeFileSync(file, '[]');
  expect(tick()).toBe(true);
  expect(writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});

test.each(['fork', 'queue draft', 'integration base'] as const)(
  'leaves a %s alone',
  (kind) => {
    const { tick, land, pulls, writes } = fixture();
    expect(tick()).toBe(true);
    const first = pulls[0]!;
    if (kind === 'fork') first.head.repo.full_name = 'someone/fork';
    if (kind === 'queue draft')
      first.head.ref = PRODUCT.mergeQueue.branchPrefix + 'test';
    if (kind === 'integration base') first.base.ref = 'integration';
    land();
    expect(tick()).toBe(true);
    expect(writes).toEqual([]);
  },
);

test('requires Draft checks to subscribe to reopened, including work already deferred', () => {
  const { tick, land, pulls, put, commit, writes } = fixture();
  expect(tick()).toBe(true);
  pulls[0]!.labels = [{ name: 'queued' }];
  land();
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);

  put(
    workflow,
    'name: Draft checks\non:\n  pull_request:\n    types: [opened, synchronize]\n',
  );
  commit('disable reopened');
  pulls[0]!.labels = [];
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
});

test.each(['head', 'merge', 'queue', 'base'] as const)(
  'does not close if the %s changes during the merge check',
  (changed) => {
    const {
      tick,
      land,
      pulls,
      writes,
      notices,
      afterMerge,
      overrideRemoteBase,
    } = fixture();
    expect(tick()).toBe(true);
    land();
    afterMerge(() => {
      const first = pulls[0]!;
      if (changed === 'head') first.head.sha = 'f'.repeat(40);
      if (changed === 'merge') first.merge_commit_sha = 'f'.repeat(40);
      if (changed === 'queue') first.labels.push({ name: 'queued' });
      if (changed === 'base') overrideRemoteBase('f'.repeat(40));
    });
    expect(tick()).toBe(true);
    expect(writes).toEqual([]);
    expect(notices.some((notice) => notice.includes('#1'))).toBe(false);
  },
);

test.each([
  { base: 'invalid' },
  { work: [{ number: '../user', workflows: [workflow] }] },
  { work: [{ number: 1, workflows: ['README.md'] }] },
  { work: [{ number: 1, workflows: [workflow], close: { requestedAt: -1 } }] },
  { work: [{ number: 1, workflows: [workflow], notice: { kind: 'other' } }] },
  {
    closed: {
      1: { head: 'f'.repeat(40), requestedAt: 0, closedAt: 'no date' },
    },
  },
])('rejects malformed refresh state before calling GitHub (%j)', (invalid) => {
  const { tick, root, git, apiCalls } = fixture();
  writeFileSync(
    join(root, 'workflow-refresh.json'),
    JSON.stringify({
      base: git('rev-parse', 'HEAD'),
      work: [],
      closed: {},
      ...invalid,
    }),
  );
  expect(tick()).toBe(false);
  expect(apiCalls()).toBe(0);
});

test('the refresh reserves the PR without holding the queue mutex during GitHub writes', () => {
  const { tick, land, root, atClose, writes } = fixture();
  expect(tick()).toBe(true);
  atClose((pull) => {
    const paths = factoryPaths({ FACTORY_HOME: root });
    const run: Runner = () => {
      throw new Error('unexpected GitHub queue write');
    };
    expect(() =>
      submitQueueCommand({ paths, run }, pull.number, pull.head.sha, 'queue'),
    ).toThrow(/being reopened/);
  });
  land();
  expect(tick()).toBe(true);
  expect(writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});
