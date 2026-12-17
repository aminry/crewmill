import { existsSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { autoQueue } from '../auto-queue.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT } from '../project.ts';
import { watchQueueCommands } from '../queue-command.ts';
import type { QueueGate, QueueGateResult } from '../queue-gate.ts';
import { readQueueWaits, recordQueueWait } from '../queue-wait.ts';
import { enqueueReview, withReviews } from '../review-request.ts';
import type { Runner } from '../runner.ts';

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
    runStarted: '2026-12-12T08:00:00Z',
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
  };
  const run = vi.fn<Runner>((command, args) => {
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
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: world.checkHead ?? pull.head.sha,
                      statusCheckRollup: world.missingRollup
                        ? null
                        : { contexts: { nodes: [] } },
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
      const latest = {
        id: runId,
        run_attempt: 1,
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
            : world.preQueueChecks === 'failure'
              ? 'failure'
              : world.draftChecks,
      };
      const runs = world.firstRunStarted
        ? [
            latest,
            {
              ...latest,
              id: runId - 1,
              created_at: world.firstRunStarted,
              status: 'completed',
              conclusion: 'success',
            },
          ]
        : [latest];
      return ok({ total_count: runs.length, workflow_runs: runs });
    }
    const earlierRun =
      endpoint ===
      `${repo}/actions/runs/${runId - 1}/attempts/1/jobs?per_page=100`;
    if (
      earlierRun ||
      endpoint === `${repo}/actions/runs/${runId}/attempts/1/jobs?per_page=100`
    ) {
      const preQueueChecks = earlierRun ? 'success' : world.preQueueChecks;
      return ok({
        total_count: preQueueChecks === null ? 2 : 3,
        jobs: [
          {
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
        [{ event: 'labeled', id: world.event, label: { name: 'dequeued' } }],
      ]);
    if (endpoint === `${repo}/issues/${number}/comments?per_page=100`) {
      const comments = world.reviewedHead
        ? [
            {
              body: `### G5 review of #${number} at ${world.reviewedHead}\n\n**APPROVE**\n`,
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
    const state = { state: 'pending' as QueueGateResult['state'] };
    const gate = vi.fn<QueueGate>(() => ({
      state: state.state,
      runs: state.state === 'failed' ? [41, 42] : [],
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
    ]);
    request(made);
    expect(made.pass()).toBe(true);
    expect(made.gate.mock.calls.at(-1)).toEqual([
      number,
      second,
      'builder/issue',
    ]);
    made.gate.mockClear();
    made.world.closed = true;
    expect(made.pass()).toBe(true);
    expect(made.gate).toHaveBeenCalledWith(
      number,
      second,
      'builder/issue',
      true,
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
      [number, first, 'builder/issue', true],
      [number, second, 'builder/issue'],
    ]);
    gate.mockClear();
    expect(pass()).toBe(true);
    expect(pass()).toBe(true);
    expect(gate.mock.calls.filter((call) => call[3])).toEqual([
      [number, first, 'builder/issue', true],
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
      [number]: { stops: [{ head: second, branch: 'builder/issue' }] },
    });
    expect(pass()).toBe(true);
    expect(state()).toEqual({});
    expect(pass()).toBe(true);
    const stop = [number, second, 'builder/issue', true];
    expect(gate.mock.calls).toEqual([stop, stop]);
  });

  test('stops a replaced head while the gate is off', () => {
    const { paths, pass, gate, first, number } = pushedOver();
    writeFileSync(join(paths.root, 'queue-gate.off'), '');
    expect(pass()).toBe(true);
    expect(gate.mock.calls).toEqual([[number, first, 'builder/issue', true]]);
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
});
