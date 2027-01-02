import { preQueueChecks } from '../pr-check-notices.ts';
import { refreshWorkflows } from '../workflow-refresh.ts';
import { writeRefreshState } from '../workflow-refresh-state.ts';
import { existsSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { autoQueue, queueGateStatusLine, urgentFirst } from '../auto-queue.ts';
import {
  finishSourceRefresh,
  recheckHold,
  movedSources,
  observeLandings,
  RECHECK_FILE,
  rechecks,
} from '../base-recheck.ts';
import { MAIN_RED_LABEL } from '../main-health.ts';
import { factoryPaths } from '../log.ts';
import { isLandingBase, PRODUCT } from '../project.ts';
import { watchQueueCommands } from '../queue-command.ts';
import type {
  QueueGate,
  QueueGateResult,
  QueueGateWaiting,
} from '../queue-gate.ts';
import { readQueueWaits, recordQueueWait } from '../queue-wait.ts';
import { enqueueReview, withReviews } from '../review-request.ts';
import type { Runner } from '../runner.ts';
import { baseHistory, recheckSettings } from './base-recheck-fixture.ts';

const repo = `repos/${PRODUCT.repo}`;
const owner = '69d7e7e6-eb1b-4e1d-9e5b-5cd78998abb5';
const draftHead = '1202fd6b4a08839ec2a974e50f271ba2c8f87054';
const readyHead = 'd0857a2d3f5f80f1f16cd7e12dae3362440a33e6';
const at = '2026-12-12T08:06:00Z';
const carriedHead = 'f'.repeat(40);
const ok = (value: unknown) => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: '',
});

function fixture(draft = false) {
  // Check, PR and workflow shape from the two reports on #3965.
  const number = draft ? 3951 : 3942;
  const head = draft ? draftHead : readyHead;
  const runId = draft ? 48937339885 : 48948865705;
  const checkId = 150524114018;
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('auto-queue-') });
  const pull = {
    number,
    node_id: 'PR_test',
    head: {
      sha: head,
      ref: 'builder/issue',
      repo: { full_name: PRODUCT.repo },
    },
    base: { ref: PRODUCT.base },
    draft,
    state: 'open',
    mergeable: true,
    labels: [] as { name: string }[],
    body: `<!-- factory-owner: ${owner} -->\n\n## Proof plan\n\n- Run the palette spec.\n\n## Verification\n\n- Palette: 36/36 on \`${head}\`.\n`,
  };
  const world = {
    closed: false,
    pull,
    gate: 'SUCCESS',
    missingGate: false,
    missingRollup: false,
    manyContexts: false,
    truncatedGate: false,
    gateStatus: 'COMPLETED',
    dispatchFails: false,
    approvalAt: at,
    missingDraftChecks: false,
    gatePr: number,
    checkHead: null as string | null,
    draftChecks: 'success',
    coverage: 'success',
    preQueueChecks: 'success' as string | null,
    workflowHead: undefined as string | undefined,
    useMergify: true,
    coreRemaining: 4_900,
    workflowConclusion: undefined as string | undefined,
    heavy: undefined as string | undefined,
    runOffset: 0,
    attempt: 1,
    runStarted: '2026-12-12T08:00:00Z',
    interveningCancellation: false,
    firstRunStarted: undefined as string | undefined,
    carried: false,
    event: 123,
    overrides: {} as Partial<typeof pull>,
    loseReply: false,
    afterReady: () => {},
    reads: 0,
    writes: [] as string[],
    comments: [] as {
      id: number;
      body: string;
      user: { login: string };
      createdAt?: string;
    }[],
    reviewedHead: head,
    /** Text after the generated approval's verdict word, such as its findings. */
    reviewText: '',
    /** The issues GitHub closes when the pull request lands. */
    closing: [] as number[],
    /** GitHub's total of closing references, when it is more than the page. */
    closingTotal: undefined as number | undefined,
    /** When GitHub records the pull request's base change, if it changed. */
    baseChangedAt: undefined as string | undefined,
    committed: '2026-12-12T07:00:00Z',
    /** GitHub refuses label writes. */
    labelFails: false,
    /** Explicit workflow runs and their jobs, when a test needs distinct per-run job IDs. */
    customRuns: undefined as
      | {
          id: number;
          attempt?: number;
          created_at: string;
          status?: string;
          conclusion: string | null;
          jobs: {
            id?: number;
            name: string;
            status: string;
            conclusion: string | null;
            steps?: { name: string }[];
          }[];
        }[]
      | undefined,
  };
  const run = vi.fn<Runner>((command, args, options) => {
    expect(command).toBe('gh');
    const endpoint = args[1]!;
    if (endpoint === 'rate_limit')
      return ok({
        resources: { core: { limit: 5_000, remaining: world.coreRemaining } },
      });
    if (endpoint === `${repo}/actions/variables?per_page=100`)
      return ok({
        variables: [
          {
            name: PRODUCT.mergeQueue.variable,
            value: world.useMergify ? PRODUCT.mergeQueue.value : 'train',
            updated_at: at,
          },
        ],
      });
    if (endpoint.startsWith(`${repo}/pulls?state=open`))
      return ok(world.closed ? [] : [pull]);
    if (endpoint === 'graphql') {
      if (args.some((arg) => arg.startsWith('query=mutation'))) {
        world.writes.push('ready');
        pull.draft = false;
        world.afterReady();
        return ok({
          data: {
            markPullRequestReadyForReview: {
              pullRequest: {
                number,
                isDraft: false,
                headRefOid: pull.head.sha,
              },
            },
          },
        });
      }
      expect(args.join(' ')).toContain(`appId: ${PRODUCT.reviewGates.appId}`);
      return ok({
        data: {
          repository: {
            [`p${number}`]: {
              mergeable: pull.mergeable ? 'MERGEABLE' : 'CONFLICTING',
              closingIssuesReferences: {
                totalCount: world.closingTotal ?? world.closing.length,
                nodes: world.closing.map((closes) => ({ number: closes })),
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: world.checkHead ?? pull.head.sha,
                      statusCheckRollup: world.missingRollup
                        ? null
                        : {
                            contexts: {
                              nodes: [],
                              pageInfo: {
                                hasNextPage: world.manyContexts,
                                endCursor: 'next',
                              },
                            },
                          },
                      checkSuites: {
                        pageInfo: { hasPreviousPage: world.truncatedGate },
                        nodes: [
                          {
                            checkRuns: {
                              pageInfo: { hasPreviousPage: false },
                              nodes: world.missingGate
                                ? []
                                : [
                                    {
                                      databaseId: checkId,
                                      externalId: String(world.gatePr),
                                      conclusion: world.gate,
                                      status: world.gateStatus,
                                      summary: world.carried
                                        ? `- G5 carried from ${carriedHead}`
                                        : `The reviews #${number} needs approve ${pull.head.sha}.`,
                                    },
                                  ],
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      });
    }
    if (
      endpoint.startsWith(`${repo}/actions/workflows/draft-checks.yml/runs?`)
    ) {
      expect(new URLSearchParams(endpoint.split('?')[1]).get('head_sha')).toBe(
        pull.head.sha,
      );
      if (world.missingDraftChecks)
        return ok({ total_count: 0, workflow_runs: [] });
      if (world.customRuns) {
        const runs = world.customRuns.map((entry) => ({
          id: entry.id,
          run_attempt: entry.attempt ?? 1,
          path: '.github/workflows/draft-checks.yml',
          created_at: entry.created_at,
          event: 'pull_request',
          head_sha: world.workflowHead ?? pull.head.sha,
          head_branch: pull.head.ref,
          head_repository: { full_name: PRODUCT.repo },
          pull_requests: [{ number }],
          status: entry.status ?? 'completed',
          conclusion: entry.conclusion,
        }));
        return ok({ total_count: runs.length, workflow_runs: runs });
      }
      const latest = {
        id: runId + world.runOffset,
        run_attempt: world.attempt,
        path: '.github/workflows/draft-checks.yml',
        created_at: world.runStarted,
        event: 'pull_request',
        head_sha: world.workflowHead ?? pull.head.sha,
        head_branch: pull.head.ref,
        head_repository: { full_name: PRODUCT.repo },
        pull_requests: [{ number }],
        status:
          world.preQueueChecks === 'in_progress' ? 'in_progress' : 'completed',
        conclusion:
          world.preQueueChecks === 'in_progress'
            ? null
            : (world.workflowConclusion ??
              (world.preQueueChecks === 'failure'
                ? 'failure'
                : world.draftChecks)),
      };
      const runs = world.firstRunStarted
        ? [
            latest,
            {
              ...latest,
              id: runId - 2,
              created_at: world.firstRunStarted,
              status: 'completed',
              conclusion: 'success',
            },
          ]
        : [latest];
      if (world.interveningCancellation)
        runs.push(
          { ...latest, id: runId - 1, conclusion: 'cancelled' },
          { ...latest, id: runId + 1, conclusion: 'skipped' },
        );
      return ok({ total_count: runs.length, workflow_runs: runs });
    }
    if (world.customRuns) {
      const match = world.customRuns.find(
        (entry) =>
          endpoint ===
          `${repo}/actions/runs/${entry.id}/attempts/${entry.attempt ?? 1}/jobs?per_page=100`,
      );
      if (match)
        return ok({ total_count: match.jobs.length, jobs: match.jobs });
    }
    const earlierRun =
      endpoint ===
      `${repo}/actions/runs/${runId - 2}/attempts/1/jobs?per_page=100`;
    if (
      earlierRun ||
      endpoint ===
        `${repo}/actions/runs/${runId + world.runOffset}/attempts/${world.attempt}/jobs?per_page=100`
    ) {
      const preQueueChecks = earlierRun ? 'success' : world.preQueueChecks;
      return ok({
        total_count:
          (preQueueChecks === null ? 2 : 3) + Number(world.heavy !== undefined),
        jobs: [
          ...(world.heavy === undefined
            ? []
            : [
                {
                  name: 'Requested suite',
                  status: 'completed',
                  conclusion: earlierRun ? 'success' : world.heavy,
                },
              ]),
          {
            id: number,
            name: 'Draft checks',
            status: 'completed',
            conclusion: earlierRun ? 'success' : world.draftChecks,
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: earlierRun ? 'success' : world.coverage,
          },
          ...(preQueueChecks === null
            ? []
            : [
                {
                  name: 'Pre-queue checks',
                  status:
                    preQueueChecks === 'in_progress'
                      ? 'in_progress'
                      : 'completed',
                  conclusion:
                    preQueueChecks === 'in_progress' ? null : preQueueChecks,
                },
              ]),
        ],
      });
    }
    if (endpoint === `${repo}/pulls/${number}`) {
      world.reads++;
      return ok({ ...pull, ...(world.reads >= 2 ? world.overrides : {}) });
    }
    if (endpoint === `${repo}/issues/${number}/events?per_page=100`)
      return ok([
        [
          { event: 'labeled', id: world.event, label: { name: 'dequeued' } },
          ...(world.baseChangedAt
            ? [{ event: 'base_ref_changed', created_at: world.baseChangedAt }]
            : []),
        ],
      ]);
    if (endpoint === `${repo}/git/commits/${pull.head.sha}`)
      return ok({ committer: { date: world.committed } });
    if (endpoint === `${repo}/issues/${number}/comments?per_page=100`) {
      const comments = world.reviewedHead
        ? [
            {
              body: `### G5 review of #${number} at ${world.reviewedHead}\n\n**APPROVE**\n${world.reviewText}`,
              author: PRODUCT.owner,
              at: world.approvalAt,
            },
          ]
        : [];
      comments.push(
        ...world.comments.map(({ body, user, createdAt }) => ({
          body,
          author: user.login,
          at: createdAt ?? at,
        })),
      );
      return {
        ...ok(null),
        stdout: comments.map((item) => JSON.stringify(item)).join('\n'),
      };
    }
    if (endpoint.startsWith(`${repo}/issues/${number}/comments?since=`))
      return ok([world.comments]);
    if (
      endpoint === `${repo}/issues/${number}/comments` &&
      args.includes('POST')
    )
      throw new Error('gh method flags normally precede the endpoint');
    if (
      endpoint === '--method' &&
      args[2] === 'POST' &&
      args[3] === `${repo}/issues/${number}/comments`
    ) {
      const body = args[5]!.slice('body='.length);
      const id = 7647862833 + world.comments.length;
      world.writes.push(body);
      world.comments.push({ id, body, user: { login: PRODUCT.owner } });
      return world.loseReply
        ? { code: 1, stdout: '', stderr: 'lost reply' }
        : ok({ id, created_at: at });
    }
    if (
      endpoint === '--method' &&
      args[2] === 'POST' &&
      args[3] ===
        `${repo}/actions/workflows/${PRODUCT.workflows.reviewGates}/dispatches`
    ) {
      expect(args.slice(4)).toEqual([
        '-f',
        `ref=${PRODUCT.base}`,
        '-f',
        `inputs[pr]=${number}`,
      ]);
      world.writes.push('dispatch');
      return world.dispatchFails
        ? { code: 1, stdout: '', stderr: 'lost response' }
        : ok(null);
    }
    if (endpoint.includes('/reactions?'))
      return ok([[{ user: { login: PRODUCT.mergeQueue.bot }, content: '+1' }]]);
    if (
      endpoint === '--method' &&
      args[3]?.startsWith(`${repo}/issues/${number}/labels`)
    ) {
      if (world.labelFails) return { code: 1, stdout: '', stderr: 'HTTP 502' };
      world.writes.push(
        `label ${args[2]}${args[3].slice(`${repo}/issues/${number}/labels`.length)}${options?.input ? ` ${options.input}` : ''}`,
      );
      return ok([]);
    }
    throw new Error(`unexpected API request: ${args.join(' ')}`);
  });
  const notice = vi.fn(() => true);
  const out = vi.fn();
  const pass = (
    write = true,
    extra: Partial<Parameters<typeof autoQueue>[0]> = {},
  ) => autoQueue({ paths, run, out, write, now: new Date(at), ...extra });
  const watch = () =>
    watchQueueCommands({
      paths,
      run,
      write: true,
      now: new Date(at),
      out,
      owner: () => null,
      notify: () => true,
      notifyBuilder: notice,
    });
  return { world, paths, run, pass, watch, notice, out };
}

describe('automatic initial product queue requests', () => {
  test('a manual pass after escalation clears the old green hold and queues on the next automatic pass', () => {
    const { paths, world, pass, run } = fixture();
    const base = 'b'.repeat(40);
    const { number, head } = world.pull;
    writeRefreshState(paths.root, {
      base,
      work: [],
      closed: {},
      verify: {
        [number]: { head: head.sha, at: Date.parse(at), escalated: true },
      },
    });
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
    const retry = new Date(Date.parse(at) + 20 * 60_000);
    expect(
      refreshWorkflows({
        root: paths.root,
        checkout: paths.root,
        base,
        now: () => retry,
        notify: () => true,
        lead: () => true,
        out: () => {},
        run: (cmd, args, options) => {
          const endpoint = args[1]!;
          if (endpoint === repo + '/pulls/' + number) return ok(world.pull);
          if (
            endpoint.startsWith(
              repo + '/actions/workflows/draft-checks.yml/runs?',
            )
          )
            return ok({
              total_count: 1,
              workflow_runs: [
                {
                  id: 50,
                  head_sha: head.sha,
                  status: 'completed',
                  run_started_at: retry.toISOString(),
                },
              ],
            });
          if (endpoint === repo + '/actions/runs/50/jobs?per_page=100')
            return ok({
              jobs: [
                {
                  id: 501,
                  name: 'Pre-queue checks',
                  status: 'completed',
                  conclusion: 'success',
                },
              ],
            });
          return run(cmd, args, options);
        },
      }),
    ).toBe(true);
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('a head GitHub would close a Part-of issue with is not queued, and its owner is told once', () => {
    const { world, pass, notice, out } = fixture();
    world.pull.body +=
      '\nPart of #9685\nNo-task: the full PR will close #9685.\n';
    world.closing = [9685];
    const told = { notify: notice };
    expect(pass(true, told)).toBe(true);
    expect(pass(true, told)).toBe(true);
    expect(world.writes).toEqual([]);
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      owner,
      expect.stringMatching(/is not queued: GitHub would close #9685/),
    );
    expect(out).toHaveBeenCalledWith(
      expect.stringMatching(/^auto-queue: #3942 at [0-9a-f]{40}: not queued:/),
    );
    // Reworded: the closing reference is gone and the head queues.
    world.closing = [];
    expect(pass(true, told)).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  describe('an approval that lists fold-in items', () => {
    const foldIns =
      '\n## Findings\n\n1. [new] [fold-in] src/a.ts:12 rename the helper\n2. [new] [optional] src/b.ts:3 a shorter name\n';
    const newHead = 'c'.repeat(40);
    const release = (head: string, login = PRODUCT.owner) => ({
      id: 7650000001,
      body: `land-as-is ${head}: fold-ins deferred\n\n<!-- factory-land-as-is: ${head} -->`,
      user: { login },
      createdAt: '2026-12-12T08:01:00Z',
    });

    test('holds its exact head, and its owner is told once', () => {
      const { world, pass, notice, out } = fixture();
      world.reviewText = foldIns;
      const told = { notify: notice };
      expect(pass(true, told)).toBe(true);
      expect(pass(true, told)).toBe(true);
      expect(world.writes).toEqual([]);
      expect(notice).toHaveBeenCalledExactlyOnceWith(
        owner,
        `#3942 at ${readyHead} is approved, fold-ins pending: 1 from G5, so it is not queued. Push the fold-in items; the new head is queued once its approval carries or is given again. If the lead defers them, the lead runs crewmill land-as-is on this exact head.`,
      );
      expect(out).toHaveBeenCalledWith(
        `auto-queue: #3942 at ${readyHead}: not queued: approved, fold-ins pending: 1 from G5`,
      );
    });

    test('a newer head queues once it is approved again', () => {
      const { world, pass } = fixture();
      world.reviewText = foldIns;
      expect(pass()).toBe(true);
      expect(world.writes).toEqual([]);
      // The fold-in approval of the earlier head stays on the pull request.
      world.comments.push({
        id: 7650000002,
        body: `### G5 review of #3942 at ${readyHead}\n\n**APPROVE**\n${foldIns}`,
        user: { login: PRODUCT.owner },
        createdAt: '2026-12-12T07:58:00Z',
      });
      world.pull.head.sha = newHead;
      world.reviewedHead = newHead;
      world.reviewText = '';
      expect(pass()).toBe(true);
      expect(world.writes).toEqual(['@mergifyio queue']);
    });

    test('a newer head whose approval carries queues', () => {
      // The fold-in approval names the earlier head, and Review gates passed
      // the new one with that approval carried.
      const { world, pass } = fixture();
      world.reviewedHead = carriedHead;
      world.reviewText = foldIns;
      world.carried = true;
      expect(pass()).toBe(true);
      expect(world.writes).toEqual(['@mergifyio queue']);
    });

    test('the lead releasing that exact head queues it', () => {
      const { world, pass } = fixture();
      world.reviewText = foldIns;
      world.comments = [release(readyHead)];
      expect(pass()).toBe(true);
      expect(world.writes).toEqual(['@mergifyio queue']);
    });

    test('a fold-in approval posted after the release still holds', () => {
      const { world, pass } = fixture();
      world.reviewText = foldIns;
      world.comments = [
        release(readyHead),
        {
          id: 7650000006,
          body: `g6-approved ${readyHead}\n\n**APPROVE**\n${foldIns}`,
          user: { login: PRODUCT.owner },
          createdAt: '2026-12-12T08:02:00Z',
        },
      ];
      expect(pass()).toBe(true);
      expect(world.writes).toEqual([]);
    });

    test.each([
      ['an older head', () => release(carriedHead)],
      ['another login', () => release(readyHead, 'someone-else')],
      [
        'a quote inside another comment',
        () => ({
          ...release(readyHead),
          body: `Context.\n\n${release(readyHead).body}`,
        }),
      ],
    ])('a release of %s does not', (_case, comment) => {
      const { world, pass } = fixture();
      world.reviewText = foldIns;
      world.comments = [comment()];
      expect(pass()).toBe(true);
      expect(world.writes).toEqual([]);
    });

    test('a later approval of the same head without fold-ins queues it', () => {
      const { world, pass } = fixture();
      world.comments = [
        {
          id: 7650000003,
          body: `### G5 review of #3942 at ${readyHead}\n\n**APPROVE**\n${foldIns}`,
          user: { login: PRODUCT.owner },
          createdAt: '2026-12-12T07:50:00Z',
        },
      ];
      // The fixture's own approval comes first; put the fold-in one last.
      world.reviewText = foldIns;
      expect(pass()).toBe(true);
      expect(world.writes).toEqual([]);
      world.reviewText = '';
      world.comments.push({
        id: 7650000004,
        body: `### G5 review of #3942 at ${readyHead}\n\n**APPROVE**\n`,
        user: { login: PRODUCT.owner },
        createdAt: '2026-12-12T07:59:00Z',
      });
      expect(pass()).toBe(true);
      expect(world.writes).toEqual(['@mergifyio queue']);
    });
  });

  test('a head whose closing references GitHub cut short is not queued until they are read whole', () => {
    const { world, pass, out } = fixture();
    world.closing = Array.from({ length: 25 }, (_, i) => 7000 + i);
    world.closingTotal = 26;
    expect(pass(true)).toBe(true);
    expect(world.writes).toEqual([]);
    expect(out).toHaveBeenCalledWith(
      expect.stringMatching(
        /not queued: could not read the issues it closes on landing; will retry$/,
      ),
    );
    world.closing = [];
    world.closingTotal = undefined;
    expect(pass(true)).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('queue admission reads the Review gates result without paging unrelated check contexts', () => {
    const { world, pass, run } = fixture();
    world.manyContexts = true;
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
    const queries = run.mock.calls.filter(([, args]) => args[1] === 'graphql');
    expect(queries).toHaveLength(1);
    expect(queries[0][1].join(' ')).toContain(
      'contexts(first: 1) { __typename }',
    );
  });

  test('requests once per head, notifies the builder once when queued, and resets on a new head', () => {
    const { world, pass, watch, notice } = fixture();
    expect(pass()).toBe(true);
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
    world.pull.labels = [{ name: 'queued' }];
    expect(watch()).toBe(true);
    expect(watch()).toBe(true);
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      owner,
      expect.stringContaining(
        `Mergify queued ${PRODUCT.repo}#3942 at ${readyHead}`,
      ),
    );
    world.pull.labels = [];
    world.reviewedHead = 'b'.repeat(40);
    world.pull.head.sha = world.reviewedHead;
    world.comments = [];
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue', '@mergifyio queue']);
  });

  test('queues a cherry-picked fix into a release branch, but not one retargeted since it was listed', () => {
    // Release flow (issue 505): fixes land on release/N through its own queue.
    const release = fixture();
    release.world.pull.base = { ref: 'release/25' };
    expect(release.pass()).toBe(true);
    expect(release.world.writes).toEqual(['@mergifyio queue']);
    const moved = fixture();
    moved.world.pull.base = { ref: 'release/25' };
    moved.world.overrides = { base: { ref: PRODUCT.base } };
    expect(moved.pass()).toBe(true);
    expect(moved.world.writes).toEqual([]);
    const other = fixture();
    other.world.pull.base = { ref: 'feature/x' };
    expect(other.pass()).toBe(true);
    expect(other.world.writes).toEqual([]);
  });

  test.each([
    ['onto a release branch', 'release/25'],
    ['back onto the main base', PRODUCT.base],
  ])(
    'does not queue a pull request retargeted %s after its review, though every read shows the new base',
    (_case, base) => {
      // The approval (07:45) and the head (07:00) were checked against the old base.
      const moved = fixture();
      moved.world.pull.base = { ref: base };
      moved.world.approvalAt = '2026-12-12T07:45:00Z';
      moved.world.baseChangedAt = '2026-12-12T07:50:00Z';
      expect(moved.pass()).toBe(true);
      expect(moved.world.writes).toEqual([]);
      expect(moved.out.mock.calls.flat().join('\n')).toContain(
        'its base changed at 2026-12-12T07:50:00.000Z',
      );
      // The refusal holds for that head without reading again.
      const calls = moved.run.mock.calls.length;
      expect(moved.pass()).toBe(true);
      expect(
        moved.run.mock.calls
          .slice(calls)
          .some(([, args]) => args[1]?.endsWith('/git/commits/' + readyHead)),
      ).toBe(false);
      // A head made after the retarget still rests on the earlier review.
      const carried = fixture();
      carried.world.pull.base = { ref: base };
      carried.world.approvalAt = '2026-12-12T07:45:00Z';
      carried.world.baseChangedAt = '2026-12-12T07:50:00Z';
      carried.world.committed = '2026-12-12T07:55:00Z';
      expect(carried.pass()).toBe(true);
      expect(carried.world.writes).toEqual([]);
      // Retargeted before the head was made and before any review: queued.
      const early = fixture();
      early.world.pull.base = { ref: base };
      early.world.approvalAt = '2026-12-12T07:45:00Z';
      early.world.baseChangedAt = '2026-12-12T06:30:00Z';
      expect(early.pass()).toBe(true);
      expect(early.world.writes).toEqual(['@mergifyio queue']);
    },
  );

  test('a landing base is the base or exactly one release branch', () => {
    for (const ref of [PRODUCT.base, 'release/25', 'release/2026.12-rc_1'])
      expect(isLandingBase(ref)).toBe(true);
    for (const ref of [
      'release/',
      'release/a/b',
      'release/..',
      'release/a..b',
      'release/.',
      'release/-x',
      'release/_25',
      'releases/25',
      'release-25',
      `release/${'x'.repeat(41)}`,
      undefined,
    ])
      expect(isLandingBase(ref)).toBe(false);
  });

  test.each([false, true])(
    'recovers a lost gate just once, queued label %s',
    (queued) => {
      const { world, pass } = fixture();
      world.missingGate = true;
      world.approvalAt = '2026-12-12T07:45:00Z';
      if (queued) world.pull.labels = [{ name: 'queued' }];
      else
        world.comments.push({
          body: '@mergifyio queue',
          id: 42,
          user: { login: PRODUCT.owner },
          createdAt: '2026-12-12T07:52:00Z',
        });
      expect(pass(false)).toBe(true);
      expect(world.writes).toEqual([]);
      expect(pass()).toBe(true);
      expect(pass()).toBe(true);
      expect(world.writes).toEqual(['dispatch']);
    },
  );

  test.each([
    'at the 15-minute boundary',
    'no queue request',
    'untrusted queue request',
    'a later dequeue',
    'hold',
    'stale approval',
    'later changes verdict',
    'stale check head',
    'unverified check list',
    'an existing red check',
    'an existing pending check',
  ])('leaves missing gate recovery alone with %s', (reason) => {
    const { world, pass } = fixture();
    world.missingGate = true;
    world.approvalAt = '2026-12-12T07:45:00Z';
    world.pull.labels = [{ name: 'queued' }];
    if (reason === 'at the 15-minute boundary')
      world.approvalAt = '2026-12-12T07:51:00Z';
    if (reason === 'no queue request' || reason === 'untrusted queue request')
      world.pull.labels = [];
    if (
      reason === 'untrusted queue request' ||
      reason === 'a later dequeue' ||
      reason === 'later changes verdict'
    ) {
      const body =
        reason === 'untrusted queue request'
          ? '@mergifyio queue'
          : reason === 'a later dequeue'
            ? '@mergifyio dequeue'
            : `### G5 review of #3942 at ${readyHead}\n\n**CHANGES**`;
      world.comments.push({
        body,
        id: 42,
        user: {
          login: reason === 'untrusted queue request' ? 'other' : PRODUCT.owner,
        },
        createdAt: '2026-12-12T07:58:00Z',
      });
    }
    if (reason === 'hold') world.pull.labels.push({ name: 'hold' });
    if (reason === 'stale approval') world.reviewedHead = carriedHead;
    if (reason === 'stale check head') world.checkHead = carriedHead;
    if (reason === 'unverified check list') world.truncatedGate = true;
    if (
      reason === 'an existing red check' ||
      reason === 'an existing pending check'
    ) {
      world.missingGate = false;
      world.gate = 'FAILURE';
    }
    if (reason === 'an existing pending check')
      world.gateStatus = 'IN_PROGRESS';
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
  });

  test.each([false, true])(
    'recovers a missing gate on a release pull request, but not one retargeted during the pull read: %s',
    (retargeted) => {
      const { world, pass, run } = fixture();
      world.missingGate = true;
      world.approvalAt = '2026-12-12T07:45:00Z';
      world.pull.labels = [{ name: 'queued' }];
      world.pull.base = { ref: 'release/25' };
      const baseRun = run.getMockImplementation()!;
      run.mockImplementation((...args) => {
        if (retargeted && args[1][1] === `${repo}/pulls/3942`)
          world.pull.base = { ref: PRODUCT.base };
        return baseRun(...args);
      });
      expect(pass()).toBe(true);
      expect(world.writes).toEqual(retargeted ? [] : ['dispatch']);
    },
  );

  test('does not dispatch when the gate appears during the final pull read', () => {
    const { world, pass, run } = fixture();
    world.missingGate = true;
    world.approvalAt = '2026-12-12T07:45:00Z';
    world.pull.labels = [{ name: 'queued' }];
    const baseRun = run.getMockImplementation()!;
    run.mockImplementation((...args) => {
      if (args[1][1] === `${repo}/pulls/3942`) world.missingGate = false;
      return baseRun(...args);
    });
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
  });

  test('a lost dispatch response is recorded once and a new approved head can recover', () => {
    const { world, pass } = fixture();
    world.missingGate = true;
    world.missingRollup = true;
    world.approvalAt = '2026-12-12T07:45:00Z';
    world.pull.labels = [{ name: 'queued' }];
    world.dispatchFails = true;
    expect(pass()).toBe(false);
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['dispatch']);
    world.dispatchFails = false;
    world.pull.head.sha = carriedHead;
    world.reviewedHead = carriedHead;
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['dispatch', 'dispatch']);
  });

  test('marks the verified, approved draft ready before posting the bare command', () => {
    const { world, pass } = fixture(true);
    expect(pass(false)).toBe(true);
    expect(world.writes).toEqual([]);
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['ready', '@mergifyio queue']);
  });

  test.each(['## Results', ''])(
    'promotes an approved draft with results heading %j',
    (heading) => {
      const { world, pass } = fixture(true);
      world.pull.body = world.pull.body.replace('## Verification', heading);
      expect(pass()).toBe(true);
      expect(world.writes).toEqual(['ready', '@mergifyio queue']);
    },
  );

  test.each(['hold', 'do-not-queue', 'blocked', 'dequeued', 'queued'])(
    'skips the %s label',
    (name) => {
      const { world, pass } = fixture();
      world.pull.labels = [{ name }];
      expect(pass()).toBe(true);
      expect(world.writes).toEqual([]);
    },
  );

  test('a stale dequeue label expires on a new head, and a new dequeue label event applies to that head', () => {
    const { world, pass } = fixture();
    world.pull.labels = [{ name: 'dequeued' }];
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
    world.pull.head.sha = 'c'.repeat(40);
    world.event++;
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
    world.pull.head.sha = 'd'.repeat(40);
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('observes a dequeue even after this pass already requested the old head', () => {
    const { world, pass } = fixture();
    expect(pass()).toBe(true);
    world.pull.labels = [{ name: 'dequeued' }];
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
    world.pull.head.sha = 'e'.repeat(40);
    world.runStarted = '2026-12-12T08:07:00Z';
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue', '@mergifyio queue']);
  });

  test.each([
    'wrong gate PR',
    'red gate',
    'missing Review gates',
    'missing Draft checks',
    'stale gate head',
    'red Draft checks',
    'conflict',
    'no G5 verdict',
    'carried G5',
    'proof plan approval only',
    'stale G5 approval',
    'hold',
    'fork',
  ] as const)('does not mark a draft ready with %s', (guard) => {
    const { world, pass } = fixture(true);
    if (guard === 'wrong gate PR') world.gatePr++;
    if (guard === 'red gate') world.gate = 'FAILURE';
    if (guard === 'missing Review gates') world.missingGate = true;
    if (guard === 'missing Draft checks') world.missingDraftChecks = true;
    if (guard === 'stale gate head') world.checkHead = readyHead;
    if (guard === 'red Draft checks') world.draftChecks = 'failure';
    if (guard === 'conflict') world.pull.mergeable = false;
    if (guard === 'no G5 verdict') world.reviewedHead = '';
    if (guard === 'carried G5') world.carried = true;
    if (guard === 'proof plan approval only') {
      world.comments = [
        {
          id: 7650000000,
          user: { login: PRODUCT.owner },
          body: `### G5 proof-plan review of #${world.pull.number} at ${world.pull.head.sha}\n\n**PROOF PLAN APPROVED**`,
        },
      ];
      world.reviewedHead = '';
    }
    if (guard === 'stale G5 approval') world.reviewedHead = readyHead;
    if (guard === 'hold') world.pull.labels.push({ name: 'hold' });
    if (guard === 'fork') world.pull.head.repo.full_name = 'someone/fork';
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
  });

  test('re-reads the head and blocking labels after marking ready', () => {
    const { world, pass } = fixture(true);
    world.afterReady = () => {
      world.overrides = { head: { ...world.pull.head, sha: readyHead } };
    };
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['ready']);
    const held = fixture();
    held.world.overrides = { labels: [{ name: 'hold' }] };
    expect(held.pass()).toBe(true);
    expect(held.world.writes).toEqual([]);
  });

  test('reserves before posting, even when the write succeeded and the response was lost', () => {
    const { world, pass } = fixture();
    world.loseReply = true;
    expect(pass()).toBe(false);
    // The next pass might not see the newly posted comment yet.
    world.comments = [];
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('leaves a prior manual request or manual dequeue alone', () => {
    for (const body of ['@mergifyio queue', '@mergifyio dequeue']) {
      const { world, pass } = fixture();
      world.comments = [{ id: 1, body, user: { login: PRODUCT.owner } }];
      expect(pass()).toBe(true);
      expect(world.writes).toEqual([]);
    }
  });

  test.each(['@mergifyio queue', '@mergifyio dequeue'])(
    'honors %s on ready heads without direct G5 approval',
    (body) => {
      for (const approval of ['carried', 'notes-only', 'G6-only']) {
        const { world, pass } = fixture();
        world.carried = approval === 'carried';
        world.reviewedHead = world.carried ? carriedHead : '';
        world.comments = [
          {
            id: 1,
            body:
              approval === 'G6-only'
                ? `g6-approved ${readyHead}`
                : 'Earlier review context.',
            user: { login: PRODUCT.owner },
          },
          { id: 2, body, user: { login: PRODUCT.owner } },
        ];
        expect(pass(), approval).toBe(true);
        expect(world.writes, approval).toEqual([]);
      }
    },
  );

  test('preserves a manual dequeue when a later edit starts new checks on the same head', () => {
    const { world, pass } = fixture();
    world.reviewedHead = '';
    world.firstRunStarted = world.runStarted;
    world.runStarted = '2026-12-12T08:07:00Z';
    world.comments = [
      {
        id: 1,
        body: '@mergifyio dequeue',
        user: { login: PRODUCT.owner },
      },
    ];
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
  });

  test('does not carry an old manual dequeue onto a new head', () => {
    const { world, pass } = fixture();
    world.carried = true;
    world.reviewedHead = carriedHead;
    world.comments = [
      {
        id: 1,
        body: '@mergifyio dequeue',
        user: { login: PRODUCT.owner },
        createdAt: '2026-12-12T07:59:59Z',
      },
    ];
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('the emergency switch blocks all GitHub calls', () => {
    const { paths, run, pass, world } = fixture(true);
    writeFileSync(join(paths.root, 'mergify-landed.off'), '');
    expect(pass()).toBe(true);
    expect(run).not.toHaveBeenCalled();
    expect(world.writes).toEqual([]);
  });

  test('low GitHub quota skips the pass before listing pull requests', () => {
    const { run, pass, world, out } = fixture(true);
    world.coreRemaining = 100;
    expect(pass()).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(out).toHaveBeenCalledWith(
      expect.stringContaining('100 of 5000 left'),
    );
    expect(world.writes).toEqual([]);
  });

  test('a different merge queue setting skips the pass before listing pull requests', () => {
    const { run, pass, world } = fixture(true);
    world.useMergify = false;
    expect(pass()).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    expect(world.writes).toEqual([]);
  });

  test('a queue notice is withheld when the PR ownership marker has changed', () => {
    const { world, pass, watch, notice } = fixture();
    expect(pass()).toBe(true);
    world.pull.body =
      '<!-- factory-owner: 11111111-1111-4111-8111-111111111111 -->';
    world.pull.labels = [{ name: 'queued' }];
    expect(watch()).toBe(true);
    expect(notice).not.toHaveBeenCalled();
  });

  test.each([null, 'in_progress', 'failure', 'skipped'])(
    'a draft with green Draft checks and %s pre-queue proof stays out until the exact-head gate passes',
    (conclusion) => {
      const { world, pass } = fixture(true);
      world.preQueueChecks = conclusion;
      expect(pass()).toBe(true);
      expect(world.writes).toEqual([]);
      expect(world.pull.draft).toBe(true);

      world.preQueueChecks = 'success';
      expect(pass()).toBe(true);
      expect(world.writes).toEqual(['ready', '@mergifyio queue']);
    },
  );

  test('green pre-queue checks from an earlier head do not admit a draft', () => {
    const { world, pass } = fixture(true);
    world.workflowHead = carriedHead;
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
    expect(world.pull.draft).toBe(true);
  });

  test.each(['failure', 'in_progress'])(
    'an earlier successful run on the same head cannot override a %s pre-queue result',
    (conclusion) => {
      const { world, pass } = fixture(true);
      world.firstRunStarted = '2026-12-12T07:55:00Z';
      world.preQueueChecks = conclusion;
      expect(pass()).toBe(true);
      expect(world.writes).toEqual([]);
      expect(world.pull.draft).toBe(true);
    },
  );

  test('a light success and a cancellation leave the full green eligible for admission', () => {
    const { world, pass } = fixture(true);
    world.firstRunStarted = '2026-12-12T07:55:00Z';
    world.interveningCancellation = true;
    world.coverage = 'skipped';
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['ready', '@mergifyio queue']);
  });

  test('skipped criterion coverage prevents admission even with green Draft and Pre-queue checks', () => {
    const { world, pass } = fixture(true);
    world.coverage = 'skipped';
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
    expect(world.pull.draft).toBe(true);
  });
});

describe('the queue gate before the first queue request', () => {
  const gated = (draft = false) => {
    const state: {
      state: QueueGateResult['state'];
      waiting?: QueueGateWaiting;
      reason?: string;
    } = { state: 'pending' };
    const gate = vi.fn<QueueGate>(() => ({
      state: state.state,
      runs: state.state === 'failed' ? [41, 42] : [],
      ...(state.state === 'pending' && state.waiting
        ? { waiting: state.waiting }
        : {}),
      ...(state.state === 'pending' && state.waiting === 'fault' && state.reason
        ? { reason: state.reason }
        : {}),
    }));
    const notify = vi.fn(() => true);
    const made = fixture(draft);
    const pass = (write = true, now = new Date(at)) =>
      made.pass(write, { gate, notify, now });
    return { ...made, pass, gate, notify, state };
  };

  test.each([false, true])(
    'waits for the gate, then queues (draft: %s)',
    (draft) => {
      const { world, pass, gate, notify, state } = gated(draft);
      expect(pass()).toBe(true);
      expect(world.writes).toEqual([]);
      expect(gate).toHaveBeenCalledExactlyOnceWith(
        world.pull.number,
        world.pull.head.sha,
        'builder/issue',
        false,
        PRODUCT.base,
      );
      state.state = 'passed';
      expect(pass()).toBe(true);
      expect(world.writes).toEqual(
        draft ? ['ready', '@mergifyio queue'] : ['@mergifyio queue'],
      );
      expect(notify).not.toHaveBeenCalled();
    },
  );

  test('never queues a failed head, and tells its builder once with the runs', () => {
    const { world, pass, notify, state } = gated(true);
    state.state = 'failed';
    notify.mockReturnValueOnce(false);
    expect(pass()).toBe(true);
    expect(pass()).toBe(true);
    expect(pass()).toBe(true);
    expect(world.writes).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(
      owner,
      expect.stringContaining(
        `https://github.com/${PRODUCT.repo}/actions/runs/41 https://github.com/${PRODUCT.repo}/actions/runs/42`,
      ),
    );
    // A rerun of the failed lane on this head passes the gate.
    state.state = 'passed';
    expect(pass()).toBe(true);
    expect(world.writes).toEqual(['ready', '@mergifyio queue']);
  });

  test('runs nothing for a dry pass, a held head or one nobody reviews yet', () => {
    const dry = gated();
    expect(dry.pass(false)).toBe(true);
    expect(dry.gate).not.toHaveBeenCalled();
    const unreviewed = gated();
    unreviewed.world.gate = 'FAILURE';
    expect(unreviewed.pass()).toBe(true);
    expect(unreviewed.gate).not.toHaveBeenCalled();
    const held = gated();
    held.world.pull.labels.push({ name: 'hold' });
    expect(held.pass()).toBe(true);
    expect(held.gate).not.toHaveBeenCalled();
  });

  const request = (
    made: ReturnType<typeof gated>,
    reviewer: 'g5' | 'g6' = 'g5',
  ) =>
    enqueueReview(
      made.paths,
      {
        repo: PRODUCT.repo,
        number: made.world.pull.number,
        reviewer,
        head: made.world.pull.head.sha,
        proofPlan: false,
      },
      new Date(at),
    )!;

  test('starts at the final G5 request, before any approval, and queues nothing', () => {
    const made = gated(true);
    made.world.gate = 'FAILURE';
    request(made, 'g6');
    expect(made.pass()).toBe(true);
    expect(made.gate).not.toHaveBeenCalled();
    request(made);
    made.state.state = 'passed';
    expect(made.pass()).toBe(true);
    expect(made.gate).toHaveBeenCalledExactlyOnceWith(
      made.world.pull.number,
      made.world.pull.head.sha,
      'builder/issue',
      false,
      PRODUCT.base,
    );
    expect(made.world.writes).toEqual([]);
  });

  test('does not start on a head whose G5 asked for changes', () => {
    const made = gated(true);
    made.world.gate = 'FAILURE';
    const row = request(made);
    withReviews(made.paths, (rows, save) => {
      Object.assign(
        rows.find(({ id }) => id === row.id)!,
        {
          status: 'finished',
          verdict: { word: 'CHANGES' },
        },
      );
      save();
    });
    expect(made.pass()).toBe(true);
    expect(made.gate).not.toHaveBeenCalled();
  });

  test("passes a release pull request's base to the gate, also when it stops its head", () => {
    const made = gated(true);
    made.world.pull.base = { ref: 'release/25' };
    const first = made.world.pull.head.sha;
    const { number } = made.world.pull;
    request(made);
    expect(made.pass()).toBe(true);
    expect(made.gate.mock.calls.at(-1)).toEqual([
      number,
      first,
      'builder/issue',
      false,
      'release/25',
    ]);
    made.world.pull.head.sha = 'b'.repeat(40);
    expect(made.pass()).toBe(true);
    expect(made.gate).toHaveBeenCalledWith(
      number,
      first,
      'builder/issue',
      true,
      'release/25',
    );
  });

  test('stops the runs of a head that was replaced or closed', () => {
    const made = gated(true);
    const first = made.world.pull.head.sha;
    const { number } = made.world.pull;
    expect(made.pass()).toBe(true);
    const second = 'b'.repeat(40);
    made.world.pull.head.sha = second;
    made.world.gate = 'FAILURE';
    expect(made.pass()).toBe(true);
    expect(made.gate.mock.calls.at(-1)).toEqual([
      number,
      first,
      'builder/issue',
      true,
      PRODUCT.base,
    ]);
    request(made);
    expect(made.pass()).toBe(true);
    expect(made.gate.mock.calls.at(-1)).toEqual([
      number,
      second,
      'builder/issue',
      false,
      PRODUCT.base,
    ]);
    made.gate.mockClear();
    made.world.closed = true;
    expect(made.pass()).toBe(true);
    expect(made.gate).toHaveBeenCalledWith(
      number,
      second,
      'builder/issue',
      true,
      PRODUCT.base,
    );
  });

  /** A head gated at its G5 request, then pushed over by a second one. */
  const pushedOver = () => {
    const made = gated(true);
    made.world.gate = 'FAILURE';
    const first = made.world.pull.head.sha;
    request(made);
    expect(made.pass()).toBe(true);
    const second = 'b'.repeat(40);
    made.world.pull.head.sha = second;
    request(made);
    made.gate.mockClear();
    return { ...made, first, second, number: made.world.pull.number };
  };
  const unreachable = () => {
    throw new Error('no network');
  };

  test('retries a failed stop, also when the new head starts in the same pass', () => {
    const { pass, gate, first, second, number } = pushedOver();
    gate.mockImplementationOnce(unreachable);
    expect(pass()).toBe(false);
    expect(gate.mock.calls).toEqual([
      [number, first, 'builder/issue', true, PRODUCT.base],
      [number, second, 'builder/issue', false, PRODUCT.base],
    ]);
    gate.mockClear();
    expect(pass()).toBe(true);
    expect(pass()).toBe(true);
    expect(gate.mock.calls.filter((call) => call[3])).toEqual([
      [number, first, 'builder/issue', true, PRODUCT.base],
    ]);
  });

  test('retries a failed stop of a closed pull request', () => {
    const { paths, world, pass, gate, second, number } = pushedOver();
    expect(pass()).toBe(true);
    gate.mockClear();
    world.closed = true;
    gate.mockImplementationOnce(unreachable);
    expect(pass()).toBe(false);
    const state = () =>
      JSON.parse(readFileSync(join(paths.root, 'auto-queue.json'), 'utf8'));
    expect(state()).toEqual({
      [number]: {
        stops: [{ head: second, branch: 'builder/issue', base: PRODUCT.base }],
      },
    });
    expect(pass()).toBe(true);
    expect(state()).toEqual({});
    expect(pass()).toBe(true);
    const stop = [number, second, 'builder/issue', true, PRODUCT.base];
    expect(gate.mock.calls).toEqual([stop, stop]);
  });

  test('stops a replaced head while the gate is off', () => {
    const { paths, pass, gate, first, number } = pushedOver();
    writeFileSync(join(paths.root, 'queue-gate.off'), '');
    expect(pass()).toBe(true);
    expect(gate.mock.calls).toEqual([
      [number, first, 'builder/issue', true, PRODUCT.base],
    ]);
  });

  test('stops calling a hung hook for the rest of the pass', () => {
    const made = pushedOver();
    let clock = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    made.gate.mockImplementation(() => {
      clock += 90_000;
      throw new Error('timed out');
    });
    // Two hung stops use the pass up, so the new head waits for the next.
    expect(made.pass()).toBe(false);
    made.world.pull.head.sha = 'c'.repeat(40);
    request(made);
    made.gate.mockClear();
    expect(made.pass()).toBe(false);
    expect(made.gate.mock.calls.map((call) => call[1])).toEqual([
      made.first,
      made.second,
    ]);
    spy.mockRestore();
  });

  test('does not queue an approved head that the time budget skipped', () => {
    const made = pushedOver();
    made.world.gate = 'SUCCESS';
    let clock = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    // The old head's stop hangs for the whole budget of the pass.
    made.gate.mockImplementation(() => {
      clock += 180_000;
      throw new Error('timed out');
    });
    made.state.state = 'passed';
    expect(made.pass()).toBe(false);
    expect(made.gate.mock.calls.map((call) => call[1])).toEqual([made.first]);
    expect(made.world.writes).toEqual([]);
    spy.mockRestore();
  });

  test('tells the lead once when the hook keeps failing', () => {
    const { pass, gate, notify } = gated();
    gate.mockImplementation(unreachable);
    for (let passes = 1; passes <= 4; passes++) expect(pass()).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(pass()).toBe(false);
    expect(pass()).toBe(false);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      null,
      expect.stringMatching(/failed in 5 .*no network/),
    );
  });

  test('sends the failing-hook alert again until the lead has it', () => {
    const { pass, gate, notify } = gated();
    gate.mockImplementation(unreachable);
    notify.mockReturnValue(false);
    for (let passes = 1; passes <= 6; passes++) expect(pass()).toBe(false);
    expect(notify).toHaveBeenCalledTimes(2);
    notify.mockReturnValue(true);
    expect(pass()).toBe(false);
    expect(pass()).toBe(false);
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith(
      null,
      expect.stringMatching(/failed in 5 .*no network/),
    );
  });

  test('records the wait from the last approval to the queue request', () => {
    const made = gated();
    made.world.approvalAt = '2026-12-12T08:00:00Z';
    expect(made.pass()).toBe(true);
    expect(readQueueWaits(made.paths)).toEqual([]);
    made.state.state = 'passed';
    expect(made.pass()).toBe(true);
    expect(readQueueWaits(made.paths)).toEqual([
      {
        at: new Date(at).toISOString(),
        number: made.world.pull.number,
        head: made.world.pull.head.sha,
        minutes: 6,
        approvedAt: Date.parse(made.world.approvalAt),
      },
    ]);
  });

  test('records no wait for a head that failed the gate or was held', () => {
    for (const spoil of ['failed', 'held'] as const) {
      const made = gated();
      if (spoil === 'failed') made.state.state = 'failed';
      expect(made.pass()).toBe(true);
      if (spoil === 'held') {
        made.world.pull.labels.push({ name: 'hold' });
        expect(made.pass()).toBe(true);
        made.world.pull.labels.length = 0;
      }
      made.state.state = 'passed';
      expect(made.pass()).toBe(true);
      expect(made.world.writes).toEqual(['@mergifyio queue']);
      expect(readQueueWaits(made.paths)).toEqual([]);
    }
  });

  test('turns itself off and tells the lead when the median of a day is over the limit', () => {
    const made = gated();
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 20,
      });
    expect(made.pass()).toBe(true);
    expect(made.notify).not.toHaveBeenCalled();
    // The waiting head counts once it has waited past the limit. The lead
    // session cannot be reached on that pass.
    made.notify.mockReturnValueOnce(false);
    expect(made.pass(true, new Date(Date.parse(at) + 16 * 60_000))).toBe(false);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(true);
    // Off, the next pass still delivers the alert, once.
    const later = new Date(Date.parse(at) + 16.5 * 60_000);
    expect(made.pass(true, later)).toBe(true);
    expect(made.notify).toHaveBeenCalledTimes(2);
    expect(made.notify).toHaveBeenLastCalledWith(
      null,
      expect.stringContaining('queue-gate.off'),
    );
    expect(made.notify).toHaveBeenLastCalledWith(
      null,
      expect.stringContaining(
        `Mid-gate: #${made.world.pull.number} at ${made.world.pull.head.sha}.`,
      ),
    );
    expect(made.notify).toHaveBeenLastCalledWith(
      null,
      expect.stringContaining(
        "use the project's queue-proof commands to run missing proofs manually",
      ),
    );
    // Removing the file turns the gate on again: the same waits do not count.
    const off = join(made.paths.root, 'queue-gate.off');
    rmSync(off);
    expect(made.pass(true, new Date(Date.parse(at) + 17 * 60_000))).toBe(true);
    expect(existsSync(off)).toBe(false);
    expect(made.notify).toHaveBeenCalledTimes(2);
    writeFileSync(off, '');
    // Off, the next pass queues without asking the gate.
    made.gate.mockClear();
    expect(made.pass()).toBe(true);
    expect(made.gate).not.toHaveBeenCalled();
    expect(made.world.writes).toEqual(['@mergifyio queue']);
  });

  test('does not queue when the gate cannot be read', () => {
    const { world, pass, gate } = gated();
    gate.mockImplementation(() => {
      throw new Error('hook failed');
    });
    expect(pass()).toBe(false);
    expect(world.writes).toEqual([]);
  });

  test('a long capacity wait does not trip and reports waiting on capacity in status', () => {
    const made = gated();
    made.world.approvalAt = at;
    made.state.waiting = 'capacity';
    const t0 = Date.parse(at);
    // Nine prior heads that each waited 90 min on capacity (0 fault min).
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 90,
        approvedAt: t0 - 90 * 60_000,
        excluded: [{ start: t0 - 90 * 60_000, end: t0 }],
      });
    expect(made.pass(true, new Date(t0))).toBe(true);
    // 90 minutes queued for free remote places does not trip the 15 min limit.
    const t90 = t0 + 90 * 60_000;
    expect(made.pass(true, new Date(t90))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(made.notify).not.toHaveBeenCalled();
    expect(queueGateStatusLine(made.paths.root, new Date(t90))).toBe(
      `Queue gate: 1 waiting on capacity (#${made.world.pull.number} 90 min)`,
    );
    // Proofs move to running for 10 minutes, then pass and queue cleanly.
    made.state.waiting = 'running';
    const t95 = t90 + 5 * 60_000;
    expect(made.pass(true, new Date(t95))).toBe(true);
    expect(
      queueGateStatusLine(made.paths.root, new Date(t95 + 10 * 60_000)),
    ).toBe(`Queue gate: 1 running proofs (#${made.world.pull.number} 10 min)`);
    made.state.state = 'passed';
    const t105 = t95 + 10 * 60_000;
    expect(made.pass(true, new Date(t105))).toBe(true);
    expect(made.world.writes).toEqual(['@mergifyio queue']);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(queueGateStatusLine(made.paths.root, new Date(t105))).toBe(
      'Queue gate: on, no heads waiting',
    );
    const recorded = readQueueWaits(made.paths).at(-1)!;
    expect(recorded.capacity).toEqual([{ start: t0, end: t95 }]);
    expect(recorded.excluded).toEqual([{ start: t95, end: t105 }]);
  });

  test('a pending head waiting on capacity does not trigger a trip alongside nine prior faults', () => {
    const made = gated();
    made.world.approvalAt = at;
    made.state.waiting = 'capacity';
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 20,
      });
    const t0 = Date.parse(at);
    expect(made.pass(true, new Date(t0))).toBe(true);
    expect(made.pass(true, new Date(t0 + 90 * 60_000))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
  });

  test('a gate fault (hook error) trips at the limit and reports gate fault in status', () => {
    const made = gated();
    made.world.approvalAt = at;
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 20,
      });
    made.gate.mockImplementation(() => {
      throw new Error('the queue gate hook failed: exit 1');
    });
    const t0 = Date.parse(at);
    expect(made.pass(true, new Date(t0))).toBe(false);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(
      queueGateStatusLine(made.paths.root, new Date(t0 + 10 * 60_000)),
    ).toBe(
      `Queue gate: 1 waiting on gate fault (#${made.world.pull.number} 10 min); hook failed 1 pass in a row`,
    );
    // Past the 15 min limit, the erroring gate trips itself off.
    const t16 = t0 + 16 * 60_000;
    expect(made.pass(true, new Date(t16))).toBe(false);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(true);
    expect(queueGateStatusLine(made.paths.root, new Date(t16))).toBe(
      'Queue gate: off (queue-gate.off)',
    );
  });

  test('a gate fault after a long capacity wait trips once fault time exceeds the limit', () => {
    const made = gated();
    made.world.approvalAt = at;
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 20,
      });
    const t0 = Date.parse(at);
    made.state.waiting = 'capacity';
    expect(made.pass(true, new Date(t0))).toBe(true);
    const t60 = t0 + 60 * 60_000;
    expect(made.pass(true, new Date(t60))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    // Gate now hits a fault (e.g. lost results); 10 min of fault does not trip yet.
    made.state.waiting = 'fault';
    const t62 = t60 + 2 * 60_000;
    expect(made.pass(true, new Date(t62))).toBe(true);
    const t72 = t62 + 10 * 60_000;
    expect(made.pass(true, new Date(t72))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(queueGateStatusLine(made.paths.root, new Date(t72))).toBe(
      `Queue gate: 1 waiting on gate fault (#${made.world.pull.number} 10 min)`,
    );
    // At 16 min of fault time, the gate trips.
    const t78 = t62 + 16 * 60_000;
    expect(made.pass(true, new Date(t78))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(true);
  });

  test('clears wait status once G5 requests changes and the head is no longer polled', () => {
    const made = gated(true);
    made.world.gate = 'FAILURE';
    made.state.waiting = 'capacity';
    const row = request(made);
    const t0 = Date.parse(at);
    expect(made.pass(true, new Date(t0))).toBe(true);
    expect(queueGateStatusLine(made.paths.root, new Date(t0))).toBe(
      `Queue gate: 1 waiting on capacity (#${made.world.pull.number} 0 min)`,
    );
    withReviews(made.paths, (rows, save) => {
      Object.assign(
        rows.find(({ id }) => id === row.id)!,
        { status: 'finished', verdict: { word: 'CHANGES' } },
      );
      save();
    });
    expect(made.pass(true, new Date(t0 + 2 * 60_000))).toBe(true);
    expect(
      queueGateStatusLine(made.paths.root, new Date(t0 + 2 * 60_000)),
    ).toBe('Queue gate: on, no heads waiting');
  });

  test('rerunning a flaky lane on a head in gateFailures does not count as a live fault sample', () => {
    const made = gated();
    made.world.approvalAt = at;
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 20,
      });
    const t0 = Date.parse(at);
    // The head fails the queue gate and its builder is notified (recorded in gateFailures).
    made.state.state = 'failed';
    expect(made.pass(true, new Date(t0))).toBe(true);
    expect(made.notify).toHaveBeenCalledOnce();
    // 30 minutes later, the builder reruns the flaky lane on the same head and waits on capacity.
    made.state.state = 'pending';
    made.state.waiting = 'capacity';
    const t30 = t0 + 30 * 60_000;
    expect(made.pass(true, new Date(t30))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(queueGateStatusLine(made.paths.root, new Date(t30))).toBe(
      `Queue gate: 1 waiting on capacity (#${made.world.pull.number} 0 min)`,
    );
    const t60 = t30 + 30 * 60_000;
    expect(made.pass(true, new Date(t60))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(queueGateStatusLine(made.paths.root, new Date(t60))).toBe(
      `Queue gate: 1 waiting on capacity (#${made.world.pull.number} 30 min)`,
    );
  });

  test('removing the dequeued label on the same head preserves capacity wait tracking', () => {
    const made = gated();
    made.world.approvalAt = at;
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 20,
      });
    const t0 = Date.parse(at);
    // First observe the dequeued label on this head (sets entry.dequeue = { event, head }).
    made.world.pull.labels = [{ name: 'dequeued' }];
    expect(made.pass(true, new Date(t0))).toBe(true);
    // Removing the dequeued label returns the head to unblocked; capacity wait must accumulate.
    made.world.pull.labels = [];
    made.state.waiting = 'capacity';
    const t2 = t0 + 2 * 60_000;
    expect(made.pass(true, new Date(t2))).toBe(true);
    const t20 = t2 + 18 * 60_000;
    expect(made.pass(true, new Date(t20))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(queueGateStatusLine(made.paths.root, new Date(t20))).toBe(
      `Queue gate: 1 waiting on capacity (#${made.world.pull.number} 18 min)`,
    );
    const t40 = t20 + 20 * 60_000;
    expect(made.pass(true, new Date(t40))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(queueGateStatusLine(made.paths.root, new Date(t40))).toBe(
      `Queue gate: 1 waiting on capacity (#${made.world.pull.number} 38 min)`,
    );
  });

  test('an approved head skipped by a hung hook pass budget counts as a gate fault and trips at the limit', () => {
    const made = pushedOver();
    made.world.gate = 'SUCCESS';
    made.world.approvalAt = at;
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 20,
      });
    let clock = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    // The old head's stop uses the whole pass budget so the new head is never answered.
    made.gate.mockImplementation(() => {
      clock += 180_000;
      throw new Error('timed out');
    });
    const t0 = Date.parse(at);
    expect(made.pass(true, new Date(t0))).toBe(false);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(
      queueGateStatusLine(made.paths.root, new Date(t0 + 10 * 60_000)),
    ).toBe(
      `Queue gate: 1 waiting on gate fault (#${made.number} 10 min); hook failed 1 pass in a row`,
    );
    const t16 = t0 + 16 * 60_000;
    expect(made.pass(true, new Date(t16))).toBe(false);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(true);
    spy.mockRestore();
  });

  test('queueGateStatusLine groups wait kinds, caps long lists, and ignores invalid entries', () => {
    const paths = factoryPaths({ FACTORY_HOME: testTempDir('gate-status-') });
    const now = new Date('2026-12-18T12:00:00Z');
    const ago = (min: number) => now.getTime() - min * 60_000;
    writeFileSync(
      join(paths.root, 'auto-queue.json'),
      JSON.stringify({
        10: {
          gateWait: {
            head: readyHead,
            kind: 'capacity',
            since: ago(70),
            observedAt: ago(1),
            excluded: [],
          },
        },
        11: {
          gateWait: {
            head: readyHead,
            kind: 'capacity',
            since: ago(60),
            observedAt: ago(1),
            excluded: [],
          },
        },
        12: {
          gateWait: {
            head: readyHead,
            kind: 'capacity',
            since: ago(50),
            observedAt: ago(1),
            excluded: [],
          },
        },
        13: {
          gateWait: {
            head: readyHead,
            kind: 'capacity',
            since: ago(40),
            observedAt: ago(1),
            excluded: [],
          },
        },
        14: {
          gateWait: {
            head: readyHead,
            kind: 'capacity',
            since: ago(30),
            observedAt: ago(1),
            excluded: [],
          },
        },
        15: {
          gateWait: {
            head: readyHead,
            kind: 'capacity',
            since: ago(20),
            observedAt: ago(1),
            excluded: [],
          },
        },
        20: {
          gateWait: {
            head: readyHead,
            kind: 'fault',
            since: ago(12),
            observedAt: ago(1),
            excluded: [],
          },
        },
        21: {
          gateWait: {
            head: readyHead,
            kind: 'QUOTED untrusted text',
            since: ago(5),
            observedAt: ago(1),
            excluded: [],
          },
        },
        22: {
          attempted: [readyHead],
          gateWait: {
            head: readyHead,
            kind: 'fault',
            since: ago(99),
            observedAt: ago(1),
            excluded: [],
          },
        },
      }),
    );
    const line = queueGateStatusLine(paths.root, now);
    expect(line).toBe(
      'Queue gate: 1 waiting on gate fault (#20 12 min); 6 waiting on capacity (#10 70 min, #11 60 min, #12 50 min, #13 40 min, #14 30 min, +1 more)',
    );
    expect(line).not.toContain('QUOTED');
    writeFileSync(join(paths.root, 'auto-queue.json'), '{bad json');
    expect(queueGateStatusLine(paths.root, now)).toBe(
      'Queue gate: status unavailable',
    );
  });

  test('a capacity wait past maxCapacityWaitMinutes names the head in status and trips at the wait limit', () => {
    const made = gated();
    made.world.approvalAt = at;
    made.state.waiting = 'capacity';
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 20,
      });
    const t0 = Date.parse(at);
    expect(made.pass(true, new Date(t0))).toBe(true);
    // At 120 min (exact bound): excused, does not trip, status shows capacity wait.
    const t120 = t0 + 120 * 60_000;
    expect(made.pass(true, new Date(t120))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(queueGateStatusLine(made.paths.root, new Date(t120))).toBe(
      `Queue gate: 1 waiting on capacity (#${made.world.pull.number} 120 min)`,
    );
    // At 130 min (10 min past 120 min bound <= 15 min limit): still on, status flags past bound.
    const t130 = t0 + 130 * 60_000;
    expect(made.pass(true, new Date(t130))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(queueGateStatusLine(made.paths.root, new Date(t130))).toBe(
      `Queue gate: 1 waiting on capacity (#${made.world.pull.number} 130 min past 120 min bound)`,
    );
    // At 136 min (16 min past 120 min bound > 15 min limit): trips the gate.
    const t136 = t0 + 136 * 60_000;
    expect(made.pass(true, new Date(t136))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(true);
    expect(made.notify).toHaveBeenCalledWith(
      null,
      expect.stringContaining(
        `Mid-gate: #${made.world.pull.number} at ${made.world.pull.head.sha}.`,
      ),
    );
  });

  test('a hook fault report with reason counts at once and surfaces the reason in logs, status and alert', () => {
    const made = gated();
    made.world.approvalAt = at;
    made.state.waiting = 'fault';
    made.state.reason = 'no-online-runner';
    for (let number = 1; number <= 9; number++)
      recordQueueWait(made.paths, {
        at,
        number,
        head: readyHead,
        minutes: 20,
      });
    const t0 = Date.parse(at);
    expect(made.pass(true, new Date(t0))).toBe(true);
    expect(made.out).toHaveBeenCalledWith(
      `auto-queue: #${made.world.pull.number} at ${made.world.pull.head.sha}: queue gate pending (fault: no-online-runner)`,
    );
    // At 10 min: still under 15 min wait limit, status names head and fault reason.
    const t10 = t0 + 10 * 60_000;
    expect(made.pass(true, new Date(t10))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(false);
    expect(queueGateStatusLine(made.paths.root, new Date(t10))).toBe(
      `Queue gate: 1 waiting on gate fault (#${made.world.pull.number} 10 min: no-online-runner)`,
    );
    // At 16 min: trips immediately with zero capacity excuse, alert includes fault reason.
    const t16 = t0 + 16 * 60_000;
    expect(made.pass(true, new Date(t16))).toBe(true);
    expect(existsSync(join(made.paths.root, 'queue-gate.off'))).toBe(true);
    expect(made.notify).toHaveBeenCalledWith(
      null,
      expect.stringContaining(
        `Mid-gate: #${made.world.pull.number} at ${made.world.pull.head.sha} (no-online-runner).`,
      ),
    );
  });

  test('queueGateStatusLine reports per-project capacity count, longest total wait, past-bound flag and validated fault reasons', () => {
    const projectA = factoryPaths({
      FACTORY_HOME: testTempDir('gate-status-a-'),
    });
    const projectB = factoryPaths({
      FACTORY_HOME: testTempDir('gate-status-b-'),
    });
    const now = new Date('2026-12-18T12:00:00Z');
    const ago = (min: number) => now.getTime() - min * 60_000;
    writeFileSync(
      join(projectA.root, 'auto-queue.json'),
      JSON.stringify({
        10: {
          gateWait: {
            head: readyHead,
            kind: 'capacity',
            since: ago(50),
            observedAt: ago(1),
            excluded: [{ start: ago(60), end: ago(50) }],
            // 85 min prior capacity + 50 min active = 135 min total (longest wait).
            capacity: [{ start: ago(145), end: ago(60) }],
          },
        },
        11: {
          gateWait: {
            head: readyHead,
            kind: 'capacity',
            since: ago(80),
            observedAt: ago(1),
            excluded: [],
          },
        },
        20: {
          gateWait: {
            head: readyHead,
            kind: 'fault',
            reason: 'no-online-runner',
            since: ago(12),
            observedAt: ago(1),
            excluded: [],
          },
        },
        21: {
          gateWait: {
            head: readyHead,
            kind: 'fault',
            reason: 'QUOTED untrusted text',
            since: ago(5),
            observedAt: ago(1),
            excluded: [],
          },
        },
      }),
    );
    writeFileSync(
      join(projectB.root, 'auto-queue.json'),
      JSON.stringify({
        30: {
          gateWait: {
            head: readyHead,
            kind: 'capacity',
            since: ago(65),
            observedAt: ago(1),
            excluded: [],
          },
        },
      }),
    );
    const lineA = queueGateStatusLine(projectA.root, now, 120);
    expect(lineA).toBe(
      'Queue gate: 2 waiting on gate fault (#20 12 min: no-online-runner, #21 5 min); 2 waiting on capacity (#10 135 min past 120 min bound, #11 80 min)',
    );
    expect(lineA).not.toContain('QUOTED');
    // Project B has its own heads and operating bound (60 min).
    expect(queueGateStatusLine(projectB.root, now, 60)).toBe(
      'Queue gate: 1 waiting on capacity (#30 65 min past 60 min bound)',
    );
  });
});

test('the most urgent pull requests are queued first, in listed order within a level', () => {
  const pull = (number: number, ...names: string[]) => ({
    number,
    labels: names.map((name) => ({ name })),
  });
  expect(
    urgentFirst([
      pull(1),
      pull(2, MAIN_RED_LABEL),
      pull(3, PRODUCT.labels.releaseCritical),
      pull(4),
      pull(5, PRODUCT.labels.trainPriority),
      pull(6, PRODUCT.labels.queuePriority!),
    ]).map(({ number }) => number),
  ).toEqual([3, 2, 5, 6, 1, 4]);
});

describe('a landing that deletes or renames source files', () => {
  const settings = recheckSettings;
  const labelled = `label POST {"labels":["${settings.label}"]}`;
  // The fixture's checks ran at 08:00 and its passes run at 08:06.
  const landedAt = '2026-12-12T08:02:00Z';
  const moveCart = [
    {
      filename: 'src/basket.ts',
      status: 'renamed' as const,
      previous_filename: 'src/cart.ts',
    },
  ];

  function recheck() {
    const made = fixture();
    const history = baseHistory('2026-12-12T07:00:00Z');
    history.world.checkoutHead = readyHead;
    const run = history.wrap(made.run);
    // An earlier pass recorded the base the pull request's checks ran on.
    observeLandings({
      root: made.paths.root,
      run,
      settings,
      now: new Date('2026-12-12T07:30:00Z'),
      out: vi.fn(),
    });
    const queue = (now = at, checkRequest = settings) =>
      made.pass(true, {
        run,
        checkRequest,
        notify: made.notice,
        now: new Date(now),
      });
    const asked = () =>
      JSON.parse(readFileSync(join(made.paths.root, RECHECK_FILE), 'utf8'))
        .pulls as Record<string, unknown>;
    return { ...made, history, run, queue, asked };
  }

  test.each([
    ['renames', moveCart],
    ['deletes', [{ filename: 'src/cart.ts', status: 'removed' as const }]],
  ])(
    'one that %s a source file asks the checks again on an approved head checked before it, and holds it until they pass',
    (_, files) => {
      const { world, history, queue, out, notice } = recheck();
      const landed = history.land(landedAt, files);
      expect(queue()).toBe(true);
      expect(world.writes).toEqual([labelled]);
      expect(out).toHaveBeenCalledWith(
        `auto-queue: #3942 at ${readyHead}: not queued: its checks last passed before ${landed.slice(0, 8)} deleted or renamed source files; asked again`,
      );
      // Asked once for the head and landing, and held while nothing new ran.
      expect(queue()).toBe(true);
      expect(world.writes).toEqual([labelled]);
      // The run the request started holds the head while it runs.
      world.firstRunStarted = world.runStarted;
      world.runStarted = '2026-12-12T08:06:30Z';
      world.preQueueChecks = 'in_progress';
      expect(queue('2026-12-12T08:10:00Z')).toBe(true);
      expect(world.writes).toEqual([labelled]);
      // Passed on the new base: queued, and nobody told.
      history.world.checkoutBase = landed;
      world.preQueueChecks = 'success';
      expect(queue('2026-12-12T08:20:00Z')).toBe(true);
      expect(world.writes).toEqual([labelled, '@mergifyio queue']);
      expect(notice).not.toHaveBeenCalled();
    },
  );

  test('one that only adds, changes or deletes other files asks nothing', () => {
    const { world, history, queue } = recheck();
    history.land(landedAt, [
      { filename: 'src/cart.ts', status: 'modified' },
      { filename: 'src/total.ts', status: 'added' },
      { filename: 'docs/cart.md', status: 'removed' },
      history.rename('docs/cart.md', 'docs/basket.md'),
    ]);
    expect(queue()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('a late green on an old merge requests a refresh and stays held', () => {
    const { world, history, queue, asked } = recheck();
    world.runOffset = -1;
    history.land(landedAt, moveCart);
    queue();
    world.runOffset = 0;
    world.firstRunStarted = world.runStarted;
    world.runStarted = '2026-12-12T08:10:00Z';
    queue('2026-12-12T08:12:00Z');
    expect(asked()['3942']).toMatchObject({
      stale: history.world.merge,
      refresh: expect.any(Number),
    });
    expect(world.writes).toEqual([labelled]);
  });

  test('old receipts, including a stale red, cannot tell the owner to fix a failure on a new base', () => {
    const { world, history, queue, notice } = recheck();
    history.land(landedAt, moveCart);
    queue();
    world.runOffset = 1;
    history.world.unreadableLog = true;
    world.preQueueChecks = 'failure';
    queue('2026-12-12T08:10:00Z');
    expect(notice).not.toHaveBeenCalled();
    expect(world.writes).toEqual([labelled]);
  });

  test.each([
    'current',
    'coverage',
    'ancestor',
    'stale',
    'missing',
    'cancelled',
    'failure',
    'failed job',
    'cancelled job',
    'newer skipped gate',
    'omitted suite',
    'matrix suite',
    'before ask',
  ])(
    'same-head reuse after an ask checks the latest refresh receipt and jobs (%s)',
    (kind) => {
      const { world, history, queue, asked } = recheck();
      const configured = { ...settings, checks: ['Requested suite'] };
      const oldBase = history.head();
      const landed = history.land(landedAt, moveCart);
      world.heavy = 'success';
      queue(at, configured);
      expect(world.writes).toEqual([labelled]);
      const cutoff = (asked()['3942'] as { run: number }).run;
      const refreshId = kind === 'before ask' ? cutoff : cutoff + 1;
      // The older receipt was unavailable at the ask. Only the stale case
      // now has a current receipt on the complete pass.
      history.world.jobMerges.set(9001, {
        merge: '1'.repeat(40),
        base: kind === 'stale' ? landed : oldBase,
        pull: 3942,
      });
      history.world.jobMerges.set(9002, {
        merge: '2'.repeat(40),
        base: kind === 'stale' ? oldBase : landed,
        pull: 3942,
      });
      if (kind === 'ancestor') history.world.headCommon = landed;
      history.world.unreadableLog = kind === 'missing' || kind === 'ancestor';
      const job = (name: string, conclusion = 'success') => ({
        name,
        status: 'completed',
        conclusion,
      });
      const suiteConclusion =
        new Map([
          ['failed job', 'failure'],
          ['cancelled job', 'cancelled'],
          ['coverage', 'success'],
        ]).get(kind) ?? 'skipped';
      const refresh = {
        id: refreshId,
        created_at: '2026-12-12T08:10:00Z',
        conclusion:
          kind === 'cancelled' || kind === 'failure' ? kind : 'success',
        jobs: [
          { ...job('Draft checks'), id: 9002 },
          job(
            'Draft criterion coverage',
            kind === 'coverage' || kind.endsWith('job') ? 'skipped' : 'success',
          ),
          job('Pre-queue checks'),
        ],
      };
      if (kind !== 'omitted suite')
        refresh.jobs.push(
          job(
            kind === 'matrix suite'
              ? 'Requested suite (one)'
              : 'Requested suite',
            suiteConclusion,
          ),
        );
      world.customRuns = [
        refresh,
        {
          id: cutoff - 2,
          created_at: world.runStarted,
          conclusion: 'success',
          jobs: [
            { ...job('Draft checks'), id: 9001 },
            job('Draft criterion coverage'),
            job('Pre-queue checks'),
            job('Requested suite'),
          ],
        },
      ];
      if (kind === 'newer skipped gate')
        world.customRuns.unshift({
          ...refresh,
          id: refreshId + 1,
          jobs: refresh.jobs.map((entry) =>
            entry.name === 'Pre-queue checks'
              ? job(entry.name, 'skipped')
              : entry,
          ),
        });
      queue('2026-12-12T08:12:00Z', configured);
      if (['current', 'ancestor', 'coverage'].includes(kind)) {
        expect(world.writes).toEqual([labelled, '@mergifyio queue']);
        expect(asked()['3942']).toBeUndefined();
      } else {
        expect(world.writes).toEqual([labelled]);
        expect(asked()['3942']).toBeDefined();
        if (kind === 'stale')
          expect(asked()['3942']).toMatchObject({
            staleRun: refreshId,
            stale: '2'.repeat(40),
          });
      }
    },
  );

  test.each([
    'fresh ternary',
    'fresh template',
    'stale ternary',
    'ancestor ternary',
    'ancestor failed job',
    'ancestor cancelled job',
    'missing receipt',
    'no prior complete fresh',
    'no prior complete stale',
    'unrelated ternary omitted',
  ])(
    'expression-named skipped jobs in reuse runs handle fresh, stale, ancestry and unsafe cases (%s)',
    (kind) => {
      const { world, history, queue, asked } = recheck();
      const configured = { ...settings, checks: ['Requested suite'] };
      const oldBase = history.head();
      const landed = history.land(landedAt, moveCart);
      world.heavy = 'success';
      queue(at, configured);
      expect(world.writes).toEqual([labelled]);
      const cutoff = (asked()['3942'] as { run: number }).run;
      const refreshId = cutoff + 1;
      const isStale =
        kind === 'stale ternary' || kind === 'no prior complete stale';
      history.world.jobMerges.set(9001, {
        merge: '1'.repeat(40),
        base: oldBase,
        pull: 3942,
      });
      history.world.jobMerges.set(9002, {
        merge: '2'.repeat(40),
        base: isStale ? oldBase : landed,
        pull: 3942,
      });
      if (kind.startsWith('ancestor')) history.world.headCommon = landed;
      history.world.unreadableLog =
        kind === 'missing receipt' || kind.startsWith('ancestor');
      const job = (name: string, conclusion = 'success') => ({
        name,
        status: 'completed',
        conclusion,
      });
      const exprName =
        kind === 'fresh template'
          ? "Requested suite${{ needs.plan.outputs.reuse == 'true' && ' (reused)' || '' }}"
          : kind === 'unrelated ternary omitted'
            ? "${{ needs.plan.outputs.deploy == 'true' && 'Deploy preview' || 'Skip deploy' }}"
            : "${{ needs.plan.outputs.reuse == 'true' && 'Requested suite (reused)' || 'Requested suite' }}";
      const refresh = {
        id: refreshId,
        created_at: '2026-12-12T08:10:00Z',
        conclusion: 'success',
        jobs: [
          { ...job('Draft checks'), id: 9002 },
          job(
            "${{ needs.plan.outputs.reuse == 'true' && 'Draft criterion coverage (reused)' || 'Draft criterion coverage' }}",
            'skipped',
          ),
          job('Pre-queue checks'),
          job(
            exprName,
            kind === 'ancestor failed job'
              ? 'failure'
              : kind === 'ancestor cancelled job'
                ? 'cancelled'
                : 'skipped',
          ),
        ],
      };
      const priorComplete = {
        id: cutoff - 2,
        created_at: world.runStarted,
        conclusion: 'success',
        jobs: [
          { ...job('Draft checks'), id: 9001 },
          job('Draft criterion coverage'),
          job('Pre-queue checks'),
          job('Requested suite'),
        ],
      };
      world.customRuns = kind.startsWith('no prior complete')
        ? [refresh]
        : [refresh, priorComplete];
      queue('2026-12-12T08:12:00Z', configured);
      if (
        ['fresh ternary', 'fresh template', 'ancestor ternary'].includes(kind)
      ) {
        expect(world.writes).toEqual([labelled, '@mergifyio queue']);
        expect(asked()['3942']).toBeUndefined();
      } else {
        expect(world.writes).toEqual([labelled]);
        expect(asked()['3942']).toBeDefined();
        if (isStale)
          expect(asked()['3942']).toMatchObject({
            staleRun: refreshId,
            stale: '2'.repeat(40),
            refresh: Date.parse('2026-12-12T08:12:00Z'),
          });
        else expect(asked()['3942']).not.toHaveProperty('refresh');
      }
    },
  );

  test('recheckHold evaluates head ancestry for a green non-complete check result and still holds held results', () => {
    const { world, history, run, paths } = recheck();
    const landed = history.land(landedAt, moveCart);
    history.world.headCommon = landed;
    const pull = {
      number: 3942,
      head: readyHead,
      base: PRODUCT.base,
      branch: world.pull.head.ref,
      labels: [],
    };
    const deps = {
      root: paths.root,
      run,
      settings,
      now: new Date(at),
      write: true,
      out: vi.fn(),
    };
    observeLandings({ ...deps, out: vi.fn() });
    const baseCheck = {
      runId: 48948865705,
      attempt: 1,
      latestRunId: 48948865706,
      latestAttempt: 1,
      jobs: [],
      completeRun: false,
      running: false,
      since: Date.parse(world.runStarted),
      decidedAt: Date.parse(world.runStarted),
      link: `https://github.com/${PRODUCT.repo}/actions/runs/48948865705`,
    };
    expect(recheckHold(deps, pull, { ...baseCheck, result: 'held' })).toContain(
      'asked again',
    );
    expect(
      recheckHold(deps, pull, { ...baseCheck, result: 'green' }),
    ).toBeNull();
  });

  test.each(['fresh', 'stale', 'none'] as const)(
    'base-recheck reads past a base-only checkout job to the pull merge receipt (%s)',
    (kind) => {
      const { world, history, queue, asked } = recheck();
      const configured = { ...settings, checks: ['Requested suite'] };
      const oldBase = history.head();
      const landed = history.land(landedAt, moveCart);
      world.heavy = 'success';
      queue(at, configured);
      expect(world.writes).toEqual([labelled]);
      const cutoff = (asked()['3942'] as { run: number }).run;
      const refreshId = cutoff + 1;
      history.world.jobMerges.set(9001, {
        merge: '1'.repeat(40),
        base: oldBase,
        pull: 3942,
      });
      history.world.jobMerges.set(9101, {
        merge: '3'.repeat(40),
        base: oldBase,
        pull: 3942,
        log: `2026-12-12T08:10:00Z * [new branch] ${oldBase} -> origin/${PRODUCT.base}`,
      });
      history.world.jobMerges.set(9102, {
        merge: '4'.repeat(40),
        base: kind === 'stale' ? oldBase : landed,
        pull: 3942,
        ...(kind === 'none'
          ? {
              log: `2026-12-12T08:10:05Z * [new branch] ${landed} -> origin/${PRODUCT.base}`,
            }
          : {}),
      });
      const job = (name: string, conclusion = 'success') => ({
        name,
        status: 'completed',
        conclusion,
      });
      world.customRuns = [
        {
          id: refreshId,
          created_at: '2026-12-12T08:10:00Z',
          conclusion: 'success',
          jobs: [
            {
              ...job('Prepare base helper'),
              id: 9101,
              steps: [{ name: 'Run actions/checkout@v4' }],
            },
            {
              ...job('Draft checks'),
              id: 9102,
              steps: [{ name: 'Check out PR' }],
            },
            job('Draft criterion coverage'),
            job('Pre-queue checks'),
            job('Requested suite', 'skipped'),
          ],
        },
        {
          id: cutoff - 2,
          created_at: world.runStarted,
          conclusion: 'success',
          jobs: [
            { ...job('Draft checks'), id: 9001 },
            job('Draft criterion coverage'),
            job('Pre-queue checks'),
            job('Requested suite'),
          ],
        },
      ];
      queue('2026-12-12T08:12:00Z', configured);
      if (kind === 'fresh') {
        expect(world.writes).toEqual([labelled, '@mergifyio queue']);
        expect(asked()['3942']).toBeUndefined();
      } else {
        expect(world.writes).toEqual([labelled]);
        expect(asked()['3942']).toBeDefined();
        if (kind === 'stale')
          expect(asked()['3942']).toMatchObject({
            staleRun: refreshId,
            stale: '4'.repeat(40),
            refresh: Date.parse('2026-12-12T08:12:00Z'),
          });
        else expect(asked()['3942']).not.toHaveProperty('refresh');
      }
    },
  );

  test('a cheap current admission pass cannot inherit a skipped requested suite', () => {
    const { world, history, queue } = recheck();
    history.land(landedAt, moveCart);
    history.world.checkoutBase = history.head();
    const configured = { ...settings, checks: ['Requested suite'] };
    world.heavy = 'skipped';
    queue(at, configured);
    expect(world.writes).toEqual([labelled]);
    world.heavy = 'success';
    world.runOffset = 1;
    queue('2026-12-12T08:12:00Z', configured);
    expect(world.writes).toEqual([labelled, '@mergifyio queue']);
  });

  test.each(['cancelled', 'skipped', 'missing', 'job skipped'])(
    'a terminal %s attempt cannot carry green, report red or prevent retry',
    (kind) => {
      const { world, history, queue, notice } = recheck();
      history.land(landedAt, moveCart);
      queue();
      world.firstRunStarted = world.runStarted;
      world.runOffset = 1;
      history.world.checkoutBase = history.head();
      if (kind === 'missing') world.preQueueChecks = null;
      else if (kind === 'job skipped') world.preQueueChecks = 'skipped';
      else world.workflowConclusion = kind;
      queue('2026-12-12T08:09:00Z');
      expect(world.writes).toEqual([labelled]);
      queue('2026-12-12T08:22:00Z');
      expect(world.writes).toEqual([labelled, labelled]);
      expect(notice).not.toHaveBeenCalled();
    },
  );

  test('an existing refresh hold prevents admission writes on a terminal cheap attempt', () => {
    const { world, history, queue, paths } = recheck();
    const base = history.land(landedAt, moveCart);
    queue();
    world.firstRunStarted = world.runStarted;
    world.runOffset = 1;
    world.preQueueChecks = 'skipped';
    writeRefreshState(paths.root, {
      base,
      work: [],
      closed: {},
      verify: { 3942: { head: readyHead, at: Date.parse(at) } },
    });
    queue('2026-12-12T08:27:00Z');
    expect(world.writes).toEqual([labelled]);
  });

  test('a pending requested job cannot trigger a retry after the retry interval', () => {
    const { world, history, queue } = recheck();
    history.land(landedAt, moveCart);
    queue();
    world.runOffset = 1;
    world.firstRunStarted = world.runStarted;
    world.preQueueChecks = 'in_progress';
    queue('2026-12-12T08:30:00Z');
    expect(world.writes).toEqual([labelled]);
  });

  test('refresh completion with checks running preserves the cutoff and waits before asking', () => {
    const { world, history, queue, asked, paths, notice } = recheck();
    history.land(landedAt, moveCart);
    world.runOffset = -1;
    queue();
    world.runOffset = 0;
    queue('2026-12-12T08:08:00Z');
    const request = asked()['3942'] as {
      refresh: number;
      run: number;
      staleRun: number;
    };
    finishSourceRefresh(paths.root, 3942, readyHead, request.refresh);
    world.preQueueChecks = 'in_progress';
    queue('2026-12-12T08:09:00Z');
    expect(world.writes).toEqual([labelled]);
    expect(asked()['3942']).toEqual({ ...request, ready: true });
    world.preQueueChecks = 'success';
    queue('2026-12-12T08:10:00Z');
    expect(asked()['3942']).toMatchObject({ run: request.staleRun });
    queue('2026-12-12T08:11:00Z');
    expect(world.writes).toEqual([labelled, labelled]);
    expect(notice).not.toHaveBeenCalled();
  });

  test('a stale refresh tells the lead once with both commits, then retries later', () => {
    const { world, history, queue, asked, paths, notice } = recheck();
    const landed = history.land(landedAt, moveCart);
    world.runOffset = -1;
    queue();
    world.runOffset = 0;
    queue('2026-12-12T08:08:00Z');
    const request = asked()['3942'] as { refresh: number };
    finishSourceRefresh(paths.root, 3942, readyHead, request.refresh);
    queue('2026-12-12T08:09:00Z');
    expect(world.writes).toEqual([labelled, labelled]);
    world.runOffset = 1;
    queue('2026-12-12T08:12:00Z');
    queue('2026-12-12T08:13:00Z');
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      null,
      expect.stringContaining(`${landed}: test merge ${history.world.merge}`),
    );
    queue('2026-12-12T08:25:00Z');
    expect(world.writes).toEqual([labelled, labelled, labelled]);
    world.runOffset = 2;
    queue('2026-12-12T08:42:00Z');
    expect(asked()['3942']).toMatchObject({
      reopened: Date.parse('2026-12-12T08:09:00Z'),
    });
    expect(asked()['3942']).not.toHaveProperty('refresh');
    expect(world.writes).toEqual([labelled, labelled, labelled, labelled]);
  });

  test.each([null, 'skipped', 'cancelled', 'in_progress'])(
    'a required job with result %s holds and reports a prolonged wait once',
    (result) => {
      const { world, history, queue, notice } = recheck();
      history.land(landedAt, moveCart);
      queue();
      history.world.checkoutBase = history.head();
      world.firstRunStarted = world.runStarted;
      world.preQueueChecks = result;
      queue('2026-12-12T08:37:00Z');
      queue('2026-12-12T08:38:00Z');
      expect(world.writes).not.toContain('@mergifyio queue');
      expect(notice).toHaveBeenCalledExactlyOnceWith(
        null,
        expect.stringContaining('waiting for required jobs'),
      );
    },
  );

  test('the deciding run passes after a stale checkout, guarded reopen and label', () => {
    const { world, history, queue, asked, paths, notice } = recheck();
    history.land(landedAt, moveCart);
    world.runOffset = -1;
    queue();
    world.runOffset = 0;
    queue('2026-12-12T08:10:00Z');
    const request = asked()['3942'] as { refresh: number };
    finishSourceRefresh(paths.root, 3942, readyHead, request.refresh);
    queue('2026-12-12T08:11:00Z');
    expect(world.writes).toEqual([labelled, labelled]);
    world.runOffset = 1;
    history.world.checkoutBase = history.head();
    history.world.merge = 'c'.repeat(40);
    queue('2026-12-12T08:12:00Z');
    expect(asked()).toEqual({});
    expect(world.writes).toEqual([labelled, labelled, '@mergifyio queue']);
    expect(notice).not.toHaveBeenCalled();
  });

  test('a current requested run releases the head even if an earlier run was reused on stale parents', () => {
    const { world, history, queue } = recheck();
    history.land(landedAt, moveCart);
    queue();
    expect(world.writes).toEqual([labelled]);
    world.runOffset = 1;
    history.world.merge = 'f'.repeat(40);
    history.world.checkoutBase = history.head();
    queue();
    expect(world.writes).toEqual([labelled, '@mergifyio queue']);
  });

  test('a result reused for this exact merge counts even with an early creation time', () => {
    const { world, history, queue } = recheck();
    history.land(landedAt, moveCart);
    history.world.checkoutBase = history.head();
    queue();
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('a later base with the landing as an ancestor satisfies admission', () => {
    const { history, queue, world } = recheck();
    const landed = history.land(landedAt, moveCart);
    history.world.checkoutBase = history.land(landedAt, []);
    history.world.common = landed;
    queue();
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('a reused pass with another head or an unknown checkout never queues', () => {
    const { history, queue, world } = recheck();
    history.land(landedAt, moveCart);
    history.world.checkoutBase = history.head();
    history.world.checkoutHead = '9'.repeat(40);
    queue();
    history.world.merge = 'unknown';
    queue();
    expect(world.writes).toEqual([labelled]);
  });

  test('a previous exact-merge pass cannot cover a stale rerun attempt', () => {
    const { world, history, run, paths } = recheck();
    const old = history.head();
    history.land(landedAt, moveCart);
    history.world.checkoutBase = history.head();
    const pull = {
      number: 3942,
      head: readyHead,
      base: PRODUCT.base,
      branch: world.pull.head.ref,
      labels: [],
    };
    const deps = {
      root: paths.root,
      run,
      settings,
      now: new Date(at),
      write: true,
      out: vi.fn(),
    };
    observeLandings({ ...deps, out: vi.fn() });
    const result = () =>
      preQueueChecks(
        run,
        { number: 3942, headRefOid: readyHead, headRefName: pull.branch },
        false,
      );
    expect(recheckHold(deps, pull, result())).toBeNull();
    expect(
      JSON.parse(readFileSync(join(paths.root, RECHECK_FILE), 'utf8')).passed[
        '3942'
      ],
    ).toMatchObject({ attempt: 1 });
    world.attempt = 2;
    history.world.checkoutBase = old;
    history.world.merge = 'd'.repeat(40);
    expect(recheckHold(deps, pull, result())).toContain('asked again');
    expect(world.writes).toEqual([labelled]);
  });
  test('a head whose checks ran on the new base is not asked again', () => {
    const { world, history, queue } = recheck();
    history.land(landedAt, moveCart);
    history.world.checkoutBase = history.head();
    world.runStarted = '2026-12-12T08:05:00Z';
    expect(queue()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test.each([
    'pre-queue skipped',
    'requested skipped',
    'requested omitted',
    'workflow skipped',
  ] as const)(
    'a complete passing run on the new base followed by a newer partial run (%s) admits without re-labelling',
    (partialKind) => {
      const { world, history, queue } = recheck();
      const landed = history.land(landedAt, moveCart);
      const configured =
        partialKind === 'requested skipped' ||
        partialKind === 'requested omitted'
          ? { ...settings, checks: ['Requested suite'] }
          : settings;
      const completeJobId = 9001;
      const partialJobId = 9002;
      history.world.jobMerges.set(completeJobId, {
        merge: '1'.repeat(40),
        base: landed,
        pull: 3942,
      });
      // Give the newer partial run a stale merge to prove admission uses the
      // earlier complete run's checkout receipt, not the partial run's.
      history.world.jobMerges.set(partialJobId, {
        merge: '2'.repeat(40),
        base: '0'.repeat(40),
        pull: 3942,
      });
      const partialJobs =
        partialKind === 'pre-queue skipped'
          ? [
              {
                id: partialJobId,
                name: 'Draft checks',
                status: 'completed',
                conclusion: 'success',
              },
              {
                name: 'Draft criterion coverage',
                status: 'completed',
                conclusion: 'success',
              },
              {
                name: 'Pre-queue checks',
                status: 'completed',
                conclusion: 'skipped',
              },
            ]
          : partialKind === 'requested skipped'
            ? [
                {
                  id: partialJobId,
                  name: 'Draft checks',
                  status: 'completed',
                  conclusion: 'success',
                },
                {
                  name: 'Draft criterion coverage',
                  status: 'completed',
                  conclusion: 'success',
                },
                {
                  name: 'Pre-queue checks',
                  status: 'completed',
                  conclusion: 'success',
                },
                {
                  name: 'Requested suite',
                  status: 'completed',
                  conclusion: 'skipped',
                },
              ]
            : partialKind === 'requested omitted'
              ? [
                  {
                    id: partialJobId,
                    name: 'Draft checks',
                    status: 'completed',
                    conclusion: 'success',
                  },
                  {
                    name: 'Draft criterion coverage',
                    status: 'completed',
                    conclusion: 'success',
                  },
                  {
                    name: 'Pre-queue checks',
                    status: 'completed',
                    conclusion: 'success',
                  },
                ]
              : [];
      world.customRuns = [
        {
          id: 48948865710,
          created_at: '2026-12-12T08:05:30Z',
          conclusion:
            partialKind === 'workflow skipped' ? 'skipped' : 'success',
          jobs: partialJobs,
        },
        {
          id: 48948865705,
          created_at: '2026-12-12T08:05:00Z',
          conclusion: 'success',
          jobs: [
            ...(configured.checks?.includes('Requested suite')
              ? [
                  {
                    name: 'Requested suite',
                    status: 'completed',
                    conclusion: 'success',
                  },
                ]
              : []),
            {
              id: completeJobId,
              name: 'Draft checks',
              status: 'completed',
              conclusion: 'success',
            },
            {
              name: 'Draft criterion coverage',
              status: 'completed',
              conclusion: 'success',
            },
            {
              name: 'Pre-queue checks',
              status: 'completed',
              conclusion: 'success',
            },
          ],
        },
      ];
      expect(queue(at, configured)).toBe(true);
      expect(world.writes).toEqual(['@mergifyio queue']);
    },
  );

  test('a complete passing run after an ask still admits when a newer partial run follows it', () => {
    const { world, history, queue, asked } = recheck();
    const oldBase = history.head();
    const landed = history.land(landedAt, moveCart);
    history.world.jobMerges.set(9101, {
      merge: '1'.repeat(40),
      base: oldBase,
      pull: 3942,
    });
    history.world.jobMerges.set(9102, {
      merge: '2'.repeat(40),
      base: landed,
      pull: 3942,
    });
    world.customRuns = [
      {
        id: 48948865705,
        created_at: '2026-12-12T08:00:00Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9101,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'success',
          },
        ],
      },
    ];
    expect(queue()).toBe(true);
    expect(world.writes).toEqual([labelled]);

    // The recheck run passed on the landed base, then a body edit triggered a
    // partial run on the same head before the next auto-queue pass.
    world.customRuns = [
      {
        id: 48948865707,
        created_at: '2026-12-12T08:11:00Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9103,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'skipped',
          },
        ],
      },
      {
        id: 48948865706,
        created_at: '2026-12-12T08:09:00Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9102,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'success',
          },
        ],
      },
      ...world.customRuns,
    ];
    expect(queue('2026-12-12T08:12:00Z')).toBe(true);
    expect(asked()).toEqual({});
    expect(world.writes).toEqual([labelled, '@mergifyio queue']);
  });

  test('a pull request whose head descends from the moving landing admits with a complete passing run even after a newer partial run', () => {
    const { world, history, queue } = recheck();
    const landed = history.land(landedAt, moveCart);
    history.world.headCommon = landed;
    // Even without a readable checkout log, head ancestry proves the landing.
    history.world.unreadableLog = true;
    world.customRuns = [
      {
        id: 48948865710,
        created_at: '2026-12-12T08:05:30Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9202,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'skipped',
          },
        ],
      },
      {
        id: 48948865705,
        created_at: '2026-12-12T08:05:00Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9201,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'success',
          },
        ],
      },
    ];
    expect(queue()).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('a pull request whose head descends from the moving landing still requires a complete passing run', () => {
    const { world, history, queue } = recheck();
    const landed = history.land(landedAt, moveCart);
    history.world.headCommon = landed;
    // Only a partial run exists: must not admit without a complete run.
    world.customRuns = [
      {
        id: 48948865710,
        created_at: '2026-12-12T08:05:30Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9301,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'skipped',
          },
        ],
      },
    ];
    expect(queue()).toBe(true);
    expect(world.writes).toEqual([labelled]);
  });

  test('a pull request whose head descends from the moving landing stays held when the newest complete run failed', () => {
    const { world, history, queue } = recheck();
    const landed = history.land(landedAt, moveCart);
    history.world.headCommon = landed;
    world.customRuns = [
      {
        id: 48948865710,
        created_at: '2026-12-12T08:05:30Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9403,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'skipped',
          },
        ],
      },
      {
        id: 48948865708,
        created_at: '2026-12-12T08:05:10Z',
        conclusion: 'failure',
        jobs: [
          {
            id: 9402,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'failure',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'failure',
          },
        ],
      },
      {
        id: 48948865705,
        created_at: '2026-12-12T08:05:00Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9401,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'success',
          },
        ],
      },
    ];
    expect(queue()).toBe(true);
    expect(world.writes).toEqual([]);
  });

  test('a pre-landing complete pass stays held even when a newer partial run succeeded on a post-landing merge', () => {
    const { world, history, queue, asked } = recheck();
    const oldBase = history.head();
    const landed = history.land(landedAt, moveCart);
    const oldCompleteJobId = 9501;
    const newPartialJobId = 9502;
    history.world.jobMerges.set(oldCompleteJobId, {
      merge: '3'.repeat(40),
      base: oldBase,
      pull: 3942,
    });
    // The newer lightweight run tested a post-landing merge, but skipped
    // Pre-queue checks, so it must never count as proof against the pre-landing pass.
    history.world.jobMerges.set(newPartialJobId, {
      merge: '4'.repeat(40),
      base: landed,
      pull: 3942,
    });
    world.customRuns = [
      {
        id: 48948865710,
        created_at: '2026-12-12T08:05:30Z',
        conclusion: 'success',
        jobs: [
          {
            id: newPartialJobId,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'skipped',
          },
        ],
      },
      {
        id: 48948865705,
        created_at: '2026-12-12T08:00:00Z',
        conclusion: 'success',
        jobs: [
          {
            id: oldCompleteJobId,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'success',
          },
        ],
      },
    ];
    expect(queue()).toBe(true);
    expect(world.writes).toEqual([labelled]);
    // The ask cutoff records the newest run so the older pre-landing pass
    // cannot be mistaken for a post-ask result.
    expect(asked()['3942']).toMatchObject({ run: 48948865710 });
  });

  test('an unreadable head ancestry compare fails closed when the checkout receipt is stale', () => {
    const { world, history, queue } = recheck();
    history.land(landedAt, moveCart);
    history.world.unreadableHeadCompare = true;
    expect(queue()).toBe(true);
    expect(world.writes).toEqual([labelled]);
  });

  test('a descending head clears an existing ask once a complete passing run is present behind a partial run', () => {
    const { world, history, queue, asked, paths } = recheck();
    const landed = history.land(landedAt, moveCart);
    history.world.headCommon = landed;
    history.world.unreadableLog = true;
    const stateFile = join(paths.root, RECHECK_FILE);
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    state.moved = {
      commit: landed,
      at: Date.parse(landedAt) + 2 * 60_000,
      paths: ['src/cart.ts'],
    };
    state.pulls['3942'] = {
      head: readyHead,
      commit: landed,
      at: Date.parse(at),
      run: 48948865710,
      attempt: 1,
    };
    writeFileSync(stateFile, JSON.stringify(state));
    world.customRuns = [
      {
        id: 48948865710,
        created_at: '2026-12-12T08:05:30Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9602,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'skipped',
          },
        ],
      },
      {
        id: 48948865705,
        created_at: '2026-12-12T08:05:00Z',
        conclusion: 'success',
        jobs: [
          {
            id: 9601,
            name: 'Draft checks',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Draft criterion coverage',
            status: 'completed',
            conclusion: 'success',
          },
          {
            name: 'Pre-queue checks',
            status: 'completed',
            conclusion: 'success',
          },
        ],
      },
    ];
    expect(queue()).toBe(true);
    expect(asked()).toEqual({});
    expect(world.writes).toEqual(['@mergifyio queue']);
  });

  test('a stale red waits for a refreshed run instead of blaming the owner', () => {
    const { world, history, queue, asked, notice } = recheck();
    history.land(landedAt, moveCart);
    queue();
    world.runOffset = 1;
    world.preQueueChecks = 'failure';
    queue('2026-12-12T08:10:00Z');
    expect(asked()['3942']).toMatchObject({ refresh: expect.any(Number) });
    expect(notice).not.toHaveBeenCalled();
    expect(world.writes).toEqual([labelled]);
  });

  test('a landing with an unreadable page and one at the API cap give different log reasons', () => {
    const { history, queue, out } = recheck();
    const files = Array.from({ length: 3000 }, (_, index) => ({
      filename: `docs/${index}.md`,
      status: 'modified' as const,
    }));
    history.world.failedPage = 3;
    history.land(landedAt, files.slice(0, 341));
    queue();
    expect(out).toHaveBeenCalledWith(
      expect.stringContaining('could not read file page 3'),
    );
    history.world.failedPage = 0;
    history.land('2026-12-12T08:09:00Z', files);
    queue('2026-12-12T08:12:00Z');
    expect(out).toHaveBeenCalledWith(
      expect.stringContaining('incomplete file list at 3000 files'),
    );
  });

  test('a head in the queue is left there', () => {
    const { world, history, queue } = recheck();
    world.pull.labels = [{ name: 'queued' }];
    history.land(landedAt, moveCart);
    expect(queue()).toBe(true);
    expect(world.writes).toEqual([]);
  });

  test('the checks are asked no sooner than GitHub can have the landing in its test merge', () => {
    const { world, history, queue, out } = recheck();
    history.land(landedAt, moveCart);
    expect(queue('2026-12-12T08:03:00Z')).toBe(true);
    expect(world.writes).toEqual([]);
    expect(out).toHaveBeenCalledWith(
      expect.stringMatching(
        /not queued: .*; asked again once GitHub's test merge has the landing$/,
      ),
    );
    expect(queue()).toBe(true);
    expect(world.writes).toEqual([labelled]);
  });

  test('a head its checks fail on when asked again is held, and its owner is told once', () => {
    const { world, history, queue, notice } = recheck();
    const landed = history.land(landedAt, moveCart);
    world.runOffset = -1;
    expect(queue()).toBe(true);
    world.runOffset = 0;
    world.firstRunStarted = world.runStarted;
    world.runStarted = '2026-12-12T08:06:30Z';
    history.world.checkoutBase = landed;
    world.preQueueChecks = 'failure';
    expect(queue('2026-12-12T08:20:00Z')).toBe(true);
    expect(queue('2026-12-12T08:30:00Z')).toBe(true);
    expect(world.writes).toEqual([labelled]);
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      owner,
      `${PRODUCT.repo}#3942 at ${readyHead} is not queued: its checks failed when asked again after ${landed.slice(0, 8)} deleted or renamed source files on ${PRODUCT.base}, so its queue draft would fail too. Merge ${PRODUCT.base}, fix what moved, and push. https://github.com/${PRODUCT.repo}/actions/runs/48948865705`,
    );
  });

  test('a refused label cannot hold the head silently', () => {
    const { world, history, queue, notice } = recheck();
    history.land(landedAt, moveCart);
    world.labelFails = true;
    queue();
    queue('2026-12-12T08:38:00Z');
    queue('2026-12-12T08:39:00Z');
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      null,
      expect.stringContaining('could not request checks'),
    );
    expect(world.writes).toEqual([]);
  });

  test('unreadable labels defer every request including the first one', () => {
    const { world, history, queue, asked } = recheck();
    history.land(landedAt, moveCart);
    Reflect.deleteProperty(world.pull, 'labels');
    queue();
    expect(world.writes).toEqual([]);
    expect(asked()).toEqual({});
  });

  test('an ask GitHub refuses is logged, not recorded, and made again on the next pass', () => {
    const { world, history, queue, out, asked } = recheck();
    history.land(landedAt, moveCart);
    world.labelFails = true;
    expect(queue()).toBe(true);
    expect(out).toHaveBeenCalledWith(
      `base-recheck: #3942 at ${readyHead}: GitHub did not add the ${settings.label} label; will retry`,
    );
    expect(world.writes).toEqual([]);
    expect(asked()).toEqual({});
    world.labelFails = false;
    expect(queue()).toBe(true);
    expect(world.writes).toEqual([labelled]);
  });

  test('a head pushed over forgets the ask, and the new head is judged on its own runs', () => {
    const { world, history, queue, asked } = recheck();
    history.land(landedAt, moveCart);
    expect(queue()).toBe(true);
    expect(Object.keys(asked())).toEqual(['3942']);
    const pushed = 'e'.repeat(40);
    world.pull.head.sha = pushed;
    world.reviewedHead = pushed;
    history.world.checkoutHead = pushed;
    history.world.checkoutBase = history.head();
    world.runStarted = '2026-12-12T08:10:00Z';
    expect(queue('2026-12-12T08:20:00Z')).toBe(true);
    expect(asked()).toEqual({});
    expect(world.writes).toEqual([labelled, '@mergifyio queue']);
  });

  test('landings it cannot read hold every head into the base for the pass', () => {
    const { world, history, queue, out } = recheck();
    history.land(landedAt, moveCart);
    history.world.unreadable = true;
    expect(queue()).toBe(false);
    expect(out).toHaveBeenCalledWith(
      `auto-queue: #3942 at ${readyHead}: not queued: could not read the landings on the base for its re-check; will retry`,
    );
    expect(world.writes).toEqual([]);
    // Read on the next pass, the move is not missed.
    history.world.unreadable = false;
    expect(queue()).toBe(true);
    expect(world.writes).toEqual([labelled]);
  });

  test('a project without source paths, or with a dispatch request, is unchanged', () => {
    const { world, history, queue } = recheck();
    history.land(landedAt, moveCart);
    expect(queue(at, { ...settings, sourcePaths: undefined })).toBe(true);
    expect(world.writes).toEqual(['@mergifyio queue']);
    expect(history.world.reads).toBe(0);
    expect(
      rechecks({ ...settings, kind: 'dispatch', workflow: 'heavy.yml' }),
    ).toBe(false);
  });

  describe('reading the moves', () => {
    const seen = Date.parse('2026-12-12T09:00:00Z');
    const settle = 2 * 60_000;
    const read = (history: ReturnType<typeof baseHistory>, before: string) =>
      movedSources(
        history.wrap(() => {
          throw new Error('unexpected request');
        }),
        before,
        history.head(),
        (path) => path.startsWith('src/'),
        seen,
      );

    test('the newest move counts, from its landing', () => {
      const history = baseHistory('2026-12-12T07:00:00Z');
      const first = history.head();
      history.land('2026-12-12T08:00:00Z', moveCart);
      const newest = history.land('2026-12-12T08:10:00Z', [
        { filename: 'src/price.ts', status: 'removed' },
      ]);
      history.land('2026-12-12T08:20:00Z', [
        { filename: 'src/cart.ts', status: 'modified' },
      ]);
      expect(read(history, first)).toEqual({
        commit: newest,
        at: Date.parse('2026-12-12T08:10:00Z') + settle,
        paths: ['src/price.ts'],
      });
    });

    test('an old base it cannot find, or too many landings, count as moving files when seen', () => {
      const history = baseHistory('2026-12-12T07:00:00Z');
      const first = history.head();
      for (let landing = 0; landing < 31; landing++)
        history.land('2026-12-12T08:00:00Z', []);
      const moved = { commit: history.head(), at: seen + settle, paths: [] };
      expect(read(history, first)).toEqual(moved);
      expect(read(history, 'a'.repeat(40))).toEqual(moved);
    });

    test.each([300, 341])(
      'reads all %i modifications without holding',
      (count) => {
        const history = baseHistory(landedAt);
        const before = history.head();
        history.land(
          landedAt,
          Array.from({ length: count }, (_, i) => ({
            filename: `src/${i}`,
            status: 'modified' as const,
          })),
        );
        expect(read(history, before)).toBeNull();
        expect(history.world.reads).toBe(5);
      },
    );

    test('finds a deletion on the last page and distinguishes a failed page', () => {
      const history = baseHistory(landedAt);
      const before = history.head();
      history.land(landedAt, [
        ...Array.from({ length: 340 }, (_, i) => ({
          filename: `src/${i}`,
          status: 'added' as const,
        })),
        { filename: 'src/cart.ts', status: 'removed' },
      ]);
      expect(read(history, before)?.paths).toEqual(['src/cart.ts']);
      history.world.failedPage = 4;
      expect(read(history, before)?.reason).toBe('could not read file page 4');
    });

    test('a landing whose files it cannot read whole counts as moving files', () => {
      const history = baseHistory('2026-12-12T07:00:00Z');
      const first = history.head();
      const unread = history.land('2026-12-12T08:00:00Z', []);
      history.world.unreadableFiles.add(unread);
      expect(read(history, first)).toMatchObject({ commit: unread });
      const huge = history.land(
        '2026-12-12T08:10:00Z',
        Array.from({ length: 3000 }, (_, index) => ({
          filename: `docs/${index}.md`,
          status: 'modified' as const,
        })),
      );
      expect(read(history, unread)).toMatchObject({
        commit: huge,
        reason: 'incomplete file list at 3000 files',
      });
    });
  });
});
