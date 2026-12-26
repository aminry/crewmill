import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { factoryMerge, type Pull } from '../factory-merge.ts';
import { factoryPaths } from '../log.ts';
import {
  createGitHubEngine,
  GITHUB_QUEUE_ACTORS,
  githubQueueNotices,
  QUEUE_PAGE,
  QUEUE_PAGES,
} from '../merge-queue/github.ts';
import { queueEngineFromConfig } from '../merge-queue/index.ts';
import {
  SETUP_TEST_BRANCH_PREFIX,
  SETUP_TEST_MARKER_PATH,
} from '../merge-queue/setup-test.ts';
import { FACTORY, type Project } from '../project.ts';
import type { GitHubLandingQueue } from '../project-types.ts';
import type { RunResult, Runner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

// The `github` merge-queue engine against GitHub's recorded answers
// (fixtures/github-queue/README.md) and a model of GitHub's queue that gives
// answers of the same shape.

const recorded = (name: string) =>
  readFileSync(
    join(import.meta.dirname, 'fixtures/github-queue', name),
    'utf8',
  );

const REPO = 'acme/widgets';
const BASE = 'main';
const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const MERGE = 'c'.repeat(40);
const NOW = Date.parse('2026-12-25T08:00:00Z');
const CONFIG: GitHubLandingQueue = {
  engine: 'github',
  branchPrefix: 'gh-readonly-queue/',
  freezeVariable: 'MERGE_QUEUE_FREEZE',
};

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string): RunResult => ({ code: 1, stdout: '', stderr });
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

interface ModelPull {
  number: number;
  state?: 'OPEN' | 'CLOSED' | 'MERGED';
  head?: string;
  entry?: { state: string; enqueuedAt: string } | null;
  mergeCommit?: string;
  mergedBy?: string;
  mergedAt?: string;
  timeline?: Record<string, unknown>[];
}

/** GitHub's queue as the engine sees it, and every request the engine made. */
function model(
  options: {
    pulls?: ModelPull[];
    rule?: boolean;
    variables?: Record<string, string>;
    answer?: (args: string[]) => RunResult | undefined;
  } = {},
) {
  const calls: string[][] = [];
  const pulls = new Map((options.pulls ?? []).map((one) => [one.number, one]));
  const variable = (args: string[], name: string) =>
    args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  const idOf = (number: number) => `PR_kwDOAAAAAA88AAAAB${number}`;
  const byId = (id: string | undefined) =>
    [...pulls.values()].find((one) => idOf(one.number) === id);
  const node = (pull: ModelPull) => ({
    id: idOf(pull.number),
    number: pull.number,
    state: pull.state ?? 'OPEN',
    merged: pull.state === 'MERGED',
    mergedAt: pull.mergedAt ?? null,
    mergedBy: pull.mergedBy ? { login: pull.mergedBy } : null,
    headRefOid: pull.head ?? HEAD,
    mergeCommit: pull.mergeCommit ? { oid: pull.mergeCommit } : null,
    mergeQueueEntry: pull.entry
      ? { ...pull.entry, headCommit: { oid: pull.head ?? HEAD } }
      : null,
    timelineItems: { nodes: pull.timeline ?? [] },
  });
  const run: Runner = (command, args) => {
    calls.push([command, ...args]);
    const answered = options.answer?.(args);
    if (answered) return answered;
    if (args[0] === 'api' && args[1] === 'graphql') {
      const query = variable(args, 'query') ?? '';
      if (query.includes('enqueuePullRequest')) {
        const pull = byId(variable(args, 'id'));
        if (!pull) return fail('GraphQL: Could not resolve to a node');
        if (variable(args, 'head') !== (pull.head ?? HEAD))
          return fail(
            'GraphQL: The expected head OID does not match the pull request head (enqueuePullRequest)',
          );
        pull.entry = { state: 'QUEUED', enqueuedAt: at(0) };
        (pull.timeline ??= []).push({
          __typename: 'AddedToMergeQueueEvent',
          createdAt: at(0),
          actor: { login: 'dev-one' },
        });
        return ok(
          JSON.stringify({
            data: {
              enqueuePullRequest: {
                mergeQueueEntry: {
                  ...pull.entry,
                  headCommit: { oid: pull.head ?? HEAD },
                },
              },
            },
          }),
        );
      }
      if (query.includes('dequeuePullRequest')) {
        const pull = byId(variable(args, 'id'));
        if (!pull?.entry)
          return fail('GraphQL: Pull request is not in the merge queue');
        const left = pull.entry;
        pull.entry = null;
        (pull.timeline ??= []).push({
          __typename: 'RemovedFromMergeQueueEvent',
          createdAt: at(1),
          reason: 'dequeued',
          actor: { login: 'dev-one' },
          beforeCommit: { oid: OTHER },
        });
        return ok(
          JSON.stringify({
            data: { dequeuePullRequest: { mergeQueueEntry: left } },
          }),
        );
      }
      if (query.includes('mergeQueue(branch')) {
        if (options.rule === false)
          return ok(
            JSON.stringify({ data: { repository: { mergeQueue: null } } }),
          );
        const nodes = [...pulls.values()]
          .filter((one) => one.entry)
          .map((one) => ({
            state: one.entry!.state,
            pullRequest: { number: one.number },
          }));
        return ok(
          JSON.stringify({
            data: {
              repository: {
                mergeQueue: {
                  entries: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes,
                  },
                },
              },
            },
          }),
        );
      }
      if (query.includes('pullRequest(number')) {
        const pull = pulls.get(Number(variable(args, 'number')));
        return ok(
          JSON.stringify({
            data: { repository: { pullRequest: pull ? node(pull) : null } },
          }),
        );
      }
    }
    const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
    if (path === `repos/${REPO}/rules/branches/${BASE}?per_page=100`)
      return ok(
        JSON.stringify(
          options.rule === false
            ? [{ type: 'deletion', ruleset_id: 7 }]
            : [
                { type: 'deletion', ruleset_id: 7 },
                {
                  type: 'merge_queue',
                  ruleset_source_type: 'Repository',
                  ruleset_source: REPO,
                  ruleset_id: 7,
                  parameters: { merge_method: 'SQUASH' },
                },
              ],
        ),
      );
    if (path === `repos/${REPO}/rulesets/7`)
      return ok(
        JSON.stringify({ id: 7, updated_at: '2026-12-20T10:00:00.000Z' }),
      );
    const named = /^repos\/[^/]+\/[^/]+\/actions\/variables\/(\w+)$/.exec(path);
    if (named) {
      const value = options.variables?.[named[1]!];
      return value === undefined
        ? fail('gh: Not Found (HTTP 404)')
        : ok(
            JSON.stringify({
              name: named[1],
              value,
              updated_at: '2026-12-20T10:00:00Z',
            }),
          );
    }
    return fail(`unexpected ${args.join(' ')}`);
  };
  const engine = createGitHubEngine({
    repo: REPO,
    base: BASE,
    config: CONFIG,
    requiredChecks: ['CI result'],
    run,
  });
  const graphqlCalls = (kind: string) =>
    calls.filter(
      (call) =>
        call[2] === 'graphql' &&
        (variable(call.slice(1), 'query') ?? '').includes(kind),
    );
  return { engine, run, calls, pulls, graphqlCalls, variable };
}

describe('github merge-queue engine: admit and dequeue', () => {
  test('admit enqueues the pull request with the expected head and reports it queued', () => {
    const { engine, graphqlCalls, variable, pulls } = model({
      pulls: [{ number: 11 }],
    });
    expect(engine.admit({ repo: REPO, number: 11 }, HEAD)).toEqual({
      kind: 'queued',
      createdAt: at(0),
    });
    const [enqueue] = graphqlCalls('enqueuePullRequest');
    expect(variable(enqueue!.slice(1), 'id')).toBe('PR_kwDOAAAAAA88AAAAB11');
    expect(variable(enqueue!.slice(1), 'head')).toBe(HEAD);
    // The pull request number goes as a typed integer, the rest as strings.
    const read = graphqlCalls('pullRequest(number')[0]!;
    expect(read[read.indexOf('number=11') - 1]).toBe('-F');
    expect(read[read.indexOf('owner=acme') - 1]).toBe('-f');
    expect(pulls.get(11)!.entry?.state).toBe('QUEUED');
  });

  test('admit does not enqueue a head that moved, a merged or closed pull request, or one already queued', () => {
    const { engine, graphqlCalls } = model({
      pulls: [
        { number: 11, head: OTHER },
        { number: 12, state: 'MERGED', mergeCommit: MERGE },
        { number: 13, state: 'CLOSED' },
        { number: 14, entry: { state: 'AWAITING_CHECKS', enqueuedAt: at(-3) } },
      ],
    });
    expect(engine.admit({ repo: REPO, number: 11 }, HEAD)).toEqual({
      kind: 'moved',
      reason: 'its head moved',
    });
    expect(engine.admit({ repo: REPO, number: 12 }, HEAD)).toEqual({
      kind: 'moved',
      reason: 'it was merged',
    });
    expect(engine.admit({ repo: REPO, number: 13 }, HEAD)).toEqual({
      kind: 'moved',
      reason: 'it is not open',
    });
    // A lost answer: the earlier admission already holds at this head.
    expect(engine.admit({ repo: REPO, number: 14 }, HEAD)).toEqual({
      kind: 'queued',
      createdAt: at(-3),
    });
    expect(graphqlCalls('enqueuePullRequest')).toEqual([]);
  });

  test("admit reports GitHub's refusal, and marks a server error as one", () => {
    const refused = model({
      pulls: [{ number: 11 }],
      answer: (args) =>
        args.some((arg) => arg.includes('enqueuePullRequest'))
          ? fail(
              'GraphQL: Pull request is not mergeable: required status checks have not passed (enqueuePullRequest)',
            )
          : undefined,
    });
    expect(refused.engine.admit({ repo: REPO, number: 11 }, HEAD)).toEqual({
      kind: 'failed',
      error:
        'GraphQL: Pull request is not mergeable: required status checks have not passed (enqueuePullRequest)',
      serverError: false,
    });
    const down = model({
      pulls: [{ number: 11 }],
      answer: () => fail('gh: HTTP 502: Bad Gateway'),
    });
    expect(down.engine.admit({ repo: REPO, number: 11 }, HEAD)).toMatchObject({
      kind: 'failed',
      serverError: true,
    });
    // A 200 with GraphQL errors and no data is a refusal too.
    const errors = model({
      pulls: [{ number: 11 }],
      answer: (args) =>
        args.some((arg) => arg.includes('enqueuePullRequest'))
          ? ok(
              JSON.stringify({
                data: null,
                errors: [{ message: 'Merge queue is not enabled' }],
              }),
            )
          : undefined,
    });
    expect(errors.engine.admit({ repo: REPO, number: 11 }, HEAD)).toEqual({
      kind: 'failed',
      error: 'Merge queue is not enabled',
      serverError: false,
    });
  });

  test('admit and dequeue refuse a target outside the engine repository without a request', () => {
    const { engine, calls } = model();
    expect(
      engine.admit({ repo: 'acme/other', number: 11 }, HEAD),
    ).toMatchObject({ kind: 'failed' });
    expect(engine.admit({ repo: REPO, number: 0 }, HEAD)).toMatchObject({
      kind: 'failed',
    });
    expect(engine.admit({ repo: REPO, number: 11 }, 'HEAD')).toMatchObject({
      kind: 'failed',
    });
    expect(
      engine.dequeue({ repo: 'acme/other', number: 11 }, 'x'),
    ).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  test('dequeue takes a queued pull request out, and is a no-op for one already out', () => {
    const { engine, graphqlCalls, pulls } = model({
      pulls: [
        { number: 11, entry: { state: 'QUEUED', enqueuedAt: at(-2) } },
        { number: 12 },
      ],
    });
    expect(engine.dequeue({ repo: REPO, number: 11 }, 'not approved')).toEqual({
      ok: true,
    });
    expect(pulls.get(11)!.entry).toBeNull();
    expect(engine.dequeue({ repo: REPO, number: 12 }, 'not approved')).toEqual({
      ok: true,
    });
    expect(graphqlCalls('dequeuePullRequest')).toHaveLength(1);
    const refused = model({
      pulls: [{ number: 11, entry: { state: 'QUEUED', enqueuedAt: at(-2) } }],
      answer: (args) =>
        args.some((arg) => arg.includes('dequeuePullRequest'))
          ? fail('GraphQL: Resource not accessible by integration')
          : undefined,
    });
    expect(refused.engine.dequeue({ repo: REPO, number: 11 }, 'x')).toEqual({
      ok: false,
      error: 'GraphQL: Resource not accessible by integration',
    });
  });
});

describe("github merge-queue engine: GitHub's answers in the live proof", () => {
  /** Answers each request with the next recorded response of its kind. */
  const replay = (answers: Record<string, string[]>) => {
    const left = Object.fromEntries(
      Object.entries(answers).map(([kind, files]) => [kind, [...files]]),
    );
    const kindOf = (args: string[]) => {
      const query = args.find((arg) => arg.startsWith('query=')) ?? '';
      const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (query.includes('enqueuePullRequest')) return 'enqueue';
      if (query.includes('dequeuePullRequest')) return 'dequeue';
      if (query.includes('mergeQueue(branch')) return 'queue';
      if (query.includes('pullRequest(number')) return 'pull';
      if (path.includes('/rules/branches/')) return 'rules';
      if (path.includes('/rulesets/')) return 'ruleset';
      return 'other';
    };
    return (args: string[]): RunResult => {
      const kind = kindOf(args);
      // No freeze variable is set in the proof's repository.
      if (kind === 'other') return fail('gh: Not Found (HTTP 404)');
      const file = left[kind]?.shift();
      return file ? ok(recorded(file)) : fail(`no recorded ${kind} answer`);
    };
  };

  test('admit, the queue holding it, dequeue and the manual removal', () => {
    const since = Date.parse('2026-12-25T08:12:31Z');
    const { engine, graphqlCalls, variable } = model({
      answer: replay({
        pull: [
          'pull-open.json',
          'pull-queued.json',
          'pull-queued.json',
          'pull-left-manual.json',
        ],
        enqueue: ['enqueue.json'],
        queue: ['queue-one.json'],
        dequeue: ['dequeue.json'],
      }),
    });
    const head = '9e'.repeat(20);
    expect(engine.admit({ repo: REPO, number: 3 }, head)).toEqual({
      kind: 'queued',
      createdAt: '2026-12-25T08:12:32Z',
    });
    expect(
      variable(graphqlCalls('enqueuePullRequest')[0]!.slice(1), 'id'),
    ).toBe('PR_kwDOAAAAAA88AAAABAAAANA');
    expect(engine.readQueue!()).toEqual({
      ok: true,
      entries: new Map([[3, { state: 'queued' }]]),
    });
    expect(
      engine.status({ repo: REPO, number: 3 }, { inspect: true, since }),
    ).toEqual({ kind: 'queued', acked: true });
    expect(engine.dequeue({ repo: REPO, number: 3 }, 'proof')).toEqual({
      ok: true,
    });
    expect(graphqlCalls('dequeuePullRequest')).toHaveLength(1);
    // GitHub names a dequeue through the API `manual`.
    expect(
      engine.status({ repo: REPO, number: 3 }, { inspect: true, since }),
    ).toEqual({ kind: 'left', reason: 'manual' });
  });

  test("the queue is on from the recorded rules and ruleset of the proof's base", () => {
    const { engine } = model({
      answer: replay({ rules: ['rules.json'], ruleset: ['ruleset.json'] }),
    });
    expect(engine.mode()).toEqual({
      kind: 'on',
      since: Date.parse('2026-12-25T00:07:46.312-08:00'),
      freeze: { kind: 'off' },
    });
  });
});

describe('github merge-queue engine: the queue and a pull request in it', () => {
  test('readQueue reads every entry, by pull request, in one request a page', () => {
    const { engine, graphqlCalls } = model({
      pulls: [
        { number: 11, entry: { state: 'QUEUED', enqueuedAt: at(-2) } },
        {
          number: 12,
          head: OTHER,
          entry: { state: 'AWAITING_CHECKS', enqueuedAt: at(-3) },
        },
        { number: 13, entry: { state: 'LOCKED', enqueuedAt: at(-4) } },
        { number: 14 },
      ],
    });
    const read = engine.readQueue!();
    expect(read).toEqual({
      ok: true,
      entries: new Map([
        [11, { state: 'queued' }],
        [12, { state: 'checking' }],
        [13, { state: 'checking' }],
      ]),
    });
    expect(graphqlCalls('mergeQueue(branch')).toHaveLength(1);
  });

  test("readQueue reads GitHub's recorded empty queue and a branch without one as empty", () => {
    const empty = model({ answer: () => ok(recorded('queue-empty.json')) });
    expect(empty.engine.readQueue!()).toEqual({ ok: true, entries: new Map() });
    const none = model({ rule: false });
    expect(none.engine.readQueue!()).toEqual({ ok: true, entries: new Map() });
  });

  test('readQueue follows pages and fails closed on an unreadable entry, a failed read or a queue past its page limit', () => {
    const page = (number: number, next: boolean) =>
      ok(
        JSON.stringify({
          data: {
            repository: {
              mergeQueue: {
                entries: {
                  pageInfo: {
                    hasNextPage: next,
                    endCursor: next ? `cursor-${number}` : null,
                  },
                  nodes: [{ state: 'QUEUED', pullRequest: { number } }],
                },
              },
            },
          },
        }),
      );
    let pages = 0;
    const paged = model({
      answer: (args) => {
        if (!args.some((arg) => arg.includes('mergeQueue(branch'))) return;
        pages += 1;
        return page(pages, pages < 2);
      },
    });
    expect(paged.engine.readQueue!()).toEqual({
      ok: true,
      entries: new Map([
        [1, { state: 'queued' }],
        [2, { state: 'queued' }],
      ]),
    });
    const second = paged.graphqlCalls('mergeQueue(branch')[1]!;
    expect(paged.variable(second.slice(1), 'after')).toBe('cursor-1');
    expect(paged.variable(second.slice(1), 'first')).toBe(String(QUEUE_PAGE));

    let endless = 0;
    const tooLong = model({
      answer: (args) =>
        args.some((arg) => arg.includes('mergeQueue(branch'))
          ? page((endless += 1), true)
          : undefined,
    });
    expect(tooLong.engine.readQueue!()).toEqual({
      ok: false,
      error: `the merge queue holds more than ${QUEUE_PAGE * QUEUE_PAGES} entries`,
    });

    const unreadable = model({
      answer: () =>
        ok(
          JSON.stringify({
            data: {
              repository: {
                mergeQueue: {
                  entries: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      { state: 'SOMETHING_NEW', pullRequest: { number: 3 } },
                    ],
                  },
                },
              },
            },
          }),
        ),
    });
    expect(unreadable.engine.readQueue!()).toEqual({
      ok: false,
      error: 'a merge queue entry could not be read',
    });
    const down = model({ answer: () => fail('gh: HTTP 502: Bad Gateway') });
    expect(down.engine.readQueue!()).toEqual({
      ok: false,
      error: 'could not read the merge queue: gh: HTTP 502: Bad Gateway',
    });
  });

  test('status without inspect reads only the entry the caller read, and makes no request', () => {
    const { engine, calls } = model();
    const pull = { repo: REPO, number: 11 };
    expect(engine.status({ ...pull, queueEntry: { state: 'queued' } })).toEqual(
      {
        kind: 'queued',
      },
    );
    expect(
      engine.status({ ...pull, queueEntry: { state: 'checking' } }),
    ).toEqual({ kind: 'checking' });
    expect(engine.status({ ...pull, queueEntry: null })).toEqual({
      kind: 'absent',
    });
    // Labels say nothing of GitHub's queue.
    expect(engine.status({ ...pull, labels: ['queued'] })).toEqual({
      kind: 'absent',
    });
    expect(
      engine.status({ ...pull, merged: true, mergedBy: 'dev-one', head: HEAD }),
    ).toMatchObject({ kind: 'landed', byEngine: false, mergedBy: 'dev-one' });
    expect(calls).toEqual([]);
  });

  test("a recorded queue landing is the engine's, though GitHub names the enqueuer as merged_by", () => {
    const { engine, calls } = model({
      answer: () => ok(recorded('pull-landed.json')),
    });
    const pull = { repo: REPO, number: 50, merged: true };
    const landed = {
      kind: 'landed',
      byEngine: true,
      head: '5a'.repeat(20),
      sha: '6b'.repeat(20),
      mergedBy: 'dev-one',
      mergedAt: '2026-12-24T23:36:32Z',
    };
    expect(engine.status(pull, { inspect: true })).toEqual(landed);
    // A landing is final: the pass reads it once, inspected or not.
    expect(engine.status(pull, { inspect: true })).toEqual(landed);
    expect(engine.status(pull)).toEqual(landed);
    expect(calls).toHaveLength(1);
  });

  test('a landing without the queue merging it is not the engine’s', () => {
    const direct = JSON.parse(recorded('pull-landed.json')) as {
      data: {
        repository: { pullRequest: { timelineItems: { nodes: unknown[] } } };
      };
    };
    direct.data.repository.pullRequest.timelineItems.nodes = [];
    const { engine } = model({ answer: () => ok(JSON.stringify(direct)) });
    expect(
      engine.status(
        { repo: REPO, number: 50, merged: true },
        { inspect: true },
      ),
    ).toMatchObject({ kind: 'landed', byEngine: false, mergedBy: 'dev-one' });

    // Only the queue's bot removing it as merged at the landed commit counts.
    const variant = (
      change: (
        removal: Record<string, unknown>,
        pull: Record<string, unknown>,
      ) => void,
    ) => {
      const read = JSON.parse(recorded('pull-landed.json')) as {
        data: {
          repository: {
            pullRequest: Record<string, unknown> & {
              timelineItems: { nodes: Record<string, unknown>[] };
            };
          };
        };
      };
      const pull = read.data.repository.pullRequest;
      change(pull.timelineItems.nodes[1]!, pull);
      return model({ answer: () => ok(JSON.stringify(read)) }).engine.status(
        { repo: REPO, number: 50, merged: true },
        { inspect: true },
      );
    };
    expect(variant(() => undefined)).toMatchObject({ byEngine: true });
    for (const change of [
      (removal: Record<string, unknown>) => {
        removal.actor = { __typename: 'User', login: 'dev-one' };
      },
      (removal: Record<string, unknown>) => {
        // A user named like the queue is not its bot.
        removal.actor = { __typename: 'User', login: GITHUB_QUEUE_ACTORS[0] };
      },
      (removal: Record<string, unknown>) => {
        removal.actor = { login: GITHUB_QUEUE_ACTORS[0] };
      },
      (removal: Record<string, unknown>) => {
        removal.beforeCommit = { oid: OTHER };
      },
      (removal: Record<string, unknown>) => {
        removal.beforeCommit = null;
      },
      (_removal: Record<string, unknown>, pull: Record<string, unknown>) => {
        pull.mergeCommit = null;
      },
      (removal: Record<string, unknown>) => {
        removal.reason = 'manual';
      },
    ])
      expect(variant(change)).toMatchObject({ byEngine: false });
  });

  test("a recorded removal after admission is the queue's reason it left", () => {
    const { engine } = model({
      answer: () => ok(recorded('pull-failed-checks.json')),
    });
    const pull = { repo: REPO, number: 51 };
    expect(
      engine.status(pull, {
        inspect: true,
        since: Date.parse('2026-12-25T01:26:20Z'),
      }),
    ).toEqual({ kind: 'left', reason: 'failed checks' });
    // A removal from before this admission is an earlier head's.
    expect(
      engine.status(pull, {
        inspect: true,
        since: Date.parse('2026-12-25T02:30:00Z'),
        acked: false,
      }),
    ).toEqual({ kind: 'absent', acked: false });
  });

  test('status with inspect follows the entry and the latest queue event since admission', () => {
    const since = NOW;
    const { engine } = model({
      pulls: [
        { number: 11, entry: { state: 'QUEUED', enqueuedAt: at(0) } },
        { number: 12, entry: { state: 'MERGEABLE', enqueuedAt: at(0) } },
        {
          number: 13,
          timeline: [
            {
              __typename: 'AddedToMergeQueueEvent',
              createdAt: at(0),
              actor: { login: 'dev-one' },
            },
          ],
        },
        {
          number: 14,
          timeline: [
            {
              __typename: 'AddedToMergeQueueEvent',
              createdAt: at(-30),
              actor: { login: 'dev-one' },
            },
            {
              __typename: 'RemovedFromMergeQueueEvent',
              createdAt: at(-20),
              reason: 'failed_checks',
              actor: { __typename: 'Bot', login: 'github-merge-queue' },
            },
            {
              __typename: 'AddedToMergeQueueEvent',
              createdAt: at(0),
              actor: { login: 'dev-one' },
            },
          ],
        },
        {
          number: 15,
          timeline: [
            {
              __typename: 'AddedToMergeQueueEvent',
              createdAt: at(0),
              actor: { login: 'dev-one' },
            },
            {
              __typename: 'RemovedFromMergeQueueEvent',
              createdAt: at(4),
              reason: 'merge_conflict',
              actor: { __typename: 'Bot', login: 'github-merge-queue' },
            },
          ],
        },
        { number: 16 },
        { number: 17, state: 'CLOSED' },
      ],
    });
    const inspect = (number: number, acked = false) =>
      engine.status({ repo: REPO, number }, { inspect: true, since, acked });
    expect(inspect(11)).toEqual({ kind: 'queued', acked: true });
    expect(inspect(12)).toEqual({ kind: 'checking' });
    expect(inspect(13)).toEqual({ kind: 'absent', acked: true });
    expect(inspect(14)).toEqual({ kind: 'absent', acked: true });
    expect(inspect(15)).toEqual({ kind: 'left', reason: 'merge conflict' });
    expect(inspect(16)).toEqual({ kind: 'absent', acked: false });
    expect(inspect(16, true)).toEqual({ kind: 'absent', acked: true });
    expect(inspect(17)).toEqual({ kind: 'absent', acked: false });
    expect(
      engine.status({ repo: REPO, number: 16 }, { inspect: true }),
    ).toEqual({
      kind: 'unreadable',
      error: 'missing or invalid admission timestamp',
    });
    // An entry the pass already read needs no request.
    const { engine: listed, calls } = model();
    expect(
      listed.status(
        { repo: REPO, number: 11, queueEntry: { state: 'queued' } },
        { inspect: true, since },
      ),
    ).toEqual({ kind: 'queued', acked: true });
    expect(
      listed.status(
        { repo: REPO, number: 12, queueEntry: { state: 'checking' } },
        { inspect: true, since },
      ),
    ).toEqual({ kind: 'checking' });
    expect(calls).toEqual([]);
  });

  test('an unreadable pull request keeps what was already acknowledged', () => {
    const { engine } = model({
      answer: () => fail('gh: HTTP 502: Bad Gateway'),
    });
    expect(
      engine.status(
        { repo: REPO, number: 11 },
        { inspect: true, since: NOW, acked: true },
      ),
    ).toEqual({
      kind: 'unreadable',
      error: 'gh: HTTP 502: Bad Gateway',
      acked: true,
    });
    const missing = model();
    expect(
      missing.engine.status(
        { repo: REPO, number: 99 },
        { inspect: true, since: NOW },
      ),
    ).toEqual({ kind: 'unreadable', error: 'pull request 99 was not found' });
  });
});

describe('github merge-queue engine: mode, freeze, drafts and setup', () => {
  test("the queue is on while a ruleset's merge queue rule applies to the base, since the ruleset changed", () => {
    const on = model({ variables: { MERGE_QUEUE_FREEZE: '' } });
    expect(on.engine.mode()).toEqual({
      kind: 'on',
      since: Date.parse('2026-12-20T10:00:00.000Z'),
      freeze: { kind: 'off' },
    });
    const frozen = model({ variables: { MERGE_QUEUE_FREEZE: 'on' } });
    expect(frozen.engine.mode()).toMatchObject({
      kind: 'on',
      freeze: { kind: 'on' },
    });
    expect(frozen.engine.freezeState()).toEqual({ kind: 'on' });
    expect(model({ rule: false }).engine.mode()).toEqual({ kind: 'off' });
  });

  test('an unreadable rule or ruleset stops the pass instead of merging directly', () => {
    const rules = model({
      answer: (args) =>
        args.some((arg) => arg.includes('/rules/branches/'))
          ? fail('gh: HTTP 502: Bad Gateway')
          : undefined,
    });
    expect(rules.engine.mode()).toEqual({
      kind: 'unreadable',
      reason: 'could not read the rules of main: gh: HTTP 502: Bad Gateway',
    });
    const ruleset = model({
      answer: (args) =>
        args.some((arg) => arg.endsWith('/rulesets/7'))
          ? fail('gh: Not Found (HTTP 404)')
          : undefined,
    });
    expect(ruleset.engine.mode()).toEqual({
      kind: 'unreadable',
      reason: 'could not read when the merge queue ruleset 7 changed',
    });
    const garbled = model({
      answer: (args) =>
        args.some((arg) => arg.includes('/rules/branches/'))
          ? ok('{"message":"x"}')
          : undefined,
    });
    expect(garbled.engine.mode()).toEqual({
      kind: 'unreadable',
      reason: 'the rules of main are not a list',
    });
  });

  test('freeze writes and removes the freeze variable, and fails without one', () => {
    const writes: string[][] = [];
    const engine = createGitHubEngine({
      repo: REPO,
      base: BASE,
      config: CONFIG,
      requiredChecks: [],
      run: (_command, args) => {
        writes.push(args);
        if (args.includes('PATCH')) return fail('gh: Not Found (HTTP 404)');
        return ok('{}');
      },
    });
    expect(engine.freeze(true)).toEqual({ ok: true });
    expect(engine.freeze(false)).toEqual({ ok: true });
    expect(writes.map((args) => args.slice(0, 4))).toEqual([
      [
        'api',
        '--method',
        'PATCH',
        `repos/${REPO}/actions/variables/MERGE_QUEUE_FREEZE`,
      ],
      ['api', '--method', 'POST', `repos/${REPO}/actions/variables`],
      [
        'api',
        '--method',
        'DELETE',
        `repos/${REPO}/actions/variables/MERGE_QUEUE_FREEZE`,
      ],
    ]);
    const unfrozen = createGitHubEngine({
      repo: REPO,
      base: BASE,
      config: { engine: 'github', branchPrefix: 'gh-readonly-queue/' },
      requiredChecks: [],
    });
    expect(unfrozen.freeze(true)).toEqual({
      ok: false,
      error: 'no freeze variable is configured for this merge queue',
    });
    expect(unfrozen.freezeState()).toEqual({ kind: 'off' });
  });

  test("GitHub's queue branches are its drafts; a pull request from one is a look-alike", () => {
    const { engine } = model();
    expect(
      engine.isDraft({ branch: 'gh-readonly-queue/main/pr-11-' + HEAD }),
    ).toBe(true);
    expect(engine.isDraft({ branch: 'mergify/merge-queue/abc' })).toBe(false);
    expect(
      engine.isDraft({
        branch: 'gh-readonly-queue/main/pr-11-' + HEAD,
        author: 'github-merge-queue[bot]',
      }),
    ).toBe(false);
    expect(engine.kind).toBe('github');
    expect(engine.requiresCurrentBase).toBe(false);
    expect(engine.enforcesPullRules).toBe(false);
    expect(engine.branchPrefix).toBe('gh-readonly-queue/');
    expect(engine.bot).toBeUndefined();
    expect(engine.parseCommand).toBeUndefined();
    expect(engine.requiredChecks()).toEqual(['CI result']);
    expect(engine.notices).toBe(githubQueueNotices);
  });

  test('setup detects and tests the merge queue rule', async () => {
    const on = model();
    expect(await on.engine.setup.detect()).toMatchObject({
      lines: [
        `merge queue engine: github (${REPO}, on (a merge queue rule applies to main, freeze off))`,
      ],
      facts: { engine: 'github', mode: 'on' },
    });
    expect(await on.engine.setup.test()).toEqual([
      {
        name: 'merge queue (github)',
        ok: true,
        lines: ["GitHub's merge queue is on for main"],
      },
    ]);
    const off = model({ rule: false });
    expect(await off.engine.setup.test()).toMatchObject([
      { ok: false, fix: expect.stringContaining('merge queue rule') },
    ]);
  });

  test('landing.queue engine github builds this engine with the runner it is given', () => {
    const { calls } = model();
    const runner: Runner = (command, args) => {
      calls.push([command, ...args]);
      return ok('[]');
    };
    const engine = queueEngineFromConfig({
      repo: REPO,
      base: BASE,
      requiredChecks: ['CI result'],
      queue: CONFIG,
      run: runner,
    });
    expect(engine.kind).toBe('github');
    expect(engine.mode()).toEqual({ kind: 'off' });
    expect(calls).toEqual([
      ['gh', 'api', `repos/${REPO}/rules/branches/main?per_page=100`],
    ]);
  });
});

describe("the merge job with GitHub's merge queue", () => {
  const OWNER = '3c7d9fd3-3ec5-42c7-9efb-a6b10827ca31';
  const G5 = FACTORY.reviewers[0]!;
  const CHECK = FACTORY.requiredChecks[0]!;
  const project: Project = {
    ...FACTORY,
    repo: REPO,
    base: BASE,
    reviewers: [G5],
    landing: undefined,
    mergeQueue: undefined,
    landingQueue: CONFIG,
  };

  /** The merge job's GitHub: its pull requests, verdicts and checks, and the queue model. */
  function job(options: Parameters<typeof model>[0] = {}) {
    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('github-queue-job-'),
    });
    writeFileSync(join(paths.root, 'factory-merge.on'), '');
    const open: Pull[] = [];
    const closed: Pull[] = [];
    const comments: Record<
      number,
      { user: { login: string }; body: string }[]
    > = {};
    const labelCalls: string[][] = [];
    /** Each pull request's changed files, where a test reads them. */
    const files: Record<number, Record<string, unknown>[]> = {};
    const queue = model(options);
    const notices: { owner: string; message: string }[] = [];
    const desk: string[] = [];
    const run: Runner = (command, args, runOptions) => {
      if (args[0] === 'api' && args[1] === 'rate_limit')
        return ok(
          JSON.stringify({
            resources: {
              core: { limit: 5000, remaining: 4000 },
              graphql: { limit: 5000, remaining: 4000 },
            },
          }),
        );
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'merge') {
        queue.calls.push([command, ...args]);
        return ok('');
      }
      const path = args.find((arg) => arg.startsWith('repos/')) ?? '';
      const rest = path.startsWith(`repos/${REPO}/`)
        ? path.slice(`repos/${REPO}/`.length)
        : '';
      if (rest.startsWith('pulls?state=open')) return ok(JSON.stringify(open));
      if (rest.startsWith('pulls?state=closed'))
        return ok(
          JSON.stringify(
            closed.map((pull) => {
              // GitHub's closed list has neither field.
              const listed: Pull = { ...pull };
              delete listed.merged_by;
              delete listed.merged;
              return listed;
            }),
          ),
        );
      const changed = /^pulls\/(\d+)\/files/.exec(rest);
      if (changed) {
        const listed = files[Number(changed[1])];
        return listed
          ? ok(JSON.stringify([listed]))
          : fail('gh: Not Found (HTTP 404)');
      }
      const one = /^pulls\/(\d+)$/.exec(rest);
      if (one) {
        const number = Number(one[1]);
        const pull =
          open.find((it) => it.number === number) ??
          closed.find((it) => it.number === number);
        return pull
          ? ok(JSON.stringify({ merged: false, ...pull }))
          : fail('gh: Not Found (HTTP 404)');
      }
      const said = /^issues\/(\d+)\/comments/.exec(rest);
      if (said && !args.includes('POST'))
        return ok(JSON.stringify([comments[Number(said[1])] ?? []]));
      const labels = /^issues\/(\d+)\/labels/.exec(rest);
      if (labels) {
        labelCalls.push(args);
        const pull = open.find((it) => it.number === Number(labels[1]))!;
        if (args.includes('DELETE'))
          pull.labels = (pull.labels ?? []).filter(
            (label) => label.name !== 'hold',
          );
        else pull.labels = [...(pull.labels ?? []), { name: 'hold' }];
        return ok('[]');
      }
      const checks = /^commits\/([0-9a-f]{40})\/check-runs/.exec(rest);
      if (checks)
        return ok(
          JSON.stringify({
            check_runs: [
              {
                id: 1,
                name: CHECK.name,
                head_sha: checks[1],
                status: 'completed',
                conclusion: 'success',
                app: CHECK.app,
              },
            ],
          }),
        );
      if (/^compare\//.test(rest))
        return ok(
          JSON.stringify({
            status: options.rule === false ? 'ahead' : 'diverged',
            behind_by: options.rule === false ? 0 : 3,
            base_commit: { sha: OTHER },
            merge_base_commit: { sha: OTHER },
            files: [
              {
                filename: 'docs/notes/example.md',
                status: 'modified',
                additions: 1,
                deletions: 0,
                patch: '@@ -1 +1 @@\n-a\n+b',
              },
            ],
          }),
        );
      return queue.run(command, args, runOptions);
    };
    /** An approved, green, mergeable pull request at HEAD, owned by OWNER. */
    const ready = (number: number, approved = true) => {
      const pull: Pull = {
        number,
        state: 'open',
        draft: false,
        user: { login: 'dev-one' },
        created_at: at(-60),
        updated_at: at(-60),
        base: { ref: BASE },
        head: {
          ref: `backend-a/issue-${number}`,
          sha: HEAD,
          repo: { full_name: REPO },
        },
        mergeable: true,
        labels: [],
        title: `Change ${number}`,
        body: `<!-- factory-owner: ${OWNER} -->`,
      };
      open.push(pull);
      comments[number] = approved
        ? [
            {
              user: { login: project.reviewerLogin },
              body: `### G5 review of #${number} at ${HEAD}\n\n**APPROVE.**\n`,
            },
          ]
        : [];
      queue.pulls.set(number, { number });
      return pull;
    };
    /** GitHub lands the pull request: through its queue, or merged by `by` directly. */
    const land = (
      number: number,
      minutes: number,
      through: boolean,
      by = 'dev-one',
    ) => {
      const index = open.findIndex((it) => it.number === number);
      const pull =
        index >= 0 ? open.splice(index, 1)[0]! : ready(number) && open.pop()!;
      closed.push({
        ...pull,
        state: 'closed',
        merged: true,
        merged_at: at(minutes),
        updated_at: at(minutes),
        merge_commit_sha: MERGE,
        merged_by: { login: by },
      });
      const modelled = queue.pulls.get(number) ?? { number };
      queue.pulls.set(number, {
        ...modelled,
        state: 'MERGED',
        entry: null,
        mergeCommit: MERGE,
        mergedBy: by,
        mergedAt: at(minutes),
        timeline: through
          ? [
              ...(modelled.timeline ?? []),
              {
                __typename: 'RemovedFromMergeQueueEvent',
                createdAt: at(minutes),
                reason: 'merged',
                actor: { __typename: 'Bot', login: 'github-merge-queue' },
                beforeCommit: { oid: MERGE },
              },
            ]
          : (modelled.timeline ?? []),
      });
    };
    const pass = (minutes: number, taking: Project = project) =>
      factoryMerge({
        paths,
        run,
        now: new Date(at(minutes)),
        write: true,
        project: taking,
        factoryRepo: REPO,
        notify: (owner, message) => {
          notices.push({ owner, message });
          return true;
        },
        notifyDesk: (message) => {
          desk.push(message);
          return true;
        },
      });
    const enqueued = () =>
      queue
        .graphqlCalls('enqueuePullRequest')
        .map((call) => queue.variable(call.slice(1), 'id'));
    const dequeued = () =>
      queue
        .graphqlCalls('dequeuePullRequest')
        .map((call) => queue.variable(call.slice(1), 'id'));
    const idOf = (number: number) => `PR_kwDOAAAAAA88AAAAB${number}`;
    /** The setup step's test pull request, unapproved, in GitHub's queue, with these files. */
    const setupTest = (
      number: number,
      changed: Record<string, unknown>[] = [
        { filename: SETUP_TEST_MARKER_PATH, status: 'added' },
      ],
    ) => {
      const pull = ready(number, false);
      pull.head!.ref = `${SETUP_TEST_BRANCH_PREFIX}0123456789ab`;
      pull.body = '';
      files[number] = changed;
      queue.pulls.get(number)!.entry = { state: 'QUEUED', enqueuedAt: at(0) };
      return pull;
    };
    return {
      setupTest,
      files,
      open,
      closed,
      queue,
      notices,
      desk,
      labelCalls,
      ready,
      land,
      pass,
      enqueued,
      dequeued,
      idOf,
    };
  }

  test('admits an approved, green head with enqueuePullRequest, and tells its owner once GitHub holds it', () => {
    const world = job();
    world.ready(11);
    const first = world.pass(0);
    expect(first.failed).toBe(false);
    expect(first.lines.join('\n')).toContain('#11 at aaaaaaaa: queued (');
    expect(world.enqueued()).toEqual([world.idOf(11)]);
    expect(world.queue.calls.some((call) => call[1] === 'pr')).toBe(false);

    const second = world.pass(5);
    expect(second.failed).toBe(false);
    expect(world.enqueued()).toHaveLength(1);
    expect(world.notices).toEqual([
      {
        owner: OWNER,
        message: expect.stringContaining(
          "is in GitHub's merge queue: GitHub tests it on top of main",
        ),
      },
    ]);
    expect(second.lines.join('\n')).toContain(
      '#11 at aaaaaaaa: in the merge queue',
    );
  });

  test('settles a queue landing, and reports a landing it did not admit, merged directly or through the queue', () => {
    const world = job();
    world.ready(11);
    world.pass(0);
    world.pass(5);
    world.land(11, 7, true);
    world.land(13, 8, false, 'someone-else');
    world.land(14, 8, true, 'someone-else');
    const { lines, failed } = world.pass(10);
    expect(failed).toBe(false);
    expect(lines.join('\n')).toContain('#11: landed through the merge queue');
    expect(world.desk).toHaveLength(2);
    expect(world.desk).toEqual(
      expect.arrayContaining([
        `INCIDENT https://github.com/${REPO}/pull/13 landed on main as ${MERGE}, merged by someone-else, outside the factory's queue admission. Check that G5 and, where needed, G6 approved what landed, and revert it within 15 minutes if not.`,
        `INCIDENT https://github.com/${REPO}/pull/14 landed on main as ${MERGE}, merged by someone-else, outside the factory's queue admission. Check that G5 and, where needed, G6 approved what landed, and revert it within 15 minutes if not.`,
      ]),
    );
    // Each landing is reported once.
    world.pass(15);
    expect(world.desk).toHaveLength(2);
  });

  test('takes out a pull request queued without admission as an incident, and a held admitted one as its own', () => {
    const world = job();
    world.ready(11);
    world.ready(12, false);
    world.pass(0);
    world.queue.pulls.get(12)!.entry = { state: 'QUEUED', enqueuedAt: at(1) };
    world.pass(5);
    expect(world.dequeued()).toEqual([world.idOf(12)]);
    expect(world.desk).toEqual([
      expect.stringContaining(
        `INCIDENT https://github.com/${REPO}/pull/12 at aaaaaaaa was in GitHub's merge queue without the factory's admission`,
      ),
    ]);

    world.open.find((pull) => pull.number === 11)!.labels = [{ name: 'hold' }];
    world.open.find((pull) => pull.number === 11)!.updated_at = at(9);
    world.pass(10);
    expect(world.dequeued()).toEqual([world.idOf(12), world.idOf(11)]);
    expect(world.desk).toHaveLength(1);
    expect(world.notices.at(-1)).toEqual({
      owner: OWNER,
      message: expect.stringContaining(
        "was taken out of GitHub's merge queue: it has the hold label",
      ),
    });

    // Once the hold is lifted, the head is admitted afresh.
    world.open.find((pull) => pull.number === 11)!.labels = [];
    world.open.find((pull) => pull.number === 11)!.updated_at = at(14);
    world.pass(15);
    expect(world.enqueued()).toEqual([world.idOf(11), world.idOf(11)]);
  });

  test("a freeze takes the queue's pull requests out and admits nothing until it ends", () => {
    const world = job({ variables: { MERGE_QUEUE_FREEZE: 'on' } });
    world.ready(11);
    world.queue.pulls.get(11)!.entry = { state: 'QUEUED', enqueuedAt: at(0) };
    world.ready(15);
    const { lines } = world.pass(0);
    expect(lines.join('\n')).toContain('#11: held for the queue freeze');
    expect(lines.join('\n')).toContain(
      '#15 at aaaaaaaa: not queued, the merge queue is frozen',
    );
    expect(world.dequeued()).toEqual([world.idOf(11)]);
    expect(world.enqueued()).toEqual([]);
  });

  test("leaves the setup step's test in the queue, frozen or not, and does not audit its landing", () => {
    const world = job({ variables: { MERGE_QUEUE_FREEZE: 'on' } });
    world.setupTest(21);
    world.ready(11);
    world.queue.pulls.get(11)!.entry = { state: 'QUEUED', enqueuedAt: at(0) };
    const frozen = world.pass(0);
    expect(frozen.failed).toBe(false);
    expect(frozen.lines.join('\n')).toContain(
      '#21: the merge queue setup test, left in the queue',
    );
    expect(frozen.lines.join('\n')).toContain('#11: held for the queue freeze');
    // Only the other queued pull request is held and taken out.
    expect(world.dequeued()).toEqual([world.idOf(11)]);
    expect(world.desk.some((message) => message.includes('/pull/21'))).toBe(
      false,
    );

    const unfrozen = job();
    unfrozen.setupTest(21);
    const pass = unfrozen.pass(0);
    expect(pass.failed).toBe(false);
    expect(pass.lines.join('\n')).toContain(
      '#21 at aaaaaaaa: the merge queue setup test, left to the queue',
    );
    expect(unfrozen.dequeued()).toEqual([]);
    expect(unfrozen.enqueued()).toEqual([]);
    unfrozen.land(21, 3, true, 'dev-one');
    expect(unfrozen.pass(5).failed).toBe(false);
    expect(unfrozen.desk).toEqual([]);
  });

  test('takes out a look-alike of the setup test as any pull request queued without admission', () => {
    for (const changed of [
      [
        { filename: SETUP_TEST_MARKER_PATH, status: 'added' },
        { filename: 'src/app.ts', status: 'modified' },
      ],
      [
        {
          filename: SETUP_TEST_MARKER_PATH,
          status: 'renamed',
          previous_filename: 'src/app.ts',
        },
      ],
    ]) {
      const world = job();
      world.setupTest(21, changed);
      world.pass(0);
      expect(world.dequeued()).toEqual([world.idOf(21)]);
      expect(world.desk).toEqual([
        expect.stringContaining(
          `INCIDENT https://github.com/${REPO}/pull/21 at aaaaaaaa was in GitHub's merge queue without the factory's admission`,
        ),
      ]);
    }
  });

  test("a fork's pull request from a test branch is judged as any fork, without reading its files", () => {
    const world = job();
    const pull = world.setupTest(21);
    pull.head!.repo = { full_name: 'someone/widgets' };
    delete world.files[21];
    const pass = world.pass(0);
    expect(pass.lines.join('\n')).not.toContain('not judged');
    expect(world.dequeued()).toEqual([world.idOf(21)]);
  });

  test('a landed test whose files it cannot read fails the audit, which reads it again next pass', () => {
    const world = job();
    world.setupTest(21);
    world.pass(0);
    world.land(21, 3, true, 'dev-one');
    const files = world.files[21]!;
    delete world.files[21];
    const unread = world.pass(5);
    expect(unread.failed).toBe(true);
    expect(unread.lines.join('\n')).toContain(
      '#21: could not audit the closed pull request',
    );
    world.files[21] = files;
    expect(world.pass(10).failed).toBe(false);
    expect(world.desk).toEqual([]);
  });

  test('judges a test branch whose files it cannot read on a later pass, taking nothing out', () => {
    const world = job();
    const pull = world.setupTest(21);
    pull.head!.ref = `${SETUP_TEST_BRANCH_PREFIX}ba9876543210`;
    delete world.files[21];
    const pass = world.pass(0);
    expect(pass.failed).toBe(true);
    expect(pass.lines.join('\n')).toContain(
      '#21 at aaaaaaaa: not judged, could not read',
    );
    expect(world.dequeued()).toEqual([]);
    expect(world.desk).toEqual([]);
  });

  test('a head the queue took out is reported to its owner with GitHub’s reason, and not admitted again', () => {
    const world = job();
    world.ready(11);
    world.pass(0);
    world.pass(5);
    const pull = world.queue.pulls.get(11)!;
    pull.entry = null;
    pull.timeline!.push({
      __typename: 'RemovedFromMergeQueueEvent',
      createdAt: at(7),
      reason: 'failed_checks',
      actor: { __typename: 'Bot', login: 'github-merge-queue' },
      beforeCommit: { oid: OTHER },
    });
    const { lines } = world.pass(10);
    expect(lines.join('\n')).toContain(
      '#11: left the merge queue (failed checks)',
    );
    expect(lines.join('\n')).toContain(
      '#11 at aaaaaaaa: not queued, it left the merge queue (failed checks); waiting for a new head',
    );
    expect(world.notices.at(-1)).toEqual({
      owner: OWNER,
      message: expect.stringContaining(
        "left GitHub's merge queue (failed checks)",
      ),
    });
    expect(world.pass(15).failed).toBe(false);
    expect(world.enqueued()).toHaveLength(1);
    expect(world.notices).toHaveLength(2);
  });

  /** A job whose pull request reads fail while `down.on` is set. */
  const flaky = () => {
    const down = { on: false };
    const world = job({
      answer: (args) =>
        down.on && args.some((arg) => arg.includes('pullRequest(number'))
          ? fail('gh: HTTP 502: Bad Gateway')
          : undefined,
    });
    const pullReads = (number: number) =>
      world.queue
        .graphqlCalls('pullRequest(number')
        .filter((call) => call.includes(`number=${number}`)).length;
    return { world, down, pullReads };
  };

  test('a landing of its own it cannot read stays its admission and is settled once it can', () => {
    const { world, down } = flaky();
    world.ready(11);
    world.pass(0);
    world.pass(5);
    world.land(11, 7, true);
    down.on = true;
    const unread = world.pass(10);
    expect(unread.failed).toBe(true);
    expect(unread.lines.join('\n')).toContain(
      '#11: could not read its landing: gh: HTTP 502: Bad Gateway',
    );
    expect(world.desk).toEqual([]);
    down.on = false;
    const read = world.pass(15);
    expect(read.failed).toBe(false);
    expect(read.lines.join('\n')).toContain(
      '#11: landed through the merge queue',
    );
    expect(world.desk).toEqual([]);
  });

  test('a landing the audit cannot read is audited again on the next pass', () => {
    const { world, down, pullReads } = flaky();
    world.land(13, 2, false, 'someone-else');
    down.on = true;
    const unread = world.pass(5);
    expect(unread.failed).toBe(true);
    expect(unread.lines.join('\n')).toContain(
      '#13: could not read its landing: gh: HTTP 502: Bad Gateway',
    );
    // Not admitted, so it is an incident whatever the engine says of it.
    expect(world.desk).toHaveLength(1);
    down.on = false;
    const before = pullReads(13);
    expect(world.pass(10).failed).toBe(false);
    expect(pullReads(13)).toBeGreaterThan(before);
    const audited = pullReads(13);
    world.pass(15);
    expect(pullReads(13)).toBe(audited);
    expect(world.desk).toHaveLength(1);
  });

  test('a head that lands between the list and its read is settled next pass as its own', () => {
    const world = job();
    world.ready(11);
    world.pass(0);
    world.pass(5);
    // GitHub merges it after the open list was read, before the job reads it.
    const pull = world.queue.pulls.get(11)!;
    Object.assign(pull, {
      state: 'MERGED',
      entry: null,
      mergeCommit: MERGE,
      mergedBy: 'dev-one',
      mergedAt: at(9),
      timeline: [
        ...(pull.timeline ?? []),
        {
          __typename: 'RemovedFromMergeQueueEvent',
          createdAt: at(9),
          reason: 'merged',
          actor: { __typename: 'Bot', login: 'github-merge-queue' },
          beforeCommit: { oid: MERGE },
        },
      ],
    });
    const raced = world.pass(10);
    expect(raced.failed).toBe(false);
    expect(raced.lines.join('\n')).not.toContain('left the merge queue (');
    expect(world.notices).toHaveLength(1);
    world.land(11, 9, true);
    const settled = world.pass(15);
    expect(settled.lines.join('\n')).toContain(
      '#11: landed through the merge queue',
    );
    expect(world.desk).toEqual([]);
    expect(world.enqueued()).toHaveLength(1);
  });

  test('an unreadable queue stops the pass: nothing is merged or queued', () => {
    const world = job({
      answer: (args) =>
        args.some((arg) => arg.includes('mergeQueue(branch'))
          ? fail('gh: HTTP 502: Bad Gateway')
          : undefined,
    });
    world.ready(11);
    const { lines, failed } = world.pass(0);
    expect(failed).toBe(true);
    expect(lines).toContain(
      'factory-merge: could not read the merge queue: gh: HTTP 502: Bad Gateway: nothing is merged or queued this pass',
    );
    expect(world.enqueued()).toEqual([]);
  });

  test('with no merge queue rule on the base, the job merges directly, as with the queue switched off', () => {
    const world = job({ rule: false });
    world.ready(11);
    const { merged } = world.pass(0);
    expect(merged).toBe(11);
    expect(world.enqueued()).toEqual([]);
    expect(world.queue.calls.filter((call) => call[1] === 'pr')).toEqual([
      [
        'gh',
        'pr',
        'merge',
        '11',
        '--repo',
        REPO,
        '--squash',
        '--match-head-commit',
        HEAD,
      ],
    ]);
  });

  test("takes no fork: GitHub's queue lands the repository's squash message, not a fork's title alone", () => {
    const world = job();
    const pull = world.ready(16);
    pull.head = {
      ref: 'patch-1',
      sha: HEAD,
      repo: { full_name: 'outsider/widgets' },
    };
    pull.base = { ref: BASE, repo: { private: false } };
    const { lines } = world.pass(0, { ...project, forks: true });
    expect(lines.join('\n')).toContain(
      '#16 at aaaaaaaa: not merged, its branch is not in this repository',
    );
    expect(world.enqueued()).toEqual([]);
  });
});
