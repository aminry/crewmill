import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedOutMerge, MAX_CHECKOUT_LOGS } from '../checkout-merge.ts';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { FACTORY, G6_APPROVAL, PRODUCT } from '../project.ts';
import { compiledReviewPolicy } from '../review-policy.ts';
import { factoryPaths } from '../log.ts';
import { submitQueueCommand } from '../queue-command.ts';
import { checkoutGit } from '../project-bootstrap.ts';
import { realRunner, type Runner } from '../runner.ts';
import {
  approvedAt,
  pathPattern,
  refreshWorkflows,
  triggerRuns,
} from '../workflow-refresh.ts';
import {
  refreshQueueHold,
  isRefreshClosure,
  readRefreshState,
  writeRefreshState,
} from '../workflow-refresh-state.ts';
import {
  GITHUB_QUEUE,
  landing,
  isQueueRead,
  onGitHubQueue,
  queueAnswer,
} from './github-queue-fixture.ts';

vi.mock('../project.ts', async (original) =>
  (await import('./github-queue-fixture.ts')).withLandingQueue(
    await original(),
  ),
);

const workflow = '.github/workflows/draft-checks.yml';
const elapsed = '2026-12-15T08:00:00Z';
const owner = '<!-- factory-owner-role: design -->';

function fixture(sourceChecks = false) {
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
    changed_files: 1,
    draft: false as boolean,
  }));
  /** The PRs the factory's state shows approved at their head. */
  const approvals = new Set<number>();
  const passed = new Set<string>();
  let outcome = 'SUCCESS';
  const rollupTimeouts: (number | undefined)[] = [];
  /** The PRs revert-lane.ts finds in the fast lane, and its asks. */
  const lane = new Set<number>();
  const laneAsks: number[] = [];
  /** The PRs whose revert-lane read fails. */
  const laneUnknown = new Set<number>();
  /** Each PR's changed files, as GitHub lists them. */
  const files = new Map<
    number,
    (string | { filename: string; previous_filename: string })[]
  >([
    [1, ['clean.txt']],
    [2, ['conflict.txt']],
  ]);
  /** Draft checks runs on each head. */
  const draftRuns = new Map<
    string,
    {
      id: number;
      status: string;
      conclusion?: string;
      run_started_at?: string;
    }[]
  >();
  /** Each run's jobs, and the rerun requests GitHub received. */
  const runJobs = new Map<
    number,
    {
      id: number;
      name: string;
      status: string;
      conclusion: string | null;
      steps?: { name: string }[];
    }[]
  >();
  let truncated = false;
  const reruns: string[] = [];
  let clock = Date.parse(elapsed);
  const lines: string[] = [];
  const leads: string[] = [];
  const logLimits: (number | undefined)[] = [];
  const largeJobs = new Set<number>();
  const receipts = new Map<number, string>();
  const staleJobs = new Set<number>();
  const staleMerge = 'c'.repeat(40);
  const currentMerge = 'a'.repeat(40);
  const mergeBases = new Map(pulls.map((pull) => [pull.number, oldBase]));
  const writes: [number, string][] = [];
  const notices: string[] = [];
  let refuseReopen = false;
  let loseClose = false;
  let closeActor = 42;
  let remoteBase: string | undefined;
  let afterMerge: () => void = () => undefined;
  let onRuns: () => void = () => undefined;
  let refuseRerun = false;
  let leadLive = true;
  const pullReads = new Map<number, number>();
  let apiCalls = 0;
  let onClose: (pull: (typeof pulls)[number]) => void = () => undefined;
  /** GitHub's merge queue, by pull request number, or unreadable. */
  const queue = new Map<number, string>();
  let queueFails = false;
  let queueReads = 0;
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
    if (isQueueRead(args)) {
      queueReads++;
      return queueFails
        ? { code: 1, stdout: '', stderr: 'HTTP 502' }
        : queueAnswer(Object.fromEntries(queue));
    }
    if (
      path === 'graphql' &&
      args.some((arg) => arg.includes('p1: pullRequest'))
    ) {
      rollupTimeouts.push(options?.timeoutMs);
      if (outcome === 'unavailable')
        return { code: 1, stdout: '', stderr: 'unavailable' };
      const nodes = [...passed].map((name, i) => ({
        name,
        databaseId: i + 1,
        status: outcome === 'pending' ? 'IN_PROGRESS' : 'COMPLETED',
        conclusion: outcome,
        checkSuite: { app: { slug: 'github-actions' } },
      }));
      const commit = {
        oid: pulls[0]!.head.sha,
        statusCheckRollup: {
          contexts: { nodes, pageInfo: { hasNextPage: false } },
        },
      };
      return answer({
        data: { repository: { p1: { commits: { nodes: [{ commit }] } } } },
      });
    }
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
    if (
      path.startsWith(
        `repos/${PRODUCT.repo}/actions/workflows/draft-checks.yml/runs?`,
      )
    ) {
      const head = new URLSearchParams(path.split('?')[1]).get('head_sha')!;
      if (!head) {
        const branch = new URLSearchParams(path.split('?')[1]).get('branch');
        return answer({
          workflow_runs:
            draftRuns.get(branch!)?.map((one) => ({
              ...one,
              head_branch: branch,
              head_repository: { full_name: PRODUCT.repo },
            })) ?? [],
        });
      }
      onRuns();
      const page = Number(
        new URLSearchParams(path.split('?')[1]).get('page') ?? 1,
      );
      const runs = draftRuns.get(head) ?? [];
      return answer({
        total_count: runs.length + Number(truncated),
        workflow_runs: runs.slice((page - 1) * 20, page * 20).map((one) => ({
          ...one,
          head_sha: head,
        })),
      });
    }
    const log = /\/actions\/jobs\/(\d+)\/logs$/.exec(path);
    if (log) {
      logLimits.push(options?.maxBuffer);
      if (largeJobs.has(Number(log[1]))) {
        const line =
          elapsed + '  * [new ref]   ' + staleMerge + ' -> pull/1/merge';
        return realRunner(
          process.execPath,
          [
            '-e',
            "process.stdout.write(process.argv[1]+'\\n'+'X'.repeat(700*1024))",
            line,
          ],
          options,
        );
      }
      const text = receipts.get(Number(log[1]));
      if (text !== undefined) return { code: 0, stdout: text, stderr: '' };
      const sha = staleJobs.has(Number(log[1])) ? staleMerge : currentMerge;
      return {
        code: 0,
        stdout: elapsed + '  * [new ref]         ' + sha + ' -> pull/1/merge',
        stderr: '',
      };
    }
    const jobsOf = /\/actions\/runs\/(\d+)\/jobs\?per_page=100$/.exec(path);
    if (jobsOf) return answer({ jobs: runJobs.get(Number(jobsOf[1])) ?? [] });
    if (/\/(?:jobs\/\d+\/rerun|runs\/\d+\/rerun-failed-jobs)$/.test(path)) {
      reruns.push(path.replace(`repos/${PRODUCT.repo}/actions/`, ''));
      if (refuseRerun) return { code: 1, stdout: '', stderr: 'forbidden' };
      return answer({});
    }
    const listed = /\/pulls\/(\d+)\/files\?per_page=100&page=(\d+)$/.exec(path);
    if (listed) {
      const page = Number(listed[2]);
      return answer(
        (files.get(Number(listed[1])) ?? [])
          .slice((page - 1) * 100, page * 100)
          .map((row) => (typeof row === 'string' ? { filename: row } : row)),
      );
    }
    if (path.startsWith(`repos/${PRODUCT.repo}/pulls?`))
      return answer(pulls.filter((pull) => pull.state === 'open'));
    if (path === `repos/${PRODUCT.repo}/git/ref/heads/${PRODUCT.base}`)
      return answer({
        object: { sha: remoteBase ?? git('rev-parse', 'HEAD') },
      });
    if (path.startsWith(`repos/${PRODUCT.repo}/git/commits/`)) {
      if (path.endsWith(staleMerge))
        return answer({ parents: [{ sha: oldBase }, { sha: clean }] });
      if (path.endsWith(currentMerge))
        return answer({
          parents: [{ sha: git('rev-parse', 'HEAD') }, { sha: clean }],
        });
      const pull = pulls.find(({ merge_commit_sha }) =>
        path.endsWith(merge_commit_sha),
      )!;
      return answer({
        sha: pull.merge_commit_sha,
        parents: [{ sha: mergeBases.get(pull.number) }, { sha: pull.head.sha }],
      });
    }

    const pull = pulls.find(
      ({ number }) => path === `repos/${PRODUCT.repo}/pulls/${number}`,
    );
    if (!pull) throw new Error(`unexpected API request: ${path}`);
    if (!args.includes('PATCH'))
      pullReads.set(pull.number, (pullReads.get(pull.number) ?? 0) + 1);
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
  const tick = (enabled = sourceChecks) =>
    refreshWorkflows({
      sourceChecks: enabled,
      root,
      checkout,
      scratch,
      base: git('rev-parse', 'HEAD'),
      run,
      now: () => new Date(clock),
      notify: (_pull, message) => {
        notices.push(message);
        return true;
      },
      lead: (message) => {
        if (!leadLive) return false;
        leads.push(message);
        return true;
      },
      out: (line) => lines.push(line),
      fastLane: (number) => {
        laneAsks.push(number);
        return laneUnknown.has(number) ? undefined : lane.has(number);
      },
      approved: (number, head) =>
        approvals.has(number) &&
        pulls.some((pull) => pull.number === number && pull.head.sha === head),
    });
  return {
    tick,
    approvals,
    passed,
    rollupTimeouts,
    result: (value: string) => {
      outcome = value;
    },
    truncate: () => {
      truncated = true;
    },
    lane,
    laneAsks,
    laneUnknown,
    files,
    draftRuns,
    runJobs,
    reruns,
    lines,
    leads,
    at: (iso: string) => {
      clock = Date.parse(iso);
    },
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
    staleJobs,
    receipts,
    largeJobs,
    logLimits,
    afterMerge: (fn: typeof afterMerge) => {
      afterMerge = fn;
    },
    /** Called on every Draft checks runs read. */
    onRuns: (fn: typeof onRuns) => {
      onRuns = fn;
    },
    pullReads,
    refuseRerun: () => {
      refuseRerun = true;
    },
    leadLive: (live: boolean) => {
      leadLive = live;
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
    queue,
    queueReads: () => queueReads,
    failQueue: (fail: boolean) => {
      queueFails = fail;
    },
    failReopen: (fail: boolean) => {
      refuseReopen = fail;
    },
  };
}

test('a checkout needs a valid pull number and no fallback over explicit non-checkout steps', () => {
  const run = vi.fn(() => {
    throw new Error('unexpected log read');
  });
  expect(checkedOutMerge(run, 0, [{ id: 1 }])).toBeNull();
  expect(checkedOutMerge(run, NaN, [{ id: 1 }])).toBeNull();
  expect(
    checkedOutMerge(run, 1, [{ id: 1, steps: [{ name: 'Publish results' }] }]),
  ).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

test('checkedOutMerge reads past a base-only checkout job, returns null when none has a receipt, and enforces the log limit', () => {
  const merge = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const baseLog = `2026-12-15T08:00:00Z * [new branch] ${base} -> origin/main\n`;
  const prLog = `2026-12-15T08:00:01Z * [new ref]   ${merge} -> pull/1/merge\n`;
  const logs = new Map<number, string>([
    [10, baseLog],
    [12, prLog],
    [20, baseLog],
    [21, baseLog],
  ]);
  const readIds: number[] = [];
  const run: Runner = (_cmd, args) => {
    const id = Number(args[1]?.split('/').at(-2));
    readIds.push(id);
    return { code: 0, stdout: logs.get(id) ?? baseLog, stderr: '' };
  };
  const checkoutStep = [{ name: 'Run actions/checkout@v4' }];
  expect(
    checkedOutMerge(run, 1, [
      { id: 10, conclusion: 'success', steps: checkoutStep },
      { id: 11, conclusion: 'success', steps: [{ name: 'Publish results' }] },
      { id: 12, conclusion: 'success', steps: checkoutStep },
    ]),
  ).toBe(merge);
  expect(readIds).toEqual([10, 12]);

  readIds.length = 0;
  expect(
    checkedOutMerge(run, 1, [
      { id: 20, conclusion: 'success', steps: checkoutStep },
      { id: 21, conclusion: 'success', steps: checkoutStep },
    ]),
  ).toBeNull();
  expect(readIds).toEqual([20, 21]);

  readIds.length = 0;
  const manyJobs = Array.from({ length: MAX_CHECKOUT_LOGS + 2 }, (_, idx) => ({
    id: 100 + idx,
    conclusion: 'success',
    steps: checkoutStep,
  }));
  logs.set(100 + MAX_CHECKOUT_LOGS, prLog);
  expect(checkedOutMerge(run, 1, manyJobs)).toBeNull();
  expect(readIds).toHaveLength(MAX_CHECKOUT_LOGS);
  expect(readIds).not.toContain(100 + MAX_CHECKOUT_LOGS);
});

function requestSourceRefresh(number = 1) {
  const f = fixture(true);
  f.tick();
  const head = f.pulls[number - 1]!.head.sha;
  const commit = f.git('rev-parse', 'HEAD');
  const request = join(f.root, 'base-recheck.json');
  const refresh = Date.parse(elapsed) - 1;
  writeFileSync(
    request,
    JSON.stringify({
      base: commit,
      moved: { commit, at: 0, paths: [] },
      pulls: { [number]: { head, commit, at: refresh, refresh, staleRun: 51 } },
    }),
  );
  const ready = () => JSON.parse(readFileSync(request, 'utf8')).pulls[1].ready;
  return { ...f, landing: commit, refresh, ready, request };
}

test('disabling source requests drops pending reopen work', () => {
  const f = requestSourceRefresh();
  const head = f.pulls[0]!.head.sha;
  f.draftRuns.set(head, [{ id: 52, status: 'in_progress' }]);
  expect(f.tick()).toBe(true);
  expect(readRefreshState(f.root).work[0]?.source).toBe(true);
  f.draftRuns.clear();
  expect(f.tick(false)).toBe(true);
  expect(readRefreshState(f.root).work).toEqual([]);
  expect(f.writes).toEqual([]);
});

test('a source conflict is delivered once and retires the reopen request', () => {
  const f = requestSourceRefresh(2);
  f.put('conflict.txt', 'base\n');
  f.commit('source conflict');
  expect(f.tick()).toBe(true);
  expect(f.tick()).toBe(true);
  expect(f.notices).toEqual([expect.stringMatching(/#2.*conflicts/)]);
  expect(f.writes).toEqual([]);
  expect(JSON.parse(readFileSync(f.request, 'utf8')).pulls[2].conflict).toBe(
    true,
  );
});

test('a label-only workflow uses the same guarded reopen to rebuild its test merge', () => {
  const f = requestSourceRefresh();
  f.put(
    workflow,
    'name: Draft checks\non:\n  pull_request:\n    types: [labeled]\n',
  );
  f.commit('label-only checks');
  f.tick();
  expect(f.writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});

test('a full batch of slow parent reads cannot starve later pulls or hide their expired receipts', () => {
  const f = requestSourceRefresh();
  const started = Date.parse(elapsed) - 1000;
  const row = JSON.parse(readFileSync(f.request, 'utf8'));
  const closed: Record<
    string,
    { requestedAt: number; actor: number; head: string; closedAt: string }
  > = {};
  const clean = f.pulls[0]!;
  f.pulls.splice(0, f.pulls.length);
  for (let number = 1; number <= 7; number++) {
    f.pulls.push({
      ...clean,
      number,
      merge_commit_sha: number.toString().repeat(40),
      head: { ...clean.head, ref: 'trial/' + number },
    });
    row.pulls[number] = { ...row.pulls[1], refresh: started - 12 * 60000 };
    closed[number] = {
      head: clean.head.sha,
      requestedAt: number === 7 ? started - 11 * 60000 : started,
      actor: 1,
      closedAt: new Date(
        number === 7 ? started - 11 * 60000 : started,
      ).toISOString(),
    };
    f.mergeBases.set(number, number === 6 ? f.landing : '1'.repeat(40));
  }
  writeFileSync(f.request, JSON.stringify(row));
  writeRefreshState(f.root, { base: f.landing, closed, work: [] });
  const held = () => JSON.parse(readFileSync(f.request, 'utf8')).pulls;
  expect(f.tick()).toBe(true);
  expect(held()[7].ready).toBe(true);
  expect(held()[6].ready).toBeUndefined();
  expect(f.tick()).toBe(true);
  expect(held()[6].ready).toBe(true);
  expect(f.writes).toEqual([]);
});

test('a stale source check reuses the guarded reopen and waits for current parents before relabelling', () => {
  const f = requestSourceRefresh();
  expect(f.tick()).toBe(true);
  expect(f.writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
  expect(f.ready()).toBeUndefined();
  f.mergeBases.set(1, f.landing);
  expect(f.tick()).toBe(true);
  expect(f.ready()).toBe(true);
  expect(f.writes).toHaveLength(2);
});

test('a test merge that never settles has one reopen and a bounded wait', () => {
  const f = requestSourceRefresh();
  f.tick();
  f.at(new Date(f.refresh + 11 * 60000).toISOString());
  expect(f.tick()).toBe(true);
  expect(f.ready()).toBe(true);
  expect(f.writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});

test('a push abandons a pending source request before any close', () => {
  const f = requestSourceRefresh();
  f.pulls[0]!.head.sha = 'd'.repeat(40);
  expect(f.tick()).toBe(true);
  expect(f.writes).toEqual([]);
  expect(f.ready()).toBeUndefined();
});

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

describe('a draft is refreshed only once it is approved (owner, 2026-12-23)', () => {
  test('an unapproved draft is left alone, logged once, and costs no pull read', () => {
    const t = fixture();
    t.pulls[0]!.draft = true;
    expect(t.tick()).toBe(true);
    t.land();
    expect(t.tick()).toBe(true);
    expect(t.tick()).toBe(true);
    expect(t.writes.filter(([number]) => number === 1)).toEqual([]);
    expect(t.pullReads.get(1) ?? 0).toBe(0);
    expect(
      t.lines.filter((line) =>
        line.includes('#1 not refreshed while it is an unapproved draft'),
      ),
    ).toHaveLength(1);
  });

  test.each([
    ['green', 'Build', false],
    ['new requirement', 'Build, Test', true],
    ['renamed', 'Build v2', true],
    ['unreadable', '', true],
    ['pending', 'Build', true],
    ['red', 'Build', true],
    ['bare', 'Build', false],
    ['checks unavailable', 'Build', true],
    ['unapproved', 'Build', true],
    ['none', 'Build', true],
    ['github', 'Build', false],
    ['github missing', 'Build', true],
    ['other publisher', 'Build', true],
    ['unsupported status', 'Build', true],
    ['nested condition', 'Build', true],
  ] as const)(
    'queue admission after a workflow landing: %s',
    (scenario, settings, refresh) => {
      const f = fixture();
      if (scenario !== 'unapproved') f.approvals.add(1);
      f.passed.add('Build');
      if (scenario === 'pending') f.result('pending');
      if (scenario === 'red') f.result('FAILURE');
      if (scenario === 'checks unavailable') f.result('unavailable');
      const previous = landing.queue;
      try {
        if (scenario === 'none') landing.queue = { engine: 'none' };
        if (scenario === 'github' || scenario === 'github missing') {
          landing.queue = GITHUB_QUEUE;
          for (const name of PRODUCT.queueChecks) f.passed.add(name);
          if (scenario === 'github missing')
            f.passed.delete(PRODUCT.queueChecks[0]!);
        }
        expect(f.tick()).toBe(true);
        f.land();
        if (settings) {
          let publisher = '@github-actions/';
          if (scenario === 'other publisher') publisher = '@another-app/';
          if (scenario === 'bare') publisher = '';
          const conditions = settings
            .split(', ')
            .map((name) => 'check-success = ' + publisher + name);
          if (scenario === 'unsupported status')
            conditions.push('status-success = extra');
          if (scenario === 'nested condition')
            conditions.push('{ or: [check-success = extra] }');
          f.put(
            '.mergify.yml',
            'queue_rules:\n  - queue_conditions:\n' +
              conditions.map((value) => '      - ' + value).join('\n'),
          );
          f.commit('base queue settings');
        }
        expect(f.tick()).toBe(true);
        expect(f.tick()).toBe(true);
        if (scenario === 'green') expect(f.rollupTimeouts).toEqual([15_000]);
        expect(f.writes).toEqual(
          refresh
            ? [
                [1, 'closed'],
                [1, 'open'],
              ]
            : [],
        );
        if (!refresh)
          expect(
            f.lines.filter(
              (line) =>
                line.includes('#1 ') && line.includes('queue checks passed'),
            ),
          ).toEqual([expect.stringContaining(workflow)]);
      } finally {
        landing.queue = previous;
      }
    },
  );

  test('an approved draft is refreshed', () => {
    const t = fixture();
    t.pulls[0]!.draft = true;
    t.approvals.add(1);
    expect(t.tick()).toBe(true);
    t.land();
    expect(t.tick()).toBe(true);
    expect(t.tick()).toBe(true);
    expect(t.writes).toEqual([
      [1, 'closed'],
      [1, 'open'],
    ]);
  });

  test('a draft marked ready later is refreshed then', () => {
    const t = fixture();
    t.pulls[0]!.draft = true;
    expect(t.tick()).toBe(true);
    t.land();
    expect(t.tick()).toBe(true);
    expect(t.writes).toEqual([]);
    t.pulls[0]!.draft = false;
    expect(t.tick()).toBe(true);
    expect(t.tick()).toBe(true);
    expect(t.writes).toEqual([
      [1, 'closed'],
      [1, 'open'],
    ]);
  });

  test('a push to the draft drops the work: the push picked up the workflow', () => {
    const t = fixture();
    t.pulls[0]!.draft = true;
    expect(t.tick()).toBe(true);
    t.land();
    expect(t.tick()).toBe(true);
    t.pulls[0]!.head.sha = 'f'.repeat(40);
    expect(t.tick()).toBe(true);
    t.pulls[0]!.draft = false;
    expect(t.tick()).toBe(true);
    expect(t.writes.filter(([number]) => number === 1)).toEqual([]);
    expect(t.lines.join('\n')).toContain(
      `#1 not refreshed: its push to ffffffff picked up`,
    );
  });

  test('a draft found by the fresh read is not closed', () => {
    const t = fixture();
    expect(t.tick()).toBe(true);
    t.land();
    // Listed ready, but a draft again by the time the PR is read.
    t.afterMerge(() => {
      t.pulls[0]!.draft = true;
    });
    expect(t.tick()).toBe(true);
    expect(t.writes.filter(([number]) => number === 1)).toEqual([]);
  });
});

describe('a fast-lane revert is never refreshed (owner, 2026-12-23)', () => {
  test('it is left alone, logged once, and costs no pull read', () => {
    const t = fixture();
    t.lane.add(1);
    expect(t.tick()).toBe(true);
    t.land();
    expect(t.tick()).toBe(true);
    expect(t.tick()).toBe(true);
    expect(t.writes.filter(([number]) => number === 1)).toEqual([]);
    expect(t.pullReads.get(1) ?? 0).toBe(0);
    expect(
      t.lines.filter((line) =>
        line.includes('#1 not refreshed: it is a fast-lane revert'),
      ),
    ).toHaveLength(1);
  });

  test('one that enters the lane while its merge is tested is not closed', () => {
    const t = fixture();
    expect(t.tick()).toBe(true);
    t.land();
    t.afterMerge(() => {
      t.lane.add(1);
    });
    expect(t.tick()).toBe(true);
    expect(t.writes.filter(([number]) => number === 1)).toEqual([]);
  });

  test('a failed lane read leaves it for the next tick, then refreshes one that is not in the lane', () => {
    const t = fixture();
    t.laneUnknown.add(1);
    expect(t.tick()).toBe(true);
    t.land();
    expect(t.tick()).toBe(true);
    expect(t.writes.filter(([number]) => number === 1)).toEqual([]);
    expect(t.pullReads.get(1) ?? 0).toBe(0);
    t.laneUnknown.delete(1);
    expect(t.tick()).toBe(true);
    expect(t.writes.filter(([number]) => number === 1)).toEqual([
      [1, 'closed'],
      [1, 'open'],
    ]);
  });

  test('a lane read that fails while its merge is tested does not close it', () => {
    const t = fixture();
    expect(t.tick()).toBe(true);
    t.land();
    t.afterMerge(() => {
      t.laneUnknown.add(1);
    });
    expect(t.tick()).toBe(true);
    expect(t.writes.filter(([number]) => number === 1)).toEqual([]);
  });

  test('a later landing on a lane revert is logged again', () => {
    const t = fixture();
    t.lane.add(1);
    expect(t.tick()).toBe(true);
    t.land();
    expect(t.tick()).toBe(true);
    t.land('.github/workflows/other.yml');
    expect(t.tick()).toBe(true);
    expect(t.writes.filter(([number]) => number === 1)).toEqual([]);
    expect(
      t.lines.filter((line) =>
        line.includes('#1 not refreshed: it is a fast-lane revert'),
      ),
    ).toHaveLength(2);
  });
});

test('a landing after a push to a marked draft marks it again, so it is refreshed once ready', () => {
  const t = fixture();
  t.pulls[0]!.draft = true;
  expect(t.tick()).toBe(true);
  t.land();
  expect(t.tick()).toBe(true);
  // The push ran the first landing's workflow, not the next one's.
  t.git('switch', '-q', 'clean');
  t.put('clean.txt', 'pushed\n');
  t.pulls[0]!.head.sha = t.commit('push to the draft');
  t.git('switch', '-q', PRODUCT.base);
  t.land('.github/workflows/other.yml');
  expect(t.tick()).toBe(true);
  t.pulls[0]!.draft = false;
  expect(t.tick()).toBe(true);
  expect(t.tick()).toBe(true);
  expect(t.writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});

describe('a draft counts as approved only when every required gate approved its head', () => {
  const policy = compiledReviewPolicy({
    g6Approval: G6_APPROVAL,
    roles: {
      g5: { label: 'reviewer', header: '### G5 review of #{number} at {head}' },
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
    exempt: [],
    scriptReadMarkdown: ['AGENTS.md', 'CLAUDE.md'],
    policy: { maxRounds: 2, default: ['g6'], classes: [] },
  });
  const head = 'a'.repeat(40);
  const approved = {
    sha: head,
    fields: {
      reviewGates: ['g6'],
      reviewGuarded: true,
      g6Head: head,
      labels: [G6_APPROVAL],
    },
  };
  const state = (subject?: object) =>
    ({ subjects: subject ? { 'pr:7': subject } : {} }) as Parameters<
      typeof approvedAt
    >[0];

  test('approved at the head', () => {
    expect(approvedAt(state(approved), 7, head, policy)).toBe(true);
  });
  test.each<[string, object | undefined, number, string]>([
    ['at another head', approved, 7, 'b'.repeat(40)],
    ['another pull request', approved, 8, head],
    [
      'missing its required gate',
      { ...approved, fields: { ...approved.fields, labels: [] } },
      7,
      head,
    ],
    ['with no subject', undefined, 7, head],
  ])('not approved %s', (_, subject, number, at) => {
    expect(approvedAt(state(subject), number, at, policy)).toBe(false);
  });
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
  {
    work: [
      {
        number: 1,
        workflows: [workflow],
        retry: { head: 'b'.repeat(40), run: -1 },
      },
    ],
  },
  {
    verify: {
      1: {
        head: 'b'.repeat(40),
        at: 0,
        merge: { base: 'a'.repeat(40), workflows: ['../x'] },
      },
    },
  },
  {
    verify: {
      1: {
        head: 'b'.repeat(40),
        at: 0,
        merge: { base: 'a'.repeat(40), workflows: [workflow], checkedRun: 0 },
      },
    },
  },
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

test('a refresh waits for the Draft checks run on the head to end, and logs the wait once and the cause', () => {
  const { tick, land, pulls, writes, draftRuns, lines, git } = fixture();
  expect(tick()).toBe(true);
  const before = git('rev-parse', 'HEAD');
  const after = land();
  const range = `${before.slice(0, 7)}..${after.slice(0, 7)}`;
  draftRuns.set(pulls[0]!.head.sha, [{ id: 77, status: 'in_progress' }]);
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
  expect(
    lines.filter((line) => line.includes('#1 waits for Draft checks run 77')),
  ).toEqual([
    `workflow-refresh: #1 waits for Draft checks run 77 to end before refreshing for ${workflow} (${range})`,
  ]);
  draftRuns.set(pulls[0]!.head.sha, [{ id: 77, status: 'completed' }]);
  expect(tick()).toBe(true);
  expect(writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
  expect(lines).toContain(
    `workflow-refresh: #1 reopened for ${workflow} (${range})`,
  );
});

test.each([
  ['paths', "paths: ['packages/**', '!packages/docs/**']"],
  ['paths-ignore', "paths-ignore: ['*.txt', 'docs/**']"],
])(
  'a changed workflow refreshes only the pull requests its %s filter runs on',
  (_kind, filter) => {
    const { tick, pulls, writes, files, lines, put, commit } = fixture();
    expect(tick()).toBe(true);
    files.set(2, ['packages/pack/index.ts']);
    put(
      '.github/workflows/npm-pack.yml',
      `name: Pack\non:\n  pull_request:\n    ${filter}\n`,
    );
    commit('add a filtered workflow');
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(writes).toEqual([
      [2, 'closed'],
      [2, 'open'],
    ]);
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^workflow-refresh: #1 not refreshed: \.github\/workflows\/npm-pack\.yml \(\w{7}\.\.\w{7}\) does not run on its changed files$/,
      ),
    );
    expect(pulls.map((pull) => pull.state)).toEqual(['open', 'open']);
  },
);

test('path filter matching follows GitHub and runs whenever it cannot decide', () => {
  const only = (paths: unknown, changed: string[] | null) =>
    triggerRuns({ paths }, changed);
  expect(only(['packages/**'], ['packages/a/b.ts'])).toBe(true);
  expect(only(['packages/**'], ['apps/web/a.ts'])).toBe(false);
  expect(only(['**/*.md'], ['README.md'])).toBe(true);
  expect(only(['**/*.md'], ['docs/a/b.md'])).toBe(true);
  expect(only(['*.md'], ['docs/a.md'])).toBe(false);
  expect(only(['src/[ab].ts'], ['src/b.ts'])).toBe(true);
  // The last matching pattern decides.
  expect(only(['packages/**', '!packages/docs/**'], ['packages/docs/a'])).toBe(
    false,
  );
  // Unknown files, unmodelled syntax or a bad filter: runs.
  expect(only(['packages/**'], null)).toBe(true);
  expect(only(['packages/{a,b}/**'], ['apps/x'])).toBe(true);
  expect(only('packages/**', ['apps/x'])).toBe(true);
  expect(
    triggerRuns({ 'paths-ignore': ['docs/**'] }, ['docs/a.md', 'docs/b.md']),
  ).toBe(false);
  expect(triggerRuns({ 'paths-ignore': ['docs/**'] }, ['src/a.ts'])).toBe(true);
  expect(triggerRuns(null, ['docs/a.md'])).toBe(true);
  expect(pathPattern('a.b')!.test('axb')).toBe(false);
});

test('a queue command Mergify acknowledged but has not labelled keeps the refresh away until a dequeue', () => {
  const { tick, land, root, pulls, writes } = fixture();
  expect(tick()).toBe(true);
  const paths = factoryPaths({ FACTORY_HOME: root });
  const post: Runner = () => ({
    code: 0,
    stdout: JSON.stringify({ id: 900, created_at: elapsed }),
    stderr: '',
  });
  submitQueueCommand({ paths, run: post }, 1, pulls[0]!.head.sha, 'queue');
  // Mergify answered "waiting for checks": the acknowledgement watch drops the row.
  writeFileSync(join(root, 'queue-commands.json'), '[]');
  land();
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
  pulls[0]!.labels.push({ name: 'dequeued' });
  expect(tick()).toBe(true);
  expect(writes).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});

test('a filtered workflow a pull request does not run waits for no Draft run, and the 300-file and two-page listings are read', () => {
  const filtered = () => {
    const f = fixture();
    expect(f.tick()).toBe(true);
    f.put(
      '.github/workflows/npm-pack.yml',
      "name: Pack\non:\n  pull_request:\n    paths: ['packages/**']\n",
    );
    return f;
  };
  // Not run on #1: no wait line although its Draft run is unfinished.
  const idle = filtered();
  idle.draftRuns.set(idle.pulls[0]!.head.sha, [{ id: 5, status: 'queued' }]);
  idle.commit('add a filtered workflow');
  expect(idle.tick()).toBe(true);
  expect(idle.lines.some((line) => line.includes('waits for'))).toBe(false);
  expect(idle.writes).toEqual([]);
  // 300 files: GitHub's filter limit, so it counts as running.
  const many = filtered();
  many.pulls[0]!.changed_files = 300;
  many.files.set(
    1,
    Array.from({ length: 300 }, (_, i) => `docs/${i}.md`),
  );
  many.commit('add a filtered workflow');
  expect(many.tick()).toBe(true);
  expect(many.writes.slice(0, 2)).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
  // The matching file is on the second page.
  const paged = filtered();
  paged.pulls[0]!.changed_files = 150;
  paged.files.set(1, [
    ...Array.from({ length: 149 }, (_, i) => `docs/${i}.md`),
    'packages/pack/index.ts',
  ]);
  paged.commit('add a filtered workflow');
  expect(paged.tick()).toBe(true);
  expect(paged.writes.slice(0, 2)).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});

test('a class no regular expression accepts counts as running', () => {
  expect(pathPattern('src/[z-a].ts')).toBeNull();
  expect(triggerRuns({ paths: ['src/[z-a].ts'] }, ['docs/a.md'])).toBe(true);
});

test('a Draft rerun asked while the merge is tested stops the close', () => {
  const { tick, land, pulls, writes, draftRuns, afterMerge } = fixture();
  expect(tick()).toBe(true);
  land();
  afterMerge(() =>
    draftRuns.set(pulls[0]!.head.sha, [{ id: 9, status: 'queued' }]),
  );
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
});

describe('after a refresh the head must end with a successful Pre-queue checks', () => {
  const later = (minutes: number) =>
    new Date(Date.parse(elapsed) + minutes * 60_000).toISOString();
  const job = (id: number, name: string, conclusion: string | null) => ({
    id,
    name,
    status: 'completed',
    conclusion,
  });
  const refreshed = () => {
    const f = fixture();
    expect(f.tick()).toBe(true);
    f.land();
    expect(f.tick()).toBe(true);
    expect(f.writes).toEqual([
      [1, 'closed'],
      [1, 'open'],
    ]);
    return { ...f, head: f.pulls[0]!.head.sha };
  };

  test.each(['success', 'failure'])(
    'a stale %s is ignored even when the live merge has caught up',
    (result) => {
      const f = refreshed();
      f.mergeBases.set(1, f.git('rev-parse', 'HEAD'));
      const held = () => refreshQueueHold(f.root, 1, f.head);
      const check = (id: number, minutes: number) => {
        f.at(later(minutes));
        f.draftRuns.set(f.head, [
          { id, status: 'completed', run_started_at: later(minutes - 1) },
        ]);
        f.runJobs.set(id, [job(id, 'Pre-queue checks', result)]);
        f.staleJobs.add(id);
        f.pullReads.clear();
        expect(f.tick()).toBe(true);
        expect(f.pullReads.get(1)).toBe(id === 50 ? 2 : 1);
        expect(held()).toBeTruthy();
        expect(f.reruns).toEqual([]);
      };
      check(50, 2);
      expect(f.leads).toEqual([]);
      expect(f.writes).toEqual([
        [1, 'closed'],
        [1, 'open'],
        [1, 'closed'],
        [1, 'open'],
      ]);
      expect(held()).toBeTruthy();
      check(51, 6);
      check(51, 8);
      expect(f.leads).toEqual([expect.stringContaining('stale merge')]);
      expect(f.logLimits).toEqual([524288, 524288]);
      expect(f.notices).toHaveLength(2);
      expect(f.writes).toHaveLength(4);
      f.draftRuns.set(f.head, [
        { id: 52, status: 'completed', run_started_at: later(9) },
      ]);
      f.runJobs.set(52, [job(52, 'Pre-queue checks', 'success')]);
      f.at(later(10));
      expect(f.tick()).toBe(true);
      expect(held()).toBeNull();
    },
  );

  test.each([
    '',
    'untrusted text',
    elapsed + '  * [new ref]         ' + '1'.repeat(40) + ' -> pull/2/merge',
    elapsed + '  * [new ref]         ' + '2'.repeat(40) + ' -> pull/1/merge',
  ])('unknown checkout evidence uses the checks alone (%s)', (text) => {
    const f = refreshed();
    f.at(later(12));
    f.receipts.set(55, text);
    f.draftRuns.set(f.head, [
      { id: 55, status: 'completed', run_started_at: later(1) },
    ]);
    f.runJobs.set(55, [job(55, 'Pre-queue checks', 'success')]);
    expect(f.tick()).toBe(true);
    expect(refreshQueueHold(f.root, 1, f.head)).toBeNull();
    expect(
      f.lines.filter((line) => line.includes('merge unknown')),
    ).toHaveLength(1);
    expect(f.lines.join(' ')).not.toContain('untrusted text');
    expect(f.leads).toEqual([]);
    expect(f.writes).toHaveLength(2);
  });

  test.each([true, false])(
    'a finished job before Pre-queue checks can prove staleness (%s)',
    (stale) => {
      const f = refreshed();
      f.at(later(2));
      f.draftRuns.set(f.head, [
        { id: 59, status: 'in_progress', run_started_at: later(1) },
      ]);
      f.runJobs.set(59, [
        {
          ...job(61, 'Build', 'success'),
          steps: [{ name: 'Run actions/checkout@v4' }],
        },
        { ...job(62, 'Test', null), status: 'in_progress' },
      ]);
      if (stale) f.staleJobs.add(61);
      else f.receipts.set(61, 'no checkout');
      expect(f.tick()).toBe(true);
      expect(f.writes).toHaveLength(stale ? 4 : 2);
      expect(refreshQueueHold(f.root, 1, f.head)).toBeTruthy();
      expect(f.leads).toEqual([]);
      expect(f.reruns).toEqual([]);
    },
  );

  test('a real subprocess exceeding the log budget retains the checkout prefix', () => {
    const f = refreshed();
    f.at(later(2));
    f.draftRuns.set(f.head, [
      { id: 61, status: 'completed', run_started_at: later(1) },
    ]);
    f.runJobs.set(61, [job(61, 'Pre-queue checks', 'success')]);
    f.largeJobs.add(61);
    expect(f.tick()).toBe(true);
    expect(f.logLimits).toEqual([512 * 1024]);
    expect(f.writes).toHaveLength(4);
  });

  test('setup finishing first leaves the log budget for the checkout job', () => {
    const f = refreshed();
    f.at(later(2));
    f.draftRuns.set(f.head, [
      { id: 62, status: 'in_progress', run_started_at: later(1) },
    ]);
    const setup = job(62, 'Set up', 'success');
    const build = {
      ...job(63, 'Build', 'success'),
      steps: [{ name: 'Checkout' }],
    };
    f.runJobs.set(62, [setup, { ...build, status: 'in_progress' }]);
    f.receipts.set(62, 'no checkout');
    f.staleJobs.add(63);
    expect(f.tick()).toBe(true);
    expect(f.logLimits).toEqual([]);
    expect(f.writes).toHaveLength(2);
    f.runJobs.set(62, [
      setup,
      build,
      { ...job(64, 'Tests', null), status: 'queued' },
    ]);
    expect(f.tick()).toBe(true);
    expect(f.writes).toHaveLength(4);
    expect(f.logLimits).toHaveLength(1);
  });

  test('a base-only checkout job finishing first does not hide a later stale pull checkout in the same run', () => {
    const f = refreshed();
    f.at(later(2));
    f.draftRuns.set(f.head, [
      { id: 68, status: 'in_progress', run_started_at: later(1) },
    ]);
    const helper = {
      ...job(68, 'Fetch helper', 'success'),
      steps: [{ name: 'Run actions/checkout@v4' }],
    };
    const build = {
      ...job(69, 'Build', 'success'),
      steps: [{ name: 'Check out PR' }],
    };
    f.receipts.set(
      68,
      `${elapsed}  * [new branch] ${'b'.repeat(40)} -> origin/main`,
    );
    f.staleJobs.add(69);
    f.runJobs.set(68, [helper, { ...build, status: 'in_progress' }]);
    expect(f.tick()).toBe(true);
    expect(f.writes).toHaveLength(2);
    expect(f.lines.filter((line) => line.includes('merge unknown'))).toEqual(
      [],
    );
    f.runJobs.set(68, [
      helper,
      build,
      { ...job(70, 'Tests', null), status: 'queued' },
    ]);
    expect(f.tick()).toBe(true);
    expect(f.writes).toHaveLength(4);
  });

  test('unknown evidence cannot admit a prior stale success within the clock allowance', () => {
    const f = refreshed();
    f.at(later(2));
    const old = { id: 64, status: 'completed', run_started_at: later(2) };
    f.draftRuns.set(f.head, [old]);
    f.runJobs.set(64, [job(64, 'Pre-queue checks', 'success')]);
    f.staleJobs.add(64);
    expect(f.tick()).toBe(true);
    expect(f.writes).toHaveLength(4);
    f.draftRuns.set(f.head, [
      { id: 65, status: 'completed', run_started_at: later(3) },
      old,
    ]);
    f.runJobs.set(65, [job(65, 'Build', 'success')]);
    f.receipts.set(65, 'no checkout');
    for (const minute of [4, 5]) {
      f.at(later(minute));
      expect(f.tick()).toBe(true);
      expect(refreshQueueHold(f.root, 1, f.head)).toBeTruthy();
    }
    expect(f.logLimits).toHaveLength(2);
    expect(
      f.lines.filter((line) => line.includes('merge unknown')),
    ).toHaveLength(1);
  });

  test('a newer workflow base already contains the landing being verified', () => {
    const f = refreshed();
    f.put(workflow, 'name: New checks\non: [pull_request]\n');
    f.commit('land a second workflow');
    f.at(later(2));
    f.draftRuns.set(f.head, [
      { id: 66, status: 'completed', run_started_at: later(1) },
    ]);
    f.runJobs.set(66, [job(66, 'Pre-queue checks', 'success')]);
    f.mergeBases.set(1, f.git('rev-parse', 'HEAD'));
    expect(f.tick()).toBe(true);
    expect(f.lines.join(' ')).not.toContain('stale merge');
    expect(f.writes).toHaveLength(2);
    expect(f.leads).toEqual([]);
  });

  test('a later workflow landing cannot lift a deferred stale hold', () => {
    const f = refreshed();
    f.at(later(2));
    f.draftRuns.set(f.head, [
      { id: 67, status: 'completed', run_started_at: later(1) },
      { id: 66, status: 'in_progress', run_started_at: elapsed },
    ]);
    f.runJobs.set(67, [job(67, 'Build', 'success')]);
    f.staleJobs.add(67);
    expect(f.tick()).toBe(true);
    expect(f.writes).toHaveLength(2);
    f.put(workflow, 'name: New checks\non: [pull_request]\n');
    f.commit('land a second workflow');
    f.mergeBases.set(1, f.git('rev-parse', 'HEAD'));
    expect(f.tick()).toBe(true);
    expect(refreshQueueHold(f.root, 1, f.head)).toBeTruthy();
    f.draftRuns.set(f.head, []);
    expect(f.tick()).toBe(true);
    expect(f.writes).toHaveLength(4);
  });

  test('the retry cannot inherit an earlier stale success inside the clock allowance', () => {
    const f = refreshed();
    f.at(later(2));
    f.draftRuns.set(f.head, [
      { id: 59, status: 'completed', run_started_at: later(2) },
    ]);
    f.runJobs.set(59, [job(61, 'Build', 'success')]);
    f.staleJobs.add(61);
    expect(f.tick()).toBe(true);
    expect(f.writes).toHaveLength(4);
    f.runJobs.set(59, [job(62, 'Pre-queue checks', 'success')]);
    f.at(later(3));
    expect(f.tick()).toBe(true);
    expect(f.logLimits).toHaveLength(1);
    expect(refreshQueueHold(f.root, 1, f.head)).toBeTruthy();
    expect(f.leads).toEqual([]);
  });

  test('a stale run may never cancel another running run', () => {
    const f = refreshed();
    f.at(later(2));
    f.draftRuns.set(f.head, [
      { id: 60, status: 'in_progress', run_started_at: later(1) },
      { id: 59, status: 'in_progress', run_started_at: elapsed },
    ]);
    f.runJobs.set(60, [
      {
        ...job(60, 'Build', 'success'),
        steps: [{ name: 'Run actions/checkout@v4' }],
      },
    ]);
    f.staleJobs.add(60);
    expect(f.tick()).toBe(true);
    expect(f.logLimits).toHaveLength(1);
    expect(f.lines).toContainEqual(
      expect.stringContaining('#1 waits for Draft checks run 59'),
    );
    expect(f.writes).toHaveLength(2);
    expect(refreshQueueHold(f.root, 1, f.head)).toBeTruthy();
  });

  test('a push between stale evidence and the second reopen releases the old head', () => {
    const f = refreshed();
    f.at(later(2));
    f.draftRuns.set(f.head, [
      { id: 51, status: 'completed', run_started_at: later(1) },
    ]);
    f.runJobs.set(51, [job(51, 'Pre-queue checks', 'failure')]);
    f.staleJobs.add(51);
    f.afterMerge(() => {
      f.pulls[0]!.head.sha = 'b'.repeat(40);
    });
    expect(f.tick()).toBe(true);
    expect(refreshQueueHold(f.root, 1, f.head)).toBeTruthy();
    expect(f.writes).toHaveLength(2);
    expect(f.tick()).toBe(true);
    expect(refreshQueueHold(f.root, 1, f.head)).toBeNull();
    expect(f.writes).toHaveLength(2);
  });

  test('a truncated listing after the grace period keeps the hold without an escalation', () => {
    const f = refreshed();
    f.draftRuns.set(
      f.head,
      Array.from({ length: 20 }, (_, index) => ({
        id: 100 + index,
        status: 'completed',
        conclusion: 'skipped',
        run_started_at: later(1),
      })),
    );
    f.truncate();
    f.at(later(15));
    expect(f.tick()).toBe(true);
    expect(f.leads).toEqual([]);
    expect(refreshQueueHold(f.root, 1, f.head)).toBeTruthy();
  });

  test.each([6, 24])(
    'a passed second attempt survives %i newer skipped label runs',
    (count) => {
      const f = refreshed();
      f.draftRuns.set(f.head, [
        ...Array.from({ length: count }, (_, i) => ({
          id: 100 + i,
          status: 'completed',
          conclusion: 'skipped',
          run_started_at: later(6),
        })),
        { id: 51, status: 'completed', run_started_at: later(1) },
        { id: 50, status: 'completed', run_started_at: later(5) },
      ]);
      f.runJobs.set(51, [job(510, 'Pre-queue checks', 'failure')]);
      f.runJobs.set(50, [job(500, 'Pre-queue checks', 'success')]);
      f.at(later(12));
      expect(f.tick()).toBe(true);
      expect(f.leads).toEqual([]);
      expect(f.reruns).toEqual([]);
      expect(readRefreshState(f.root).verify?.['1']).toBeUndefined();
    },
  );

  test('an approved head missing a new check waits through reopen and the one retry', () => {
    const f = fixture();
    f.approvals.add(1);
    f.passed.add('Build');
    f.tick();
    f.land();
    f.put(
      '.mergify.yml',
      'queue_rules:\n  - queue_conditions: [check-success = @github-actions/New]',
    );
    f.commit('require New');
    expect(f.tick()).toBe(true);
    const head = f.pulls[0]!.head.sha;
    const held = () => refreshQueueHold(f.root, 1, head);
    expect(held()).toContain('Pre-queue checks');
    expect(refreshQueueHold(f.root, 1, 'f'.repeat(40))).toBeNull();
    f.draftRuns.set(head, [
      { id: 50, status: 'completed', run_started_at: later(1) },
    ]);
    f.runJobs.set(50, [job(500, 'Pre-queue checks', 'failure')]);
    const branch = f.pulls[0]!.head.ref;
    f.draftRuns.set(branch, [{ id: 51, status: 'waiting' }]);
    expect(f.tick()).toBe(true);
    expect(f.reruns).toEqual([]);
    expect(readRefreshState(f.root).verify?.['1']?.rerun).toBeUndefined();
    f.draftRuns.delete(branch);
    f.at(later(2));
    expect(f.tick()).toBe(true);
    expect(held()).toBeTruthy();
    expect(f.reruns).toHaveLength(1);
    f.draftRuns.set(head, [
      { id: 50, status: 'completed', run_started_at: later(4) },
    ]);
    f.runJobs.set(50, [job(501, 'Pre-queue checks', 'success')]);
    f.at(later(6));
    expect(f.tick()).toBe(true);
    expect(held()).toBeNull();
  });

  test.each([
    ['draft', true, false],
    ['held', false, true],
    ['draft and held', true, true],
  ] as const)(
    'waits while %s and still sees a job from the wait',
    (_, draft, held) => {
      const f = refreshed();
      const pull = f.pulls[0]!;
      pull.draft = draft;
      if (held) pull.labels.push({ name: FACTORY.holdLabel });
      f.draftRuns.set(f.head, [
        { id: 50, status: 'completed', run_started_at: later(1) },
      ]);
      f.runJobs.set(50, [job(503, 'Pre-queue checks', 'cancelled')]);
      const notices = [...f.notices];
      f.at(later(2));
      f.tick();
      f.at(later(20));
      f.tick();
      expect(f.reruns).toEqual([]);
      expect(f.notices).toEqual(notices);
      expect(f.leads).toEqual([]);
      pull.draft = false;
      pull.labels = [];
      f.at(later(21));
      f.tick();
      expect(f.reruns).toEqual(['jobs/503/rerun']);
    },
  );

  test('five newly held pulls leave room for a ready head in the same tick', () => {
    const f = refreshed();
    const state = readRefreshState(f.root);
    const first = f.pulls[0]!;
    for (let number = 1; number <= 6; number++) {
      const pull = { ...first, number, labels: [{ name: FACTORY.holdLabel }] };
      if (number === 6) pull.labels = [];
      f.pulls[number - 1] = pull;
      state.verify![String(number)] = {
        head: first.head.sha,
        at: Date.parse(elapsed),
      };
    }
    writeRefreshState(f.root, state);
    f.at(later(11));
    f.tick();
    expect(f.leads).toEqual([expect.stringContaining('#6 at')]);
    expect(Object.keys(readRefreshState(f.root).verify!)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
    ]);
  });

  test('a backlog of paused pulls rotates within the read budget', () => {
    const f = refreshed();
    const state = readRefreshState(f.root);
    const first = f.pulls[0]!;
    const at = Date.parse(elapsed);
    for (let number = 1; number <= 12; number++) {
      const waiting = number <= 11;
      f.pulls[number - 1] = { ...first, number, draft: waiting };
      state.verify![String(number)] = {
        head: first.head.sha,
        at,
        checked: at,
        ...(waiting ? { pausedAt: at } : {}),
      };
    }
    writeRefreshState(f.root, state);
    f.pullReads.clear();
    f.at(later(11));
    f.tick();
    expect([...f.pullReads.keys()]).toEqual([1, 2, 3, 4, 5, 12]);
    expect(f.leads).toEqual([expect.stringContaining('#12 at')]);
    f.pullReads.clear();
    f.at(later(12));
    f.tick();
    // The active pull remains eligible for a manual retry after escalation.
    expect([...f.pullReads.keys()]).toEqual([6, 7, 8, 9, 10, 12]);
    expect(f.leads).toHaveLength(1);
  });

  test('a hold first seen after a collector gap preserves the last active age', () => {
    const f = refreshed();
    f.at(later(1));
    f.tick();
    f.pulls[0]!.labels.push({ name: FACTORY.holdLabel });
    f.at(later(1500));
    f.tick();
    f.pulls[0]!.labels = [];
    f.at(later(1501));
    f.tick();
    expect(f.leads).toEqual([]);
    f.at(later(1511));
    f.tick();
    expect(f.leads).toEqual([expect.stringContaining('#1 at')]);
  });

  test('a long hold pauses the grace and expiry while another head is checked', () => {
    const f = refreshed();
    const state = readRefreshState(f.root);
    state.verify!['2'] = {
      head: f.pulls[1]!.head.sha,
      at: Date.parse(elapsed),
    };
    writeRefreshState(f.root, state);
    f.at(later(2));
    f.tick();
    f.pulls[0]!.labels.push({ name: FACTORY.holdLabel });
    f.at(later(3));
    f.tick();
    f.at(later(12));
    f.tick();
    expect(f.leads).toEqual([expect.stringContaining('#2 at')]);
    const held = f.pulls.shift()!;
    f.at(later(1500));
    f.tick();
    expect(f.lines).toContainEqual(
      expect.stringContaining('#1 could not check Pre-queue checks'),
    );
    expect(readRefreshState(f.root).verify?.['1']).toBeDefined();
    f.pulls.unshift(held);
    held.labels = [];
    f.at(later(1510));
    f.tick();
    f.at(later(1517));
    f.tick();
    expect(f.leads).toHaveLength(1);
    f.at(later(1519));
    f.tick();
    f.tick();
    expect(f.leads).toEqual([
      expect.stringContaining('#2 at'),
      expect.stringContaining('#1 at'),
    ]);
    expect(f.reruns).toEqual([]);
  });

  test.each(['closed', 'merged', 'pushed'])(
    'drops a waiting entry when %s',
    (event) => {
      const f = refreshed();
      const pull = f.pulls[0]!;
      pull.draft = true;
      f.tick();
      expect(readRefreshState(f.root).verify?.['1']).toBeDefined();
      if (event === 'closed') pull.state = 'closed';
      if (event === 'merged') pull.merged = true;
      if (event === 'pushed') pull.head.sha = 'f'.repeat(40);
      f.at(later(5));
      f.tick();
      expect(readRefreshState(f.root).verify?.['1']).toBeUndefined();
    },
  );

  test('a second pause preserves the remaining grace after a rerun', () => {
    const f = refreshed();
    const pull = f.pulls[0]!;
    pull.draft = true;
    f.tick();
    f.at(later(30));
    pull.draft = false;
    f.draftRuns.set(f.head, [
      { id: 50, status: 'completed', run_started_at: later(1) },
    ]);
    f.runJobs.set(50, [job(503, 'Pre-queue checks', 'cancelled')]);
    f.tick();
    expect(f.reruns).toEqual(['jobs/503/rerun']);
    f.draftRuns.clear();
    f.at(later(32));
    f.tick();
    pull.labels.push({ name: FACTORY.holdLabel });
    f.at(later(33));
    f.tick();
    f.at(later(60));
    f.tick();
    pull.labels = [];
    f.at(later(61));
    f.tick();
    expect(f.leads).toEqual([]);
    f.at(later(70));
    f.tick();
    expect(f.leads).toEqual([expect.stringContaining('reran it once')]);
  });

  test('a cancelled Pre-queue checks job is rerun alone, once, and a pass ends the check', () => {
    const f = refreshed();
    f.draftRuns.set(f.head, [
      { id: 50, status: 'completed', run_started_at: later(0.5) },
    ]);
    f.runJobs.set(50, [
      job(501, 'Draft checks', 'success'),
      job(502, 'Draft browser', 'skipped'),
      job(503, 'Pre-queue checks', 'cancelled'),
    ]);
    f.at(later(5));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toEqual(['jobs/503/rerun']);
    expect(f.notices.at(-1)).toMatch(
      /^The factory reran the Pre-queue checks job of Draft checks run 50 for .*#1 at .*: after the workflow refresh its Pre-queue checks ended cancelled, and Mergify requires it\./,
    );
    // The rerun is running, then passes.
    f.draftRuns.set(f.head, [
      { id: 50, status: 'in_progress', run_started_at: later(5) },
    ]);
    f.at(later(7));
    expect(f.tick()).toBe(true);
    f.draftRuns.set(f.head, [
      { id: 50, status: 'completed', run_started_at: later(5) },
    ]);
    f.runJobs.set(50, [
      job(501, 'Draft checks', 'success'),
      job(504, 'Pre-queue checks', 'success'),
    ]);
    f.at(later(9));
    expect(f.tick()).toBe(true);
    f.at(later(60));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toEqual(['jobs/503/rerun']);
    expect(f.leads).toEqual([]);
    expect(f.lines).toContainEqual(
      expect.stringMatching(
        /#1 Pre-queue checks passed at \w{7} after the refresh/,
      ),
    );
  });

  test('a run whose other jobs were cancelled reruns its failed and cancelled jobs, and a second miss goes to the lead once', () => {
    const f = refreshed();
    f.draftRuns.set(f.head, [
      { id: 60, status: 'completed', run_started_at: later(0.5) },
    ]);
    f.runJobs.set(60, [
      job(601, 'Draft checks', 'cancelled'),
      job(602, 'Pre-queue checks', 'skipped'),
    ]);
    f.at(later(5));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toEqual(['runs/60/rerun-failed-jobs']);
    f.draftRuns.set(f.head, [
      { id: 60, status: 'completed', run_started_at: later(6) },
    ]);
    f.runJobs.set(60, [
      job(603, 'Draft checks', 'failure'),
      job(604, 'Pre-queue checks', 'failure'),
    ]);
    f.at(later(20));
    expect(f.tick()).toBe(true);
    f.at(later(40));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toHaveLength(1);
    expect(f.leads).toHaveLength(1);
    expect(f.leads[0]).toMatch(
      /^ESCALATE: .*#1 at \w{40} has no successful Pre-queue checks after the workflow refresh, so Mergify keeps it waiting, the factory reran it once in Draft checks run 60 and it ended failure, decide whether to rerun Draft checks \(toggle the no-task label\) or push\.$/,
    );
    expect(f.notices.filter((line) => line.includes('reran'))).toHaveLength(1);
    expect(refreshQueueHold(f.root, 1, f.head)).toContain('Pre-queue checks');
    f.draftRuns.set(f.head, [
      { id: 60, status: 'completed', run_started_at: later(42) },
    ]);
    f.runJobs.set(60, [job(605, 'Pre-queue checks', 'success')]);
    f.at(later(45));
    expect(f.tick()).toBe(true);
    expect(refreshQueueHold(f.root, 1, f.head)).toBeNull();
    expect(f.leads).toHaveLength(1);
  });

  test("the refresh's own close run, every job skipped, is no run with the job: it waits out the grace", () => {
    const f = refreshed();
    f.draftRuns.set(f.head, [
      { id: 49, status: 'completed', run_started_at: later(0) },
    ]);
    f.runJobs.set(49, [
      job(491, 'Draft inputs', 'skipped'),
      job(492, 'Draft checks', 'skipped'),
      job(493, 'Pre-queue checks', 'skipped'),
    ]);
    f.at(later(1));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toEqual([]);
    expect(f.notices.some((one) => one.includes('reran'))).toBe(false);
    // The reopen run arrives with its job cancelled: that one is rerun.
    f.draftRuns.set(f.head, [
      { id: 49, status: 'completed', run_started_at: later(0) },
      { id: 50, status: 'completed', run_started_at: later(0.5) },
    ]);
    f.runJobs.set(50, [
      job(501, 'Draft checks', 'success'),
      job(503, 'Pre-queue checks', 'cancelled'),
    ]);
    f.at(later(3));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toEqual(['jobs/503/rerun']);
  });

  test('a rerun GitHub refused is recorded, so the lead line says so', () => {
    const f = refreshed();
    f.refuseRerun();
    f.draftRuns.set(f.head, [
      { id: 50, status: 'completed', run_started_at: later(0.5) },
    ]);
    f.runJobs.set(50, [
      job(501, 'Draft checks', 'success'),
      job(503, 'Pre-queue checks', 'cancelled'),
    ]);
    f.at(later(5));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toEqual(['jobs/503/rerun']);
    expect(f.lines).toContainEqual(
      expect.stringContaining('#1 could not rerun the Pre-queue checks job'),
    );
    f.at(later(20));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toHaveLength(1);
    expect(f.leads).toEqual([
      expect.stringContaining(
        "GitHub refused the factory's one rerun of Draft checks run 50",
      ),
    ]);
    expect(refreshQueueHold(f.root, 1, f.head)).toContain('escalated');
    f.at(later(30));
    expect(f.tick()).toBe(true);
    expect(f.leads).toHaveLength(1);
    f.pulls[0]!.head.sha = 'e'.repeat(40);
    expect(f.tick()).toBe(true);
    expect(readRefreshState(f.root).verify?.['1']).toBeUndefined();
  });

  test('an undelivered lead line keeps the check, and the line goes once the lead is live', () => {
    const f = refreshed();
    f.leadLive(false);
    f.draftRuns.set(f.head, [
      { id: 70, status: 'completed', run_started_at: later(1) },
    ]);
    f.runJobs.set(70, [
      job(701, 'Pre-queue checks (ignored label)', 'skipped'),
    ]);
    f.at(later(11));
    expect(f.tick()).toBe(true);
    expect(f.leads).toEqual([]);
    expect(readRefreshState(f.root).verify?.['1']).toBeDefined();
    f.leadLive(true);
    f.at(later(15));
    expect(f.tick()).toBe(true);
    expect(f.leads).toHaveLength(1);
    expect(readRefreshState(f.root).verify?.['1']?.escalated).toBe(true);
    expect(refreshQueueHold(f.root, 1, f.head)).toContain('escalated');
    f.at(later(25));
    expect(f.tick()).toBe(true);
    expect(f.leads).toHaveLength(1);
    f.pulls[0]!.state = 'closed';
    expect(f.tick()).toBe(true);
    expect(readRefreshState(f.root).verify?.['1']).toBeUndefined();
  });

  test('a repeat without the required job stays held through escalation until active expiry', () => {
    const f = refreshed();
    f.draftRuns.set(f.head, [
      { id: 50, status: 'completed', run_started_at: later(1) },
    ]);
    f.runJobs.set(50, [job(501, 'Pre-queue checks', 'failure')]);
    f.at(later(5));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toHaveLength(1);
    f.draftRuns.set(f.head, [
      { id: 50, status: 'completed', run_started_at: later(7) },
    ]);
    f.runJobs.set(50, [job(502, 'Draft checks', 'success')]);
    f.at(later(20));
    expect(f.tick()).toBe(true);
    expect(refreshQueueHold(f.root, 1, f.head)).toContain('escalated');
    f.at(later(1441));
    expect(f.tick()).toBe(true);
    expect(f.lines).toContainEqual(
      expect.stringContaining(
        '#1 Pre-queue checks check dropped: 24 hours of active verification',
      ),
    );
    expect(refreshQueueHold(f.root, 1, f.head)).toBeNull();
    expect(f.leads).toHaveLength(1);
  });

  test('five escalations rotate behind the next eligible head', () => {
    const f = fixture();
    expect(f.tick()).toBe(true);
    const state = readRefreshState(f.root);
    state.verify = Object.fromEntries(
      [3, 4, 5, 6, 7, 8].map((number) => [
        number,
        {
          head: 'e'.repeat(40),
          at: Date.parse(elapsed),
          ...(number < 8 ? { escalated: true as const } : {}),
        },
      ]),
    );
    writeRefreshState(f.root, state);
    f.at(later(10));
    f.tick();
    expect(readRefreshState(f.root).verify?.['8']?.checked).toBeUndefined();
    f.at(later(15));
    f.tick();
    expect(readRefreshState(f.root).verify?.['8']?.checked).toBe(
      Date.parse(later(15)),
    );
  });

  test('checks rotate through more than five pull requests, and one is dropped after 24 hours', () => {
    const f = fixture();
    expect(f.tick()).toBe(true);
    const state = readRefreshState(f.root);
    // Pull requests the fixture does not know: each read fails and retries.
    state.verify = Object.fromEntries(
      [3, 4, 5, 6, 7, 8].map((number) => [
        String(number),
        { head: 'e'.repeat(40), at: Date.parse(elapsed) },
      ]),
    );
    state.verify['9'] = {
      head: 'e'.repeat(40),
      at: Date.parse(elapsed) - 25 * 60 * 60_000,
    };
    writeRefreshState(f.root, state);
    const tried = () =>
      [3, 4, 5, 6, 7, 8].filter((number) =>
        f.lines.some((line) =>
          line.includes(`#${number} could not check Pre-queue checks`),
        ),
      );
    f.tick();
    expect(f.lines).toContainEqual(
      expect.stringContaining('#9 Pre-queue checks check dropped'),
    );
    expect(tried()).toHaveLength(4);
    f.at('2026-12-15T08:10:00Z');
    f.tick();
    expect(tried()).toEqual([3, 4, 5, 6, 7, 8]);
    expect(readRefreshState(f.root).verify?.['9']).toBeUndefined();
  });

  test('only ignored-label runs since the reopen go to the lead after the grace, and a running run or a new head ends the wait', () => {
    const f = refreshed();
    f.draftRuns.set(f.head, [
      { id: 70, status: 'completed', run_started_at: later(1) },
    ]);
    f.runJobs.set(70, [
      job(701, 'Pre-queue checks (ignored label)', 'skipped'),
    ]);
    f.at(later(5));
    expect(f.tick()).toBe(true);
    expect(f.leads).toEqual([]);
    f.at(later(11));
    expect(f.tick()).toBe(true);
    expect(f.reruns).toEqual([]);
    expect(f.leads).toEqual([
      expect.stringMatching(
        /no Draft checks run since the reopen has the job to rerun/,
      ),
    ]);

    const moved = refreshed();
    moved.draftRuns.set(moved.head, [{ id: 80, status: 'in_progress' }]);
    moved.at(later(30));
    expect(moved.tick()).toBe(true);
    moved.pulls[0]!.head.sha = 'f'.repeat(40);
    moved.at(later(60));
    expect(moved.tick()).toBe(true);
    moved.at(later(90));
    expect(moved.tick()).toBe(true);
    expect(moved.reruns).toEqual([]);
    expect(moved.leads).toEqual([]);
  });
});

const acknowledge = (
  root: string,
  number: number,
  head: string,
  at = elapsed,
) => {
  const paths = factoryPaths({ FACTORY_HOME: root });
  const post: Runner = () => ({
    code: 0,
    stdout: JSON.stringify({ id: 900 + number, created_at: at }),
    stderr: '',
  });
  submitQueueCommand({ paths, run: post }, number, head, 'queue');
  // Mergify answered "waiting for checks": the acknowledgement watch drops the row.
  writeFileSync(join(root, 'queue-commands.json'), '[]');
};

test('a queue request recorded and acknowledged just before the close holds it, checked under the queue lock', () => {
  const { tick, land, root, pulls, writes, onRuns } = fixture();
  expect(tick()).toBe(true);
  land();
  let reads = 0;
  // The second Draft runs read is the last look before the close.
  onRuns(() => {
    if (++reads === 2) acknowledge(root, 1, pulls[0]!.head.sha);
  });
  tick();
  expect(writes).toEqual([]);
});

test.each([0, -3, 1.5])(
  'a Draft run with the odd id %s retries instead of closing',
  (id) => {
    const { tick, land, pulls, writes, draftRuns, lines } = fixture();
    expect(tick()).toBe(true);
    land();
    draftRuns.set(pulls[0]!.head.sha, [{ id, status: 'in_progress' }]);
    tick();
    expect(writes).toEqual([]);
    expect(lines).toContainEqual(
      expect.stringContaining('#1 could not finish; will retry'),
    );
  },
);

test('a queue request holds the refresh for 48 hours and only for its head', () => {
  // Past 48 hours the hold ends.
  const late = fixture();
  expect(late.tick()).toBe(true);
  acknowledge(late.root, 1, late.pulls[0]!.head.sha);
  late.land();
  expect(late.tick()).toBe(true);
  expect(late.writes).toEqual([]);
  late.at('2026-12-17T08:00:01Z');
  expect(late.tick()).toBe(true);
  expect(late.writes.slice(0, 2)).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);

  // A new head with no request of its own is not held.
  const pushed = fixture();
  expect(pushed.tick()).toBe(true);
  acknowledge(pushed.root, 1, pushed.pulls[0]!.head.sha);
  pushed.git('switch', '-q', 'clean');
  pushed.put('clean.txt', 'clean again\n');
  const head = pushed.commit('push a new head');
  pushed.git('switch', '-q', PRODUCT.base);
  pushed.pulls[0]!.head.sha = head;
  pushed.land();
  expect(pushed.tick()).toBe(true);
  expect(pushed.writes.slice(0, 2)).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);

  // A damaged request file reads as empty.
  const damaged = fixture();
  expect(damaged.tick()).toBe(true);
  writeFileSync(join(damaged.root, 'queue-requested.json'), '{not json');
  damaged.land();
  expect(damaged.tick()).toBe(true);
  expect(damaged.writes.slice(0, 2)).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});

test('recording a queue request drops requests older than 48 hours', () => {
  const { root, pulls } = fixture();
  acknowledge(root, 1, pulls[0]!.head.sha, '2026-12-12T08:00:00Z');
  acknowledge(root, 2, pulls[1]!.head.sha);
  expect(
    Object.keys(
      JSON.parse(readFileSync(join(root, 'queue-requested.json'), 'utf8')),
    ),
  ).toEqual(['2']);
});

test('renames count as one changed file, so a short second page reads as unknown and refreshes', () => {
  const f = fixture();
  expect(f.tick()).toBe(true);
  f.put(
    '.github/workflows/npm-pack.yml',
    "name: Pack\non:\n  pull_request:\n    paths: ['packages/**']\n",
  );
  // 150 files: page one has 100 rows with 50 renames, page two is missing.
  f.pulls[0]!.changed_files = 150;
  f.files.set(
    1,
    Array.from({ length: 100 }, (_, i) =>
      i < 50
        ? { filename: `docs/new-${i}.md`, previous_filename: `docs/${i}.md` }
        : `docs/${i}.md`,
    ),
  );
  f.commit('add a filtered workflow');
  expect(f.tick()).toBe(true);
  expect(f.writes.slice(0, 2)).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
});

test('a landing that adds a path filter refreshes a pull request the old unfiltered trigger ran on', () => {
  const f = fixture();
  f.put('.github/workflows/npm-pack.yml', 'name: Pack\non: [pull_request]\n');
  f.commit('an unfiltered workflow');
  expect(f.tick()).toBe(true);
  f.put(
    '.github/workflows/npm-pack.yml',
    "name: Pack\non:\n  pull_request:\n    paths: ['packages/**']\n",
  );
  f.commit('filter the workflow');
  expect(f.tick()).toBe(true);
  expect(f.writes.slice(0, 2)).toEqual([
    [1, 'closed'],
    [1, 'open'],
  ]);
  const head = f.pulls[0]!.head.sha;
  f.at(new Date(Date.parse(elapsed) + 60_000).toISOString());
  f.draftRuns.set(head, [
    { id: 88, status: 'completed', run_started_at: elapsed },
  ]);
  f.runJobs.set(88, [
    { id: 88, name: 'Build', status: 'completed', conclusion: 'success' },
  ]);
  f.staleJobs.add(88);
  expect(f.tick()).toBe(true);
  expect(f.writes.filter(([number]) => number === 1)).toHaveLength(4);
  expect(refreshQueueHold(f.root, 1, head)).toBeTruthy();
});

test('a pull request held by a queue request takes no batch slot and costs no pull read', () => {
  const { tick, land, root, pulls, writes, pullReads } = fixture();
  expect(tick()).toBe(true);
  acknowledge(root, 1, pulls[0]!.head.sha);
  land();
  expect(tick()).toBe(true);
  expect(tick()).toBe(true);
  expect(writes).toEqual([]);
  expect(pullReads.get(1) ?? 0).toBe(0);
});

describe("on GitHub's merge queue, which shows in no label (issue 166)", () => {
  onGitHubQueue();

  test('a pull request in the queue is not closed, and is refreshed once it leaves', () => {
    const { tick, land, queue, writes, notices } = fixture();
    expect(tick()).toBe(true);
    land();
    queue.set(1, 'QUEUED');
    queue.set(2, 'AWAITING_CHECKS');
    expect(tick()).toBe(true);
    expect(writes).toEqual([]);
    expect(notices).toEqual([]);

    queue.clear();
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    expect(writes).toEqual([
      [1, 'closed'],
      [1, 'open'],
    ]);
    expect(notices).toEqual([
      expect.stringMatching(/reopened.*#1.*Draft checks/),
      expect.stringMatching(/#2.*conflicts/),
    ]);
  });

  test("a pull request the queue takes after the pass's read is not closed: the queue is read again before the close", () => {
    const { tick, land, queue, queueReads, writes, afterMerge } = fixture();
    expect(tick()).toBe(true);
    land();
    afterMerge(() => queue.set(1, 'QUEUED'));
    const before = queueReads();
    expect(tick()).toBe(true);
    expect(writes).toEqual([]);
    expect(queueReads() - before).toBe(2);
  });

  test('an unreadable queue closes nothing and is tried again', () => {
    const { tick, land, failQueue, writes, notices, lines } = fixture();
    expect(tick()).toBe(true);
    land();
    failQueue(true);
    expect(tick()).toBe(false);
    expect(writes).toEqual([]);
    expect(notices).toEqual([]);
    expect(lines).toContain(
      'workflow-refresh: could not read the product base, pull requests, merge queue or refresh state',
    );
    failQueue(false);
    expect(tick()).toBe(true);
    expect(writes).toEqual([
      [1, 'closed'],
      [1, 'open'],
    ]);
  });
});
