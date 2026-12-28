import { mergifyLanded } from '../mergify-landed.ts';
import {
  utimesSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { FactoryState } from '../fold.ts';
import { factoryPaths, type Paths } from '../log.ts';
import { current, record } from '../state.ts';
import { readTestAreas, type TestAreas } from '../main-health-areas.ts';
import { OPS_HOOKS, PRODUCT, PRODUCT_CONFIG_COMMIT } from '../project.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';
import {
  applyStackedRequeues,
  draftReserved,
  runnerLossDrops,
  areaRequeueHeadMarker,
  areaRequeueMarker,
  classifyDraftRunFailures,
  decideStackedDraftMembers,
  formatRequeueComment,
  queueKnownFlake,
  planStackedRequeues,
  requeueStackedDrafts,
  verifyMergifySpine,
  type ClosedDraft,
  type DraftJob,
  type SpineCommit,
} from '../queue-requeue.ts';
import { failingTests } from '../red-report.ts';
import type { Runner } from '../runner.ts';

const REPO = PRODUCT.repo;
const BASE = PRODUCT.base;
const BOT = PRODUCT.mergeQueue.bot;
const PREFIX = PRODUCT.mergeQueue.branchPrefix;
const OWNER = PRODUCT.owner;

const sha = (hex: string) => hex.repeat(40);
const MAIN_SHA = sha('0');
const HEAD_100 = sha('1');
const HEAD_200 = sha('2');
const MERGE_100 = sha('a');
const MERGE_200 = sha('b');

const DRAFT = 500;
const GUILTY = 100;
const INNOCENT = 200;
const RUN_ID = 90001;
const CREATED_AT = '2026-12-20T05:00:00Z';
const CLOSED_AT = '2026-12-20T05:10:00Z';
const LEFT_AT = '2026-12-20T05:11:00Z';
const NOW = new Date('2026-12-20T05:15:00Z');

const TEST_STEP_CONFIG = {
  checkSteps: ['Check production bundle budgets'],
  testSteps: ['Run local stack browser tests'],
};

const TEST_AREAS: TestAreas = {
  testFiles: {
    'apps/web/e2e/local/share.spec.ts': ['sharing'],
    'apps/web/e2e/local/billing-share.spec.ts': ['billing', 'sharing'],
  },
  areas: {
    web: { paths: ['apps/web/**'], labels: ['epic:web'] },
    sharing: { paths: ['src/sharing/**'], labels: ['epic:sharing'] },
    billing: { paths: ['src/billing/**'], labels: ['epic:billing'] },
    service: { paths: ['services/**'], labels: ['epic:service'] },
  },
};

const ok = (data: unknown) => ({
  code: 0,
  stdout: typeof data === 'string' ? data : JSON.stringify(data),
  stderr: '',
});
const fail = (stderr = 'gh: Server Error (HTTP 500)') => ({
  code: 1,
  stdout: '',
  stderr,
});

function mergifyComment(
  state: string,
  leftAt = LEFT_AT,
  code = 'CHECKS_FAILED',
) {
  const payload = {
    version: 1,
    state,
    queued_at: CREATED_AT,
    ...(state === 'queued' ? {} : { left_at: leftAt }),
    ...(state === 'dequeued'
      ? { dequeue_reason: { code, label: 'checks failed' } }
      : {}),
  };
  return {
    author: BOT,
    at: CREATED_AT,
    body: `<!---\nDO NOT EDIT\n-*- Mergify Payload -*-\n${JSON.stringify(payload)}\n-*- Mergify Payload End -*-\n-->\n\n### Queue status`,
  };
}

interface World {
  drafts: ClosedDraft[];
  commits: Record<number, SpineCommit[]>;
  runs: Record<
    string,
    {
      id: number;
      path: string;
      status: string;
      conclusion: string | null;
      created_at: string;
      run_attempt: number;
    }[]
  >;
  jobs: Record<number, DraftJob[]>;
  logs: Record<number, { code: number; stdout: string }>;
  pulls: Record<
    number,
    {
      number: number;
      state: string;
      draft: boolean;
      changed_files: number;
      labels: { name: string }[];
      head: { sha: string; ref: string; repo: { full_name: string } };
      base: { ref: string };
      body?: string;
    }
  >;
  files: Record<number, { filename: string; previous_filename?: string }[]>;
  compares: Record<string, { filename: string; previous_filename?: string }[]>;
  comments: Record<number, { author: string; at: string; body: string }[]>;
  gateGreen: Record<string, boolean>;
  failPostOn?: number;
}

function stackedWorld(overrides: Partial<World> = {}): World {
  const world: World = {
    drafts: [
      {
        number: DRAFT,
        title: `merge queue: checking #${INNOCENT} on ${BASE} (0000000), stacked on #${GUILTY}`,
        state: 'closed',
        created_at: CREATED_AT,
        updated_at: CLOSED_AT,
        closed_at: CLOSED_AT,
        merged_at: null,
        user: { login: BOT },
        head: { ref: `${PREFIX}abc123`, sha: MERGE_200 },
        base: { ref: BASE, sha: MAIN_SHA },
      },
    ],
    commits: {
      [DRAFT]: [
        {
          sha: HEAD_100,
          author: { login: OWNER },
          parents: [{ sha: MAIN_SHA }],
        },
        {
          sha: HEAD_200,
          author: { login: OWNER },
          parents: [{ sha: MAIN_SHA }],
        },
        {
          sha: MERGE_100,
          author: { login: BOT },
          commit: { message: `Merge of PR ${GUILTY}` },
          parents: [{ sha: MAIN_SHA }, { sha: HEAD_100 }],
        },
        {
          sha: MERGE_200,
          author: { login: BOT },
          commit: { message: `Merge of PR ${INNOCENT}` },
          parents: [{ sha: MERGE_100 }, { sha: HEAD_200 }],
        },
      ],
    },
    runs: {
      [MERGE_200]: [
        {
          id: RUN_ID,
          path: `.github/workflows/${PRODUCT.workflows.ci}`,
          status: 'completed',
          conclusion: 'cancelled',
          created_at: CREATED_AT,
          run_attempt: 1,
        },
      ],
    },
    jobs: {
      [RUN_ID]: [
        {
          id: 7001,
          name: 'Local stack browser tests (shard 1)',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: 'Run local stack browser tests',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        },
        {
          id: 7002,
          name: 'Local browser tests',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: 'Report the required browser check',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        },
        {
          id: 7003,
          name: 'CI result',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: "Report the run's result",
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        },
      ],
    },
    logs: {
      7001: {
        code: 0,
        stdout:
          '2026-12-20T05:09:00Z   1) [local-chromium] › apps/web/e2e/local/share.spec.ts:24:5 › invite link opens\n',
      },
    },
    pulls: {
      [GUILTY]: {
        number: GUILTY,
        state: 'open',
        draft: false,
        changed_files: 1,
        labels: [{ name: 'dequeued' }],
        head: {
          sha: HEAD_100,
          ref: 'backend-a/issue-1',
          repo: { full_name: REPO },
        },
        base: { ref: BASE },
      },
      [INNOCENT]: {
        number: INNOCENT,
        state: 'open',
        draft: false,
        changed_files: 1,
        labels: [{ name: 'dequeued' }],
        head: {
          sha: HEAD_200,
          ref: 'frontend-a/issue-2',
          repo: { full_name: REPO },
        },
        base: { ref: BASE },
      },
    },
    files: {
      [GUILTY]: [{ filename: 'src/sharing/invite.ts' }],
      [INNOCENT]: [{ filename: 'apps/web/src/button.tsx' }],
    },
    compares: {},
    comments: {
      [GUILTY]: [mergifyComment('dequeued')],
      [INNOCENT]: [mergifyComment('dequeued')],
    },
    gateGreen: {
      [HEAD_100]: true,
      [HEAD_200]: true,
    },
    ...overrides,
  };
  return world;
}

function emptyState(paths: Paths): FactoryState {
  for (const [number, role] of [
    [GUILTY, 'backend-a'],
    [INNOCENT, 'frontend-a'],
  ] as const) {
    record(paths, () => ({
      by: 'collector:github',
      op: 'set',
      subject: `pr:${number}`,
      state: 'review',
      role,
    }));
  }
  return current(paths);
}

function harness(world: World) {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('queue-requeue-') });
  mkdirSync(paths.root, { recursive: true });
  const posts: { pr: number; body: string }[] = [];
  const calls: string[] = [];
  let nextCommentId = 8000;

  const run: Runner = (command, args) => {
    expect(command).toBe('gh');
    const path = args.find((arg) => arg.startsWith('repos/')) ?? args[1] ?? '';
    calls.push(`${args.includes('POST') ? 'POST ' : ''}${path}`);
    if (path === 'rate_limit')
      return ok({ resources: { core: { limit: 5000, remaining: 4500 } } });
    if (path === `repos/${REPO}/actions/variables?per_page=100`)
      return ok({
        variables: [
          {
            name: PRODUCT.mergeQueue.variable,
            value: PRODUCT.mergeQueue.value,
            updated_at: '2026-12-19T00:00:00Z',
          },
        ],
      });
    if (path.startsWith(`repos/${REPO}/pulls?state=closed`))
      return ok(world.drafts);

    const commitsMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/commits\?/.exec(
      path,
    );
    if (commitsMatch) {
      const commits = world.commits[Number(commitsMatch[1])];
      return commits ? ok([commits]) : fail();
    }

    const runsMatch =
      /^repos\/[^/]+\/[^/]+\/actions\/runs\?head_sha=([0-9a-f]{40})/.exec(path);
    if (runsMatch)
      return ok({ workflow_runs: world.runs[runsMatch[1]!] ?? [] });

    const jobsMatch =
      /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/(?:attempts\/\d+\/)?jobs\?/.exec(
        path,
      );
    if (jobsMatch) {
      const jobs = world.jobs[Number(jobsMatch[1])];
      return jobs ? ok({ total_count: jobs.length, jobs }) : fail();
    }

    const logMatch = /^repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)\/logs$/.exec(
      path,
    );
    if (logMatch) {
      const entry = world.logs[Number(logMatch[1])];
      return entry
        ? { code: entry.code, stdout: entry.stdout, stderr: '' }
        : fail();
    }

    const filesMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files\?/.exec(path);
    if (filesMatch) {
      const files = world.files[Number(filesMatch[1])];
      return files ? ok([files]) : fail();
    }

    const compareMatch =
      /^repos\/[^/]+\/[^/]+\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(
        path,
      );
    if (compareMatch) {
      const files = world.compares[`${compareMatch[1]}...${compareMatch[2]}`];
      return files ? ok({ files }) : fail();
    }

    const pullMatch = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(path);
    if (pullMatch) {
      const pull = world.pulls[Number(pullMatch[1])];
      return pull ? ok(pull) : fail();
    }

    const gateMatch =
      /^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-runs\?/.exec(path);
    if (gateMatch) {
      const head = gateMatch[1]!;
      return ok({
        check_runs: world.gateGreen[head]
          ? [
              {
                id: 1,
                name: PRODUCT.reviewGates.name,
                head_sha: head,
                status: 'completed',
                conclusion: 'success',
                app: { id: PRODUCT.reviewGates.appId },
              },
            ]
          : [],
      });
    }

    const commentsMatch = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments/.exec(
      path,
    );
    if (commentsMatch) {
      const pr = Number(commentsMatch[1]);
      if (args.includes('POST')) {
        if (world.failPostOn === pr) return fail();
        const body = args[args.indexOf('-f') + 1]!.slice('body='.length);
        posts.push({ pr, body });
        (world.comments[pr] ??= []).push({
          author: OWNER,
          at: NOW.toISOString(),
          body,
        });
        return ok({ id: nextCommentId++, created_at: NOW.toISOString() });
      }
      return ok(
        (world.comments[pr] ?? []).map((one) => JSON.stringify(one)).join('\n'),
      );
    }

    throw new Error(`Unexpected gh call: ${args.join(' ')}`);
  };

  return { paths, run, posts, calls, state: emptyState(paths) };
}

function heldWorld() {
  let beforeRead: ((path: string) => void) | undefined;
  const world = stackedWorld();
  const draft = world.drafts[0]!;
  draft.state = 'open';
  draft.closed_at = null;
  world.pulls[INNOCENT]!.labels = [{ name: 'queued' }];
  world.comments[INNOCENT] = [mergifyComment('queued')];
  world.runs[MERGE_200]![0]!.conclusion = 'failure';
  world.jobs[RUN_ID] = [
    {
      id: 7001,
      name: 'Web',
      status: 'completed',
      conclusion: 'failure',
      steps: [{ name: 'Tests', status: 'in_progress', conclusion: null }],
    },
  ];
  const h = harness(world);
  const run: Runner = (cmd, args) => {
    if (args.includes(`repos/${REPO}/pulls/${draft.number}`)) return ok(draft);
    if (
      args.includes(`repos/${REPO}/pulls?state=closed`) ||
      args.some((arg) => arg.includes('pulls?state=closed'))
    )
      return ok([]);
    if (!args.includes('POST'))
      beforeRead?.(args.find((arg) => arg.startsWith('repos/')) ?? '');
    return h.run(cmd, args);
  };
  h.state.subjects[`train:q${DRAFT}`] = {
    ...h.state.subjects[`pr:${INNOCENT}`]!,
    state: 'red',
    fields: { checking: [INNOCENT], head: MERGE_200 },
  };
  const notify = vi.fn<(role: string, message: string) => boolean>(() => true);
  const pass = (min = 0) =>
    requeueStackedDrafts({
      ...h,
      run,
      notify,
      now: new Date(NOW.getTime() + min * 60000),
      write: true,
      allowLostJobs: true,
    });
  let queuedAt = CREATED_AT;
  const drop = (min = 0) => {
    world.pulls[INNOCENT]!.labels = [{ name: 'dequeued' }];
    const left = mergifyComment(
      'dequeued',
      new Date(NOW.getTime() + min * 60000 + 1000).toISOString(),
      'MANUAL',
    );
    left.body = left.body.replace(CREATED_AT, queuedAt);
    world.comments[INNOCENT]!.push(left);
  };
  const holdDecision = () => {
    h.state.subjects['ask:hold'] = {
      ...h.state.subjects[`pr:${INNOCENT}`]!,
      kind: 'ask',
      id: 'hold',
      state: 'open',
      links: [`pr:${INNOCENT}`],
    };
  };
  const next = (min: number) => {
    const previous = draft.number;
    draft.number++;
    draft.created_at = new Date(NOW.getTime() + min * 60000).toISOString();
    world.pulls[INNOCENT]!.labels = [{ name: 'queued' }];
    const status = mergifyComment('queued');
    queuedAt = draft.created_at;
    status.body = status.body.replace(CREATED_AT, queuedAt);
    world.comments[INNOCENT]!.push(status);
    world.commits[draft.number] = world.commits[previous]!;
    const ci = world.runs[MERGE_200]![0]!;
    ci.id++;
    world.jobs[ci.id] = world.jobs[RUN_ID]!;
    h.state.subjects[`train:q${draft.number}`] =
      h.state.subjects[`train:q${previous}`]!;
    delete h.state.subjects[`train:q${previous}`];
  };
  return {
    ...h,
    world,
    pass,
    drop,
    notify,
    draft,
    next,
    holdDecision,
    intercept: (hook: (path: string) => void) => {
      beforeRead = hook;
    },
  };
}

describe('runner loss before Mergify releases a draft', () => {
  test('resumes each recorded step once on a stacked single-member draft', () => {
    const h = heldWorld();
    h.pass();
    h.pass();
    expect(h.posts.map((p) => p.body)).toEqual(['@mergifyio dequeue']);
    h.drop();
    expect(h.pass(1).requeuedKeys.has(`${DRAFT}:${INNOCENT}`)).toBe(true);
    h.pass(2);
    expect(h.posts.map((p) => p.body)).toEqual([
      '@mergifyio dequeue',
      '@mergifyio requeue',
    ]);
    expect(h.notify).not.toHaveBeenCalled();
  });
  test('a receipt lost after the queue write is confirmed without a second post', () => {
    const h = heldWorld();
    h.pass();
    h.drop();
    h.pass(1);
    const file = join(h.paths.root, 'queue-requeue.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const row = saved.requeued[`${INNOCENT}:${HEAD_200}`];
    expect(row.held.phase).toBe('queue');
    row.posted = false;
    writeFileSync(file, JSON.stringify(saved));
    h.pass(2);
    h.next(3);
    h.world.runs[MERGE_200]![0]!.conclusion = 'success';
    h.pass(8);
    expect(h.posts).toHaveLength(2);
    expect(h.notify).not.toHaveBeenCalled();
    expect(
      JSON.parse(readFileSync(file, 'utf8')).requeued[`${INNOCENT}:${HEAD_200}`]
        .held.phase,
    ).toBe('confirmed');
  });
  test.each(['known flake', 'area', 'timeout'])(
    'a prior %s reservation prevents removal',
    (cause) => {
      const h = heldWorld();
      writeFileSync(
        join(h.paths.root, 'queue-requeue.json'),
        JSON.stringify({
          requeued: {
            [`${INNOCENT}:${HEAD_200}`]: {
              draft: cause === 'known flake' ? 0 : DRAFT - 1,
              runId: cause === 'known flake' ? 0 : RUN_ID - 1,
              at: Date.parse(CREATED_AT) - 60000,
              posted: true,
              knownFlake: cause === 'known flake',
              lost: cause === 'timeout',
              limits: cause === 'timeout' ? ['Web'] : [],
            },
          },
        }),
      );
      h.pass();
      expect(h.posts).toEqual([]);
    },
  );
  test('a warning returns a later natural removal to both drop reporters', () => {
    const h = heldWorld();
    h.world.failPostOn = INNOCENT;
    h.pass();
    delete h.world.failPostOn;
    expect(draftReserved(h.paths.root, INNOCENT, HEAD_200, DRAFT)).toBe(true);
    h.pass(6);
    expect(h.notify).toHaveBeenCalledTimes(1);
    h.drop(10);
    expect(h.pass(35).requeuedKeys.has(`${DRAFT}:${INNOCENT}`)).toBe(false);
    expect(draftReserved(h.paths.root, INNOCENT, HEAD_200, DRAFT)).toBe(false);
    expect(runnerLossDrops(h.paths.root, INNOCENT).has(CREATED_AT)).toBe(false);
    expect(h.posts).toEqual([]);
  });
  test('keeps the earlier drop reserved when the second removal fails', () => {
    const h = heldWorld();
    h.pass();
    h.drop();
    h.pass(1);
    h.next(3);
    h.world.failPostOn = INNOCENT;
    h.pass(3);
    const keys = h.pass(9).requeuedKeys;
    expect(keys.has(`${DRAFT}:${INNOCENT}`)).toBe(true);
    expect(keys.has(`${DRAFT + 1}:${INNOCENT}`)).toBe(false);
    expect(draftReserved(h.paths.root, INNOCENT, HEAD_200, DRAFT)).toBe(true);
    expect(runnerLossDrops(h.paths.root, INNOCENT)).toEqual(
      new Set([CREATED_AT]),
    );
  });
  test.each(['decision', 'off', 'hold'] as const)(
    'a %s between commands stops re-entry',
    (mode) => {
      const h = heldWorld();
      h.pass();
      h.drop();
      if (mode === 'decision') h.holdDecision();
      if (mode === 'off')
        writeFileSync(join(h.paths.root, 'mergify-landed.off'), '');
      if (mode === 'hold')
        h.world.pulls[INNOCENT]!.labels.push({ name: 'hold' });
      h.pass(1);
      expect(h.posts).toHaveLength(1);
    },
  );
  test.each([
    'drop',
    'readmission',
    'attempt',
    'new run',
    'pending',
    'head',
    'off',
    'decision',
  ] as const)('revalidates %s before removing the member', (mode) => {
    const h = heldWorld();
    let reads = 0;
    h.intercept((path) => {
      if (!path.includes('/actions/runs?head_sha=') || ++reads !== 2) return;
      switch (mode) {
        case 'drop':
          h.world.comments[INNOCENT]!.push(mergifyComment('dequeued'));
          break;
        case 'readmission':
          h.world.comments[INNOCENT]!.push({
            ...mergifyComment('queued'),
            body: mergifyComment('queued').body.replace(CREATED_AT, CLOSED_AT),
          });
          break;
        case 'attempt':
          h.world.runs[MERGE_200]![0]!.run_attempt++;
          break;
        case 'new run':
          h.world.runs[MERGE_200]![0]!.id++;
          h.world.jobs[RUN_ID + 1] = h.world.jobs[RUN_ID]!;
          break;
        case 'pending':
          writeFileSync(
            join(h.paths.root, 'queue-commands.json'),
            JSON.stringify([
              {
                number: INNOCENT,
                head: HEAD_200,
                at: NOW.getTime(),
                command: 'queue',
                id: 12345,
              },
            ]),
          );
          break;
        case 'head':
          h.world.pulls[INNOCENT]!.head.sha = HEAD_100;
          break;
        case 'off':
          writeFileSync(join(h.paths.root, 'mergify-landed.off'), '');
          break;
        case 'decision':
          h.holdDecision();
          break;
      }
    });
    h.pass();
    expect(reads).toBe(2);
    expect(h.posts).toEqual([]);
  });
  test.each(['entry', 'hold', 'off'] as const)(
    'revalidates %s under the queue lock',
    (mode) => {
      const h = heldWorld();
      h.pass();
      h.drop();
      let reads = 0;
      h.intercept((path) => {
        if (path !== `repos/${REPO}/pulls/${INNOCENT}` || ++reads !== 2) return;
        if (mode === 'entry')
          h.world.comments[INNOCENT]!.push(mergifyComment('queued'));
        if (mode === 'hold')
          h.world.pulls[INNOCENT]!.labels.push({
            name: PRODUCT.labels.blocked,
          });
        if (mode === 'off')
          writeFileSync(join(h.paths.root, 'mergify-landed.off'), '');
      });
      h.pass(1);
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(h.posts).toHaveLength(1);
    },
  );
  test('a missing dequeue receipt leaves a durable warning and no duplicate', () => {
    const h = heldWorld();
    h.world.failPostOn = INNOCENT;
    h.pass();
    delete h.world.failPostOn;
    h.pass(1);
    h.pass(10);
    h.pass(11);
    expect(h.posts).toEqual([]);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });
  test('an open draft released just before removal is left to Mergify', () => {
    const h = heldWorld();
    let reads = 0;
    Object.defineProperty(h.draft, 'state', {
      enumerable: true,
      get: () => (++reads === 1 ? 'open' : 'closed'),
    });
    h.pass();
    expect(reads).toBe(2);
    expect(h.posts).toEqual([]);
  });
  test('the oldest retry leaves the budget after one day', () => {
    const h = heldWorld();
    h.pass();
    h.drop();
    h.pass(1);
    h.next(3);
    h.pass(3);
    h.drop(3);
    h.pass(4);
    h.next(1442);
    h.pass(1442);
    expect(h.posts).toHaveLength(5);
    expect(h.notify).not.toHaveBeenCalled();
  });
  test('the third runner loss on this head tells the lead once', () => {
    const h = heldWorld();
    h.pass();
    h.drop();
    h.pass(1);
    h.next(3);
    h.pass(3);
    expect(h.posts).toHaveLength(3);
    h.drop(3);
    h.pass(4);
    h.next(6);
    h.pass(6);
    h.pass(7);
    expect(h.posts).toHaveLength(4);
    expect(
      h.notify.mock.calls.filter(([role]) => role === 'lead'),
    ).toHaveLength(1);
  });
  test('a later reservation check leaves a decision-held pull queued', () => {
    const h = heldWorld();
    h.state.subjects['ask:stop'] = {
      ...h.state.subjects[`pr:${INNOCENT}`]!,
      kind: 'ask',
      id: 'stop',
      state: 'open',
      links: [`pr:${INNOCENT}`],
    };
    h.pass();
    expect(h.posts).toEqual([]);
  });
  test('a newer head between commands gets no admission and a warning', () => {
    const h = heldWorld();
    h.pass();
    h.drop();
    h.world.pulls[INNOCENT]!.head.sha = HEAD_100;
    h.pass(6);
    h.pass(7);
    expect(h.posts).toHaveLength(1);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });
  test.each([
    'test',
    'timeout',
    'unreadable',
    'moved',
    'hold',
    'closed',
    'unapproved',
    'batch',
    'released',
    'off',
    'no verdict',
  ] as const)('leaves %s alone', (mode) => {
    const h = heldWorld();
    const pull = h.world.pulls[INNOCENT]!;
    const jobs = h.world.jobs[RUN_ID]!;
    switch (mode) {
      case 'test':
        jobs.push({
          id: 7003,
          name: 'Backend',
          status: 'completed',
          conclusion: 'failure',
          steps: [{ name: 'Test', status: 'completed', conclusion: 'failure' }],
        });
        break;
      case 'timeout':
        jobs.push({
          id: 7003,
          name: 'Backend',
          status: 'completed',
          conclusion: 'timed_out',
          steps: [],
        });
        break;
      case 'unreadable':
        delete h.world.jobs[RUN_ID];
        break;
      case 'moved':
        pull.head.sha = HEAD_100;
        break;
      case 'hold':
        pull.labels.push({ name: 'hold' });
        break;
      case 'closed':
        pull.state = 'closed';
        break;
      case 'unapproved':
        h.world.gateGreen[HEAD_200] = false;
        break;
      case 'batch':
        h.draft.title = `merge queue: checking #${INNOCENT} + #${GUILTY} on ${BASE}`;
        break;
      case 'released':
        h.draft.state = 'closed';
        break;
      case 'off':
        writeFileSync(join(h.paths.root, 'mergify-landed.off'), '');
        break;
      case 'no verdict':
        jobs.push({
          id: 7003,
          name: 'train-watch',
          status: 'completed',
          conclusion: 'failure',
          steps: [],
        });
        break;
    }
    h.pass();
    expect(h.posts).toEqual([]);
  });
  test('tells the owner once after an unconfirmed queue write', () => {
    const h = heldWorld();
    h.pass();
    h.drop();
    h.world.failPostOn = INNOCENT;
    h.pass(1);
    h.pass(8);
    h.pass(9);
    expect(h.posts).toHaveLength(1);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });
});

describe('failingTests Vitest project prefix support', () => {
  test('parses Vitest lines with a workspace project prefix alongside standard lines', () => {
    const log = [
      '2026-12-20T05:32:16.666Z  FAIL   contract  scripts/factory/contract/runner-drift.test.ts > watches runner-drift',
      '2026-12-20T05:32:17.000Z  FAIL  apps/web/src/app.test.ts > renders',
      '2026-12-20T05:32:18.000Z   1) [visual] › apps/web/e2e/visual/screens.spec.ts:49:5 › screen diff ',
    ].join('\n');
    expect(failingTests(log)).toEqual([
      'scripts/factory/contract/runner-drift.test.ts > watches runner-drift',
      'apps/web/src/app.test.ts > renders',
      'apps/web/e2e/visual/screens.spec.ts > screen diff',
    ]);
  });
});

describe('verifyMergifySpine', () => {
  test('verifies an unbroken bot-authored merge spine with two or more members', () => {
    const world = stackedWorld();
    const result = verifyMergifySpine(world.drafts[0]!, world.commits[DRAFT]!);
    expect(result).toEqual({
      ok: true,
      members: [
        {
          number: GUILTY,
          mergeSha: MERGE_100,
          baseSha: MAIN_SHA,
          headSha: HEAD_100,
        },
        {
          number: INNOCENT,
          mergeSha: MERGE_200,
          baseSha: MERGE_100,
          headSha: HEAD_200,
        },
      ],
    });
  });

  test('rejects solo drafts and non-bot commits on the spine', () => {
    const solo = stackedWorld();
    solo.commits[DRAFT] = [
      {
        sha: MERGE_200,
        author: { login: BOT },
        commit: { message: `Merge of PR ${INNOCENT}` },
        parents: [{ sha: MAIN_SHA }, { sha: HEAD_200 }],
      },
    ];
    expect(verifyMergifySpine(solo.drafts[0]!, solo.commits[DRAFT]!)).toEqual({
      ok: false,
      reason: 'not-stacked',
      members: [
        {
          number: INNOCENT,
          mergeSha: MERGE_200,
          baseSha: MAIN_SHA,
          headSha: HEAD_200,
        },
      ],
    });

    const forged = stackedWorld();
    forged.commits[DRAFT]![2]!.author = { login: 'someone-else' };
    expect(
      verifyMergifySpine(forged.drafts[0]!, forged.commits[DRAFT]!).ok,
    ).toBe(false);
  });

  test('accepts a spine when main moved after the draft was built', () => {
    const moved = stackedWorld();
    moved.drafts[0]!.base.sha = sha('9');
    expect(
      verifyMergifySpine(moved.drafts[0]!, moved.commits[DRAFT]!).members.map(
        (m) => m.number,
      ),
    ).toEqual([GUILTY, INNOCENT]);
  });
});

test('a landing receipt from between a move and its discovery cannot suppress the reused pull', () => {
  const h = harness(stackedWorld());
  const time = (minutes: number) => new Date(NOW.getTime() + minutes * 60000);
  const cut = time(-10).toISOString().replace('.000Z', 'Z');
  const result = record(
    h.paths,
    () => ({
      by: 'collector:repository',
      subject: 'collector:repository',
      op: 'repository',
      fields: { id: 64, slug: PRODUCT.repo, cut },
    }),
    { now: () => time(-2) },
  );
  expect(result.written, result.written ? '' : result.reason).toBe(true);
  const file = join(h.paths.root, 'mergify-landed.json');
  writeFileSync(
    file,
    JSON.stringify({
      done: [DRAFT],
      announced: [DRAFT],
      watermark: time(-3).getTime(),
    }),
  );
  utimesSync(file, time(-4), time(-4));
  const run: Runner = (cmd, args) => {
    if (args[1]?.includes('pulls?state=closed'))
      return ok([
        {
          number: DRAFT,
          merged_at: time(-1).toISOString(),
          updated_at: time(-1).toISOString(),
        },
      ]);
    if (args[1] === `repos/${REPO}/pulls/${DRAFT}`)
      return ok({
        number: DRAFT,
        merged_at: time(-1).toISOString(),
        merged_by: { login: 'example-user' },
      });
    return h.run(cmd, args);
  };
  const pass = () =>
    mergifyLanded({
      paths: h.paths,
      run,
      now: NOW,
      write: true,
      releaseLog: null,
      trainLogIssue: null,
      notify: () => true,
      describe: () => null,
    });
  expect(pass().failed).toBe(false);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  expect(saved.done).toEqual([DRAFT]);
  expect(saved.announced).toEqual([]);
});
describe('requeueStackedDrafts end-to-end', () => {
  test('a receipt rewritten since the move expires only when the upgrade records it', () => {
    const previous = harness(stackedWorld());
    const h = harness(stackedWorld());
    const file = join(h.paths.root, 'queue-requeue.json');
    const write = (seat = h) =>
      requeueStackedDrafts({
        stepConfig: TEST_STEP_CONFIG,
        paths: seat.paths,
        run: seat.run,
        now: NOW,
        write: true,
        state: seat.state,
        readAreas: () => TEST_AREAS,
      });
    expect(write(previous).failed).toBe(false);
    expect(previous.posts).toHaveLength(2);
    // Only the home moves. The API for the new repository has no earlier posts.
    writeFileSync(
      file,
      readFileSync(join(previous.paths.root, 'queue-requeue.json')),
    );
    const at = (offset: number) => new Date(NOW.getTime() + offset * 60000);
    utimesSync(file, at(-4), at(-4));
    h.state.boundary = {
      slug: 'example/current',
      id: 15,
      cut: at(-10).toISOString(),
      recorded: at(-2).toISOString(),
    };
    h.posts.length = 0;
    expect(write().failed).toBe(false);
    expect(h.posts).toHaveLength(2);
    utimesSync(file, at(-1), at(-1));
    h.posts.length = 0;
    expect(write().failed).toBe(false);
    expect(h.posts).toHaveLength(0);
  });
  test('requeues every checked member once for mixed losses, excluding a moved head', () => {
    const world = stackedWorld();
    world.drafts[0]!.title = `merge queue: checking #${GUILTY} + #${INNOCENT} together on ${BASE} (0000000)`;
    for (const number of [GUILTY, INNOCENT])
      world.comments[number] = [
        mergifyComment(
          'dequeued',
          LEFT_AT,
          'BATCH_MAX_FAILURE_RESOLUTION_ATTEMPTS',
        ),
      ];
    const job = world.jobs[RUN_ID]![0]!;
    job.runner_name = 'runner-4';
    job.steps = [
      { name: 'Run tests', status: 'in_progress', conclusion: null },
    ];
    world.jobs[RUN_ID]!.push(
      {
        id: 7101,
        name: 'checks-web',
        status: 'completed',
        conclusion: 'timed_out',
        steps: [],
      },
      {
        id: 7102,
        name: 'train-watch',
        status: 'completed',
        conclusion: 'failure',
        steps: [],
      },
    );
    const beforePosting = structuredClone(world);
    const h = harness(world);
    const pass = () =>
      requeueStackedDrafts({
        ...h,
        now: NOW,
        write: true,
        allowLostJobs: true,
      });
    expect(pass().requeuedKeys.size).toBe(2);
    expect(pass().requeuedKeys.size).toBe(0);
    expect(h.posts).toHaveLength(4);
    for (const number of [GUILTY, INNOCENT]) {
      const [comment, command] = h.posts.filter((post) => post.pr === number);
      expect(comment!.body).toContain('runner-4 (runner lost)');
      expect(comment!.body).toContain('hit its time limit');
      expect(comment!.body).toContain('train-watch');
      expect(command!.body).toBe('@mergifyio requeue');
    }
    beforePosting.pulls[GUILTY]!.head.sha = sha('f');
    const moved = harness(beforePosting);
    expect([
      ...requeueStackedDrafts({
        ...moved,
        now: NOW,
        write: true,
        allowLostJobs: true,
      }).requeuedKeys,
    ]).toEqual([`${DRAFT}:${INNOCENT}`]);
  });

  test.each(['runner lost', 'hit its time limit', 'no verdict'] as const)(
    'requeues a solo draft once for %s',
    (reason) => {
      const world = stackedWorld();
      world.commits[DRAFT] = [
        {
          sha: MERGE_200,
          author: { login: BOT },
          commit: { message: `Merge of PR ${INNOCENT}` },
          parents: [{ sha: MAIN_SHA }, { sha: HEAD_200 }],
        },
      ];
      world.drafts[0]!.title = `merge queue: checking #${INNOCENT} on ${BASE} (0000000)`;
      world.jobs[RUN_ID] = [
        {
          id: 7001,
          name: reason === 'no verdict' ? 'train-watch' : 'Web',
          runner_name: '@unsafe',
          status: 'completed',
          conclusion: reason === 'hit its time limit' ? 'timed_out' : 'failure',
          steps:
            reason === 'runner lost'
              ? [{ name: 'Tests', status: 'in_progress', conclusion: null }]
              : [],
        },
      ];
      const h = harness(world);
      requeueStackedDrafts({
        ...h,
        now: NOW,
        write: true,
        allowLostJobs: true,
      });
      expect(h.posts).toHaveLength(2);
      expect(h.posts[0]!.body).toContain(reason);
      expect(h.posts[0]!.body).not.toContain('@unsafe');
    },
  );

  test.each(['timeout', 'other', 'partial'] as const)(
    'reports the second loss once per recipient (%s)',
    (mode) => {
      const world = stackedWorld();
      const job = world.jobs[RUN_ID]![0]!;
      job.conclusion = 'timed_out';
      job.steps = [];
      const h = harness(world);
      const unsafe = { ...job, id: 7888, name: '@mergifyio unsafe' };
      world.jobs[RUN_ID]!.push(unsafe);
      world.jobs[RUN_ID]!.push({ ...job, id: 7889, name: job.name });
      let delivered = mode !== 'partial';
      const notify = vi.fn<(role: string, message: string) => boolean>(
        (role) => role !== 'lead' || delivered,
      );
      const pass = (now: Date) =>
        requeueStackedDrafts({
          ...h,
          notify,
          now,
          write: true,
          allowLostJobs: true,
        });
      pass(NOW);
      expect(h.posts[0]!.body).not.toContain('@mergifyio unsafe');
      expect(
        readFileSync(join(h.paths.root, 'queue-requeue.json'), 'utf8'),
      ).not.toContain('@mergifyio unsafe');
      if (mode === 'other') world.jobs[RUN_ID] = [job];
      if (mode === 'other') {
        job.conclusion = 'failure';
        job.steps = [
          { name: 'Download', status: 'in_progress', conclusion: null },
        ];
      }
      const later = sha('c');
      const at = (min: number) => new Date(NOW.getTime() + min * 60000);
      world.drafts.push({
        ...world.drafts[0]!,
        number: 501,
        created_at: at(1).toISOString(),
        closed_at: at(4).toISOString(),
        updated_at: at(4).toISOString(),
        head: { ref: PREFIX + 'next', sha: later },
      });
      world.commits[501] = world.commits[DRAFT]!.map((commit) =>
        commit.sha === MERGE_200 ? { ...commit, sha: later } : commit,
      );
      world.runs[later] = [{ ...world.runs[MERGE_200]![0]!, id: 90002 }];
      world.jobs[90002] = world.jobs[RUN_ID]!;
      world.comments[INNOCENT]!.push(
        mergifyComment('dequeued', at(5).toISOString()),
      );
      pass(at(6));
      delivered = true;
      pass(at(7));
      pass(at(8));
      expect(h.posts).toHaveLength(2);
      expect(notify).toHaveBeenCalledTimes(mode === 'partial' ? 3 : 2);
      expect(
        notify.mock.calls.filter(([role]) => role !== 'lead'),
      ).toHaveLength(1);
      expect(JSON.stringify(notify.mock.calls)).not.toContain(
        '@mergifyio unsafe',
      );
      const firstMessage = notify.mock.calls[0]![1];
      expect(firstMessage?.split('hit its time limit twice').length).toBe(
        mode === 'other' ? 1 : 2,
      );
      for (const role of ['frontendA', 'lead'])
        expect(notify).toHaveBeenCalledWith(
          role,
          expect.stringContaining(
            `${RUN_ID} and https://github.com/${REPO}/actions/runs/90002`,
          ),
        );
      if (mode === 'other') {
        expect(JSON.stringify(notify.mock.calls)).not.toContain(
          'hit its time limit twice',
        );
        return;
      }
      expect(notify).toHaveBeenCalledWith(
        'lead',
        expect.stringContaining('hit its time limit twice'),
      );
    },
  );

  test.each([
    'hold',
    'queued',
    'closed',
    'unapproved',
    'decision',
    'splitting',
    'splitting with decision',
    'unreadable',
    'check failure',
    'mixed test failure',
    'off',
    'reserved',
  ] as const)('leaves the lost draft alone for %s', (block) => {
    const world = stackedWorld();
    const job = world.jobs[RUN_ID]![0]!;
    job.steps = [{ name: 'Tests', status: 'in_progress', conclusion: null }];
    const pull = world.pulls[INNOCENT]!;
    const h = harness(world);
    switch (block) {
      case 'queued':
      case 'hold':
        pull.labels.push({ name: block });
        break;
      case 'closed':
        pull.state = 'closed';
        break;
      case 'unapproved':
        world.gateGreen[HEAD_200] = false;
        break;
      case 'decision':
        h.state.subjects['ask:hold'] = {
          ...h.state.subjects[`pr:${INNOCENT}`]!,
          kind: 'ask',
          id: 'hold',
          state: 'open',
          links: [`pr:${INNOCENT}`],
        };
        break;
      case 'splitting with decision':
        h.state.subjects['ask:split'] = {
          ...h.state.subjects[`pr:${GUILTY}`]!,
          kind: 'ask',
          id: 'split',
          state: 'open',
          links: [`pr:${GUILTY}`],
        };
        // The held member is also still queued.
        world.pulls[GUILTY]!.labels.push({ name: 'queued' });
        world.drafts[0]!.title = `merge queue: checking #${GUILTY} + #${INNOCENT} together on ${BASE} (0000000)`;
        break;
      case 'splitting':
        world.drafts[0]!.title = `merge queue: checking #${GUILTY} + #${INNOCENT} together on ${BASE} (0000000)`;
        world.pulls[GUILTY]!.labels.push({ name: 'queued' });
        break;
      case 'unreadable':
        delete world.jobs[RUN_ID];
        break;
      case 'check failure':
        world.jobs[RUN_ID]!.push({
          id: 7299,
          name: 'Build',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: TEST_STEP_CONFIG.checkSteps[0]!,
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        });
        break;
      case 'mixed test failure':
        world.jobs[RUN_ID]!.push({
          id: 7299,
          name: 'Test',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: 'Run Web tests',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        });
        break;
      case 'off':
        writeFileSync(join(h.paths.root, 'mergify-landed.off'), '');
        break;
      case 'reserved':
        writeFileSync(
          join(h.paths.root, 'queue-requeue.json'),
          JSON.stringify({
            requeued: {
              [`${INNOCENT}:${HEAD_200}`]: {
                draft: DRAFT,
                runId: RUN_ID,
                at: NOW.getTime(),
                posted: false,
              },
            },
          }),
        );
        break;
    }
    const pass = () =>
      requeueStackedDrafts({
        ...h,
        stepConfig: TEST_STEP_CONFIG,
        write: true,
        now: NOW,
        readAreas: () => TEST_AREAS,
      });
    expect(pass().requeuedKeys.size).toBe(0);
    expect(pass().requeuedKeys.size).toBe(0);
    expect(h.posts).toEqual([]);
  });

  test.each(['areas', 'lost'] as const)(
    'shares the head reservation between known flakes and %s in both orders',
    (kind) => {
      const world = stackedWorld();
      if (kind === 'lost')
        world.jobs[RUN_ID]![0]!.steps = [
          { name: 'Download', status: 'in_progress', conclusion: null },
        ];
      const deps = {
        ...harness(world),
        now: NOW,
        write: true,
        readAreas: () => TEST_AREAS,
        stepConfig: TEST_STEP_CONFIG,
      };
      const beforePosting = structuredClone(world);
      const first = planStackedRequeues(deps);
      expect(first.actions).toHaveLength(1);
      expect(queueKnownFlake(deps, INNOCENT, HEAD_200)).toBe(true);
      // Simulate acknowledgement clearing the command row before the stale plan is applied.
      writeFileSync(join(deps.paths.root, 'queue-commands.json'), '[]');
      expect(applyStackedRequeues(deps, first).requeuedKeys.size).toBe(0);
      expect(deps.posts).toHaveLength(1);
      const other = { ...deps, ...harness(beforePosting) };
      expect(requeueStackedDrafts(other).requeuedKeys.size).toBe(1);
      writeFileSync(join(other.paths.root, 'queue-commands.json'), '[]');
      expect(queueKnownFlake(other, INNOCENT, HEAD_200)).toBe(false);
      expect(other.posts).toHaveLength(2);
    },
  );

  test.each(['areas', 'lost'])(
    'a %s retry consumes the same reservation as the other cause',
    (kind) => {
      const world = stackedWorld();
      const deps = {
        ...harness(world),
        now: NOW,
        write: true,
        readAreas: () => TEST_AREAS,
        stepConfig: TEST_STEP_CONFIG,
      };
      const area = planStackedRequeues(deps);
      world.jobs[RUN_ID]![0]!.steps = [
        { name: 'Download', status: 'in_progress', conclusion: null },
      ];
      const lost = planStackedRequeues(deps);
      const [first, second] = kind === 'areas' ? [area, lost] : [lost, area];
      expect(applyStackedRequeues(deps, first!).requeuedKeys.size).toBe(1);
      expect(applyStackedRequeues(deps, second!).requeuedKeys.size).toBe(0);
      expect(deps.posts).toHaveLength(2);
    },
  );

  test.each(['decision', 'hold'])(
    'rechecks %s between lost-job planning and reservation',
    (block) => {
      const world = stackedWorld();
      world.jobs[RUN_ID]![0]!.steps = [
        { name: 'Download', status: 'in_progress', conclusion: null },
      ];
      const deps = {
        ...harness(world),
        now: NOW,
        write: true,
        allowLostJobs: true,
      };
      const plan = planStackedRequeues(deps);
      expect(plan.actions).toHaveLength(1);
      if (block === 'decision')
        deps.state.subjects['ask:stop'] = {
          ...deps.state.subjects[`pr:${INNOCENT}`]!,
          kind: 'ask',
          id: 'stop',
          state: 'open',
          links: [`pr:${INNOCENT}`],
        };
      else world.pulls[INNOCENT]!.labels.push({ name: PRODUCT.labels.blocked });
      expect(applyStackedRequeues(deps, plan).requeuedKeys.size).toBe(0);
      expect(deps.posts).toEqual([]);
    },
  );

  test.each([
    {
      command: 'queue',
      automatic: { owner: '11111111-2222-3333-4444-555555555555' },
    },
    { command: 'requeue' },
    { command: 'queue' },
  ] as const)(
    'the red hook preserves a pending receipt for the same head (%j)',
    (request) => {
      const h = harness(stackedWorld());
      const file = join(h.paths.root, 'queue-commands.json');
      const receipt = JSON.stringify([
        {
          ...request,
          number: INNOCENT,
          head: HEAD_200,
          id: 777,
          at: Date.parse(LEFT_AT) + 1000,
        },
      ]);
      writeFileSync(file, receipt);
      expect(queueKnownFlake({ ...h, now: NOW }, INNOCENT, HEAD_200)).toBe(
        false,
      );
      expect(h.calls).toEqual([]);
      expect(readFileSync(file, 'utf8')).toBe(receipt);
      expect(existsSync(join(h.paths.root, 'queue-requeue.json'))).toBe(false);
    },
  );

  test('the red hook observes an open decision on a linked issue without spending the retry', () => {
    const h = harness(stackedWorld());
    const subject = h.state.subjects[`pr:${INNOCENT}`]!;
    subject.fields.closes = [42];
    h.state.subjects['ask:hold'] = {
      ...subject,
      kind: 'ask',
      id: 'hold',
      state: 'open',
      links: ['issue:42'],
    };
    expect(queueKnownFlake({ ...h, now: NOW }, INNOCENT, HEAD_200)).toBe(false);
    expect(h.calls).toEqual([]);
    expect(existsSync(join(h.paths.root, 'queue-requeue.json'))).toBe(false);
    delete h.state.subjects['ask:hold'];
    expect(queueKnownFlake({ ...h, now: NOW }, INNOCENT, HEAD_200)).toBe(true);
    expect(h.posts).toHaveLength(1);
  });

  test('the red hook keeps its exact acknowledgement receipt with only a comment post', () => {
    const h = harness(stackedWorld());
    const run: Runner = (cmd, args) => {
      if (!args.includes('POST'))
        throw new Error('only the verified hook command is expected');
      return h.run(cmd, args);
    };
    expect(queueKnownFlake({ ...h, now: NOW, run }, INNOCENT, HEAD_200)).toBe(
      true,
    );
    expect(h.posts).toEqual([{ pr: INNOCENT, body: '@mergifyio queue' }]);
    expect(
      JSON.parse(
        readFileSync(join(h.paths.root, 'queue-commands.json'), 'utf8'),
      ),
    ).toEqual([
      {
        number: INNOCENT,
        head: HEAD_200,
        command: 'queue',
        id: 8000,
        at: NOW.getTime(),
      },
    ]);
    expect(queueKnownFlake({ ...h, now: NOW, run }, INNOCENT, HEAD_200)).toBe(
      false,
    );
    expect(h.posts).toHaveLength(1);
  });

  test('a durable flake reservation blocks a later lost draft even after acknowledgement and restart', () => {
    const world = stackedWorld();
    const h = harness(world);
    const cold = structuredClone(world);
    expect(
      queueKnownFlake({ ...h, now: new Date(CREATED_AT) }, INNOCENT, HEAD_200),
    ).toBe(true);
    writeFileSync(join(h.paths.root, 'queue-commands.json'), '[]');
    cold.jobs[RUN_ID]![0]!.steps = [
      { name: 'Fetch', status: 'in_progress', conclusion: null },
    ];
    const clean = harness(cold);
    writeFileSync(
      join(clean.paths.root, 'queue-requeue.json'),
      readFileSync(join(h.paths.root, 'queue-requeue.json')),
    );
    const pass = requeueStackedDrafts({
      ...clean,
      now: NOW,
      write: true,
      allowLostJobs: true,
    });
    expect(pass.requeuedKeys.size).toBe(0);
    expect(clean.posts).toEqual([]);
  });

  test('bounds the explanation of a large outage and retains both markers', () => {
    const world = stackedWorld();
    world.jobs[RUN_ID] = Array.from({ length: 80 }, (_, i) => ({
      id: 7500 + i,
      name: 'Matrix ' + i,
      runner_name: 'r'.repeat(140),
      status: 'completed',
      conclusion: 'timed_out',
      steps: [],
    }));
    const h = harness(world);
    requeueStackedDrafts({ ...h, now: NOW, write: true, allowLostJobs: true });
    expect(h.posts).toHaveLength(2);
    expect(h.posts[0]!.body).toContain('(+60 more)');
    expect(h.posts[0]!.body).toContain(areaRequeueHeadMarker(HEAD_200));
    expect(h.posts[0]!.body.length).toBeLessThan(65536);
  });

  test('requeues the innocent member once with one explanatory comment and bare requeue command', () => {
    const world = stackedWorld();
    const h = harness(world);
    const result = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(result.failed).toBe(false);
    expect(h.posts).toHaveLength(2);
    expect(h.posts[0]!.pr).toBe(INNOCENT);
    expect(h.posts[0]!.body).toContain(`#${DRAFT}`);
    expect(h.posts[0]!.body).toContain(`#${GUILTY}`);
    expect(h.posts[0]!.body).toContain('`sharing`');
    expect(h.posts[0]!.body).toContain(
      'apps/web/e2e/local/share.spec.ts > invite link opens',
    );
    expect(h.posts[0]!.body).toContain(
      `https://github.com/${REPO}/actions/runs/${RUN_ID}`,
    );
    expect(h.posts[0]!.body).toContain(areaRequeueMarker(DRAFT));
    expect(h.posts[0]!.body).toContain(areaRequeueHeadMarker(HEAD_200));
    expect(h.posts[1]).toEqual({ pr: INNOCENT, body: '@mergifyio requeue' });

    const saved = JSON.parse(
      readFileSync(join(h.paths.root, 'queue-requeue.json'), 'utf8'),
    );
    expect(saved.requeued[`${INNOCENT}:${HEAD_200}`]).toMatchObject({
      draft: DRAFT,
      runId: RUN_ID,
      posted: true,
    });
  });

  test('batch draft requeues the innocent member and leaves the guilty member on today’s dequeue path', () => {
    const world = stackedWorld();
    world.drafts[0]!.title = `merge queue: checking #${GUILTY} + #${INNOCENT} together on ${BASE} (0000000)`;
    world.comments[GUILTY] = [
      mergifyComment(
        'dequeued',
        LEFT_AT,
        'BATCH_MAX_FAILURE_RESOLUTION_ATTEMPTS',
      ),
    ];
    world.comments[INNOCENT] = [
      mergifyComment(
        'dequeued',
        LEFT_AT,
        'BATCH_MAX_FAILURE_RESOLUTION_ATTEMPTS',
      ),
    ];
    const h = harness(world);
    const applied = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(applied.failed).toBe(false);
    expect([...applied.requeuedKeys]).toEqual([`${DRAFT}:${INNOCENT}`]);
    expect(applied.requeuedKeys.has(`${DRAFT}:${GUILTY}`)).toBe(false);
    expect(h.posts.every((post) => post.pr === INNOCENT)).toBe(true);
    expect(h.posts.some((post) => post.pr === GUILTY)).toBe(false);
  });

  test('never requeues a second time at the same head', () => {
    const world = stackedWorld();
    const h = harness(world);
    requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(h.posts).toHaveLength(2);

    // A second stacked draft fails at the same head and dequeues #200 again.
    const DRAFT_2 = 501;
    const MERGE_200_2 = sha('c');
    const RUN_2 = 90002;
    const SECOND_LEFT = '2026-12-20T05:30:00Z';
    world.drafts.push({
      number: DRAFT_2,
      title: `merge queue: checking #${INNOCENT} on ${BASE} (0000000), stacked on #${GUILTY}`,
      state: 'closed',
      created_at: '2026-12-20T05:20:00Z',
      updated_at: '2026-12-20T05:29:00Z',
      closed_at: '2026-12-20T05:29:00Z',
      merged_at: null,
      user: { login: BOT },
      head: { ref: `${PREFIX}def456`, sha: MERGE_200_2 },
      base: { ref: BASE, sha: MAIN_SHA },
    });
    world.commits[DRAFT_2] = [
      {
        sha: MERGE_100,
        author: { login: BOT },
        commit: { message: `Merge of PR ${GUILTY}` },
        parents: [{ sha: MAIN_SHA }, { sha: HEAD_100 }],
      },
      {
        sha: MERGE_200_2,
        author: { login: BOT },
        commit: { message: `Merge of PR ${INNOCENT}` },
        parents: [{ sha: MERGE_100 }, { sha: HEAD_200 }],
      },
    ];
    world.runs[MERGE_200_2] = [
      {
        id: RUN_2,
        path: `.github/workflows/${PRODUCT.workflows.ci}`,
        status: 'completed',
        conclusion: 'failure',
        created_at: '2026-12-20T05:20:00Z',
        run_attempt: 1,
      },
    ];
    world.jobs[RUN_2] = world.jobs[RUN_ID]!;
    world.comments[INNOCENT]!.push(mergifyComment('dequeued', SECOND_LEFT));

    const second = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: new Date('2026-12-20T05:35:00Z'),
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(second.failed).toBe(false);
    expect(h.posts).toHaveLength(2);
    expect(second.lines.some((line) => line.includes('already used'))).toBe(
      true,
    );
  });

  test('does not requeue when test-areas hook is absent, returns null, or throws', () => {
    const world = stackedWorld();
    const h1 = harness(world);
    const absent = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h1.paths,
      run: h1.run,
      now: NOW,
      write: true,
      state: h1.state,
      readAreas: undefined,
    });
    expect(absent).toEqual({
      lines: [],
      failed: false,
      requeuedKeys: new Set(),
    });
    expect(h1.calls).toEqual([]);
    expect(h1.posts).toEqual([]);

    const h2 = harness(world);
    requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h2.paths,
      run: h2.run,
      now: NOW,
      write: true,
      state: h2.state,
      readAreas: () => null,
    });
    expect(h2.posts).toEqual([]);

    const h3 = harness(world);
    requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h3.paths,
      run: h3.run,
      now: NOW,
      write: true,
      state: h3.state,
      readAreas: () => {
        throw new Error('hook crashed');
      },
    });
    expect(h3.posts).toEqual([]);
  });

  test('does not requeue on an unmapped failing test', () => {
    const world = stackedWorld();
    world.logs[7001] = {
      code: 0,
      stdout:
        'FAIL  scripts/unmapped.test.ts > something broke\n' +
        '  1) [local-chromium] › apps/web/e2e/local/share.spec.ts:24:5 › invite link opens\n',
    };
    const h = harness(world);
    const result = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(result.failed).toBe(false);
    expect(h.posts).toEqual([]);
    expect(result.lines.some((line) => line.includes('unmapped-test'))).toBe(
      true,
    );
  });

  test.each([
    [
      'explicit check-level step failure',
      (world: World) => {
        world.jobs[RUN_ID]![0]!.steps = [
          {
            name: 'Check production bundle budgets',
            status: 'completed',
            conclusion: 'failure',
          },
        ];
      },
    ],
    [
      'unread job log',
      (world: World) => {
        world.logs[7001] = { code: 1, stdout: '' };
      },
    ],
    [
      'no failing tests parsed from job log (e.g. typecheck or lint failure)',
      (world: World) => {
        world.logs[7001] = { code: 0, stdout: 'error TS2322: bad type\n' };
      },
    ],
    [
      'only a roll-up check job failed',
      (world: World) => {
        world.runs[MERGE_200]![0]!.conclusion = 'failure';
        world.jobs[RUN_ID] = [
          {
            id: 7003,
            name: 'CI result',
            status: 'completed',
            conclusion: 'failure',
            steps: [
              {
                name: "Report the run's result",
                status: 'completed',
                conclusion: 'failure',
              },
            ],
          },
        ];
      },
    ],
    [
      'timed-out job',
      (world: World) => {
        world.jobs[RUN_ID]!.push({
          id: 7099,
          name: 'checks-worker (1)',
          status: 'completed',
          conclusion: 'timed_out',
        });
      },
    ],
  ])('does not requeue on %s', (_, mutate) => {
    const world = stackedWorld();
    mutate(world);
    const h = harness(world);
    const result = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(result.failed).toBe(false);
    expect(h.posts).toEqual([]);
  });

  test.each(['Typecheck', 'Lint', 'Build'])(
    'does not requeue when only %s failed after a successful test step with failure output',
    (stepName) => {
      const world = stackedWorld();
      world.jobs[RUN_ID]![0]!.steps = [
        {
          name: 'Run local stack browser tests',
          status: 'completed',
          conclusion: 'success',
        },
        { name: stepName, status: 'completed', conclusion: 'failure' },
      ];
      // A retried test can leave a mapped failure in the whole-job log even
      // though the only failed step is a later check.
      const h = harness(world);
      const result = requeueStackedDrafts({
        paths: h.paths,
        run: h.run,
        now: NOW,
        write: true,
        state: h.state,
        readAreas: () => TEST_AREAS,
        stepConfig: TEST_STEP_CONFIG,
      });
      expect(result.failed).toBe(false);
      expect(result.requeuedKeys.size).toBe(0);
      expect(h.posts).toEqual([]);
      expect(h.calls).not.toContain(`repos/${REPO}/actions/jobs/7001/logs`);
    },
  );

  test.each([undefined, {}, { testSteps: [] }])(
    'does not requeue with test step declarations %j',
    (stepConfig) => {
      const h = harness(stackedWorld());
      const result = requeueStackedDrafts({
        paths: h.paths,
        run: h.run,
        now: NOW,
        write: true,
        state: h.state,
        readAreas: () => TEST_AREAS,
        stepConfig,
      });
      expect(result.failed).toBe(false);
      expect(result.requeuedKeys.size).toBe(0);
      expect(h.posts).toEqual([]);
      expect(h.calls).not.toContain(`repos/${REPO}/actions/jobs/7001/logs`);
    },
  );

  test.each([1, 2])(
    'requeues with %i failed steps matching declared test prefixes',
    (count) => {
      const world = stackedWorld();
      world.jobs[RUN_ID]![0]!.steps = [
        {
          name: 'Run local stack browser tests (shard 1)',
          status: 'completed',
          conclusion: 'failure',
        },
        {
          name: 'Run local stack browser tests (retry)',
          status: 'completed',
          conclusion: 'failure',
        },
      ].slice(0, count);
      const h = harness(world);
      const result = requeueStackedDrafts({
        paths: h.paths,
        run: h.run,
        now: NOW,
        write: true,
        state: h.state,
        readAreas: () => TEST_AREAS,
        stepConfig: TEST_STEP_CONFIG,
      });
      expect(result.failed).toBe(false);
      expect([...result.requeuedKeys]).toEqual([`${DRAFT}:${INNOCENT}`]);
      expect(h.posts[1]).toEqual({ pr: INNOCENT, body: '@mergifyio requeue' });
    },
  );

  test('an explicit check step failure prevents requeue even when its name matches a test prefix', () => {
    const world = stackedWorld();
    world.jobs[RUN_ID]![0]!.steps![0]!.name =
      'Run local stack browser tests coverage check';
    const h = harness(world);
    const result = requeueStackedDrafts({
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
      stepConfig: {
        testSteps: TEST_STEP_CONFIG.testSteps,
        checkSteps: ['Run local stack browser tests coverage check'],
      },
    });
    expect(result.failed).toBe(false);
    expect(result.requeuedKeys.size).toBe(0);
    expect(result.lines).toContainEqual(
      expect.stringContaining('check step failed in Local stack browser tests'),
    );
    expect(h.posts).toEqual([]);
    expect(h.calls).not.toContain(`repos/${REPO}/actions/jobs/7001/logs`);
  });

  test('does not requeue when a later draft already tested the member before dequeue', () => {
    const world = stackedWorld();
    world.drafts.push({
      number: 505,
      title: `merge queue: checking #${INNOCENT} on ${BASE} (0000000)`,
      state: 'closed',
      created_at: '2026-12-20T05:10:30Z',
      updated_at: '2026-12-20T05:10:55Z',
      closed_at: '2026-12-20T05:10:55Z',
      merged_at: null,
      user: { login: BOT },
      head: { ref: `${PREFIX}solo505`, sha: sha('e') },
      base: { ref: BASE, sha: MAIN_SHA },
    });
    world.commits[505] = [
      {
        sha: sha('e'),
        author: { login: BOT },
        commit: { message: `Merge of PR ${INNOCENT}` },
        parents: [{ sha: MAIN_SHA }, { sha: HEAD_200 }],
      },
    ];
    const h = harness(world);
    requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(h.posts).toEqual([]);
  });

  test('leaves an earlier lost draft alone when a later draft started after dequeue', () => {
    const world = stackedWorld();
    world.jobs[RUN_ID]![0]!.steps = [
      { name: 'Download', status: 'in_progress', conclusion: null },
    ];
    world.drafts.push({
      number: 505,
      title: `merge queue: checking #${INNOCENT} on ${BASE} (0000000)`,
      state: 'closed',
      created_at: '2026-12-20T05:12:30Z',
      updated_at: '2026-12-20T05:12:55Z',
      closed_at: '2026-12-20T05:12:55Z',
      merged_at: null,
      user: { login: BOT },
      head: { ref: `${PREFIX}solo505`, sha: sha('e') },
      base: { ref: BASE, sha: MAIN_SHA },
    });
    world.commits[505] = [
      {
        sha: sha('e'),
        author: { login: BOT },
        commit: { message: `Merge of PR ${INNOCENT}` },
        parents: [{ sha: MAIN_SHA }, { sha: HEAD_200 }],
      },
    ];
    const h = harness(world);
    requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(h.posts).toEqual([]);
  });

  test('uses merge-commit compare when the other member was pushed after the draft closed', () => {
    const world = stackedWorld();
    world.pulls[GUILTY]!.head.sha = sha('7'); // pushed after draft
    world.compares[`${MAIN_SHA}...${MERGE_100}`] = [
      { filename: 'src/sharing/invite.ts' },
    ];
    const h = harness(world);
    const result = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(result.failed).toBe(false);
    expect(h.posts).toHaveLength(2);
    expect(h.posts[1]).toEqual({ pr: INNOCENT, body: '@mergifyio requeue' });
  });

  test('does not requeue when candidate touches a failing area via rename or misses green Review gates', () => {
    const renamed = stackedWorld();
    renamed.files[INNOCENT] = [
      {
        filename: 'apps/web/src/button.tsx',
        previous_filename: 'src/sharing/old.ts',
      },
    ];
    const h1 = harness(renamed);
    requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h1.paths,
      run: h1.run,
      now: NOW,
      write: true,
      state: h1.state,
      readAreas: () => TEST_AREAS,
    });
    expect(h1.posts).toEqual([]);

    const unapproved = stackedWorld();
    unapproved.gateGreen[HEAD_200] = false;
    const h2 = harness(unapproved);
    requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h2.paths,
      run: h2.run,
      now: NOW,
      write: true,
      state: h2.state,
      readAreas: () => TEST_AREAS,
    });
    expect(h2.posts).toEqual([]);
  });

  test('dry run and mergify-landed.off write nothing and suppress nothing', () => {
    const world = stackedWorld();
    const h1 = harness(world);
    const dry = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h1.paths,
      run: h1.run,
      now: NOW,
      write: false,
      state: h1.state,
      readAreas: () => TEST_AREAS,
    });
    expect(dry.requeuedKeys.size).toBe(0);
    expect(dry.lines.some((line) => line.includes('would requeue #200'))).toBe(
      true,
    );
    expect(h1.posts).toEqual([]);
    expect(existsSync(join(h1.paths.root, 'queue-requeue.json'))).toBe(false);

    const h2 = harness(world);
    writeFileSync(join(h2.paths.root, 'mergify-landed.off'), '');
    const off = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h2.paths,
      run: h2.run,
      now: NOW,
      write: true,
      state: h2.state,
      readAreas: () => TEST_AREAS,
    });
    expect(off.requeuedKeys.size).toBe(0);
    expect(off.lines.some((line) => line.includes('mergify-landed.off'))).toBe(
      true,
    );
    expect(h2.posts).toEqual([]);
  });

  test('runs the example project’s real test-areas hook to requeue the innocent member', () => {
    expect(OPS_HOOKS.testAreas).toBeDefined();
    const world = stackedWorld();
    const h = harness(world);
    const result = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () =>
        readTestAreas(OPS_HOOKS.testAreas!, {
          product: PRODUCT_DIR,
          productCommit: PRODUCT_CONFIG_COMMIT,
        }),
    });
    expect(result.failed).toBe(false);
    expect(h.posts).toHaveLength(2);
    expect(h.posts[0]!.body).toContain('`sharing`');
    expect(h.posts[1]).toEqual({ pr: INNOCENT, body: '@mergifyio requeue' });
  });

  test('falls back to notifying owner when posting requeue fails after reservation and retries failed fallback delivery', () => {
    const world = stackedWorld({ failPostOn: INNOCENT });
    const h = harness(world);
    let deliver = false;
    const notify = vi.fn<(role: string, message: string) => boolean | 'absent'>(
      () => deliver,
    );
    const first = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
      notify,
    });
    expect(first.failed).toBe(true);
    expect(first.requeuedKeys.size).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![1]).toContain(
      `could not confirm an automatic requeue for #${INNOCENT}`,
    );
    // Reservation and pendingNotice stay persisted so the next pass retries delivery without double-posting.
    const saved1 = JSON.parse(
      readFileSync(join(h.paths.root, 'queue-requeue.json'), 'utf8'),
    );
    expect(saved1.requeued[`${INNOCENT}:${HEAD_200}`]).toMatchObject({
      posted: false,
      pendingNotice: { receipts: [], repeated: false },
    });

    deliver = true;
    const second = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: new Date(NOW.getTime() + 120_000),
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
      notify,
    });
    expect(second.failed).toBe(false);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(h.posts).toEqual([]);
    const saved2 = JSON.parse(
      readFileSync(join(h.paths.root, 'queue-requeue.json'), 'utf8'),
    );
    expect(
      saved2.requeued[`${INNOCENT}:${HEAD_200}`].pendingNotice,
    ).toBeUndefined();
  });

  test('bounds cold-start closedSince scan to the inspectable window rather than historical cutover', () => {
    const world = stackedWorld();
    const h = harness(world);
    const oldCutover = '2026-11-01T00:00:00Z';
    let pagesRead = 0;
    const run: Runner = (command, args) => {
      const path =
        args.find((arg) => arg.startsWith('repos/')) ?? args[1] ?? '';
      if (path === `repos/${REPO}/actions/variables?per_page=100`)
        return ok({
          variables: [
            {
              name: PRODUCT.mergeQueue.variable,
              value: PRODUCT.mergeQueue.value,
              updated_at: oldCutover,
            },
          ],
        });
      if (path.startsWith(`repos/${REPO}/pulls?state=closed`)) {
        pagesRead++;
        // Full 100-item page ending 7 hours before NOW (older than 6 h window, newer than oldCutover).
        const olderThanWindow = new Date(
          NOW.getTime() - 7 * 60 * 60_000,
        ).toISOString();
        return ok([
          ...world.drafts,
          ...Array.from({ length: 99 }, (_, index) => ({
            ...world.drafts[0]!,
            number: 400 - index,
            updated_at: olderThanWindow,
            closed_at: olderThanWindow,
          })),
        ]);
      }
      return h.run(command, args);
    };
    const result = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(result.failed).toBe(false);
    expect(pagesRead).toBe(1);
    expect(h.posts).toHaveLength(2);
  });

  test('keeps draft undone and holds watermark when pre-reserve read fails or refreshCloseInProgress defers', () => {
    const world = stackedWorld();
    const h = harness(world);
    // Simulate a draft closed 25 minutes ago so advancing watermark to now - 10m would drop it.
    const oldClosed = new Date(NOW.getTime() - 25 * 60_000).toISOString();
    world.drafts[0]!.closed_at = oldClosed;
    world.drafts[0]!.updated_at = oldClosed;
    writeFileSync(
      join(h.paths.root, 'workflow-refresh.json'),
      JSON.stringify({
        work: [
          {
            number: INNOCENT,
            workflows: ['.github/workflows/ci.yml'],
            close: {
              head: HEAD_200,
              requestedAt: NOW.getTime(),
              actor: 1,
            },
          },
        ],
        closed: {},
      }),
    );

    const deferred = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: NOW,
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(deferred.requeuedKeys.size).toBe(0);
    expect(h.posts).toEqual([]);
    const saved = JSON.parse(
      readFileSync(join(h.paths.root, 'queue-requeue.json'), 'utf8'),
    );
    expect(saved.done).not.toContain(DRAFT);
    expect(saved.watermark).toBeLessThanOrEqual(Date.parse(oldClosed));

    // Once workflow-refresh clears, the next pass requeues the draft.
    writeFileSync(
      join(h.paths.root, 'workflow-refresh.json'),
      JSON.stringify({ work: [], closed: {} }),
    );
    const retried = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h.paths,
      run: h.run,
      now: new Date(NOW.getTime() + 60_000),
      write: true,
      state: h.state,
      readAreas: () => TEST_AREAS,
    });
    expect(retried.failed).toBe(false);
    expect([...retried.requeuedKeys]).toEqual([`${DRAFT}:${INNOCENT}`]);
    expect(h.posts).toHaveLength(2);

    // Pre-reserve throw during apply (e.g., transient GitHub 502 on readQueuePull)
    // keeps the draft undone, preserves its closedAt in the watermark, and suppresses nothing.
    const world2 = stackedWorld();
    world2.drafts[0]!.closed_at = oldClosed;
    world2.drafts[0]!.updated_at = oldClosed;
    const h2 = harness(world2);
    const plan = planStackedRequeues({
      stepConfig: TEST_STEP_CONFIG,
      paths: h2.paths,
      run: h2.run,
      now: NOW,
      write: true,
      state: h2.state,
      readAreas: () => TEST_AREAS,
    });
    expect(plan.actions).toHaveLength(1);
    const failedApply = applyStackedRequeues(
      {
        paths: h2.paths,
        run: () => fail('gh: Server Error (HTTP 502)'),
        now: NOW,
        write: true,
        state: h2.state,
        readAreas: () => TEST_AREAS,
      },
      plan,
    );
    expect(failedApply.failed).toBe(true);
    expect(failedApply.requeuedKeys.size).toBe(0);
    const saved2 = JSON.parse(
      readFileSync(join(h2.paths.root, 'queue-requeue.json'), 'utf8'),
    );
    expect(saved2.done).not.toContain(DRAFT);
    expect(saved2.requeued).toEqual({});
    expect(saved2.watermark).toBeLessThanOrEqual(Date.parse(oldClosed));
  });

  test('allows requeue when an older pre-dequeue queue row is still in queue-commands.json and fails closed on corrupt state', () => {
    const world = stackedWorld();
    const h1 = harness(world);
    writeFileSync(
      join(h1.paths.root, 'queue-commands.json'),
      JSON.stringify([
        {
          number: INNOCENT,
          head: HEAD_200,
          command: 'queue',
          id: 777,
          at: Date.parse(CREATED_AT) - 30_000,
        },
      ]),
    );
    const okResult = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h1.paths,
      run: h1.run,
      now: NOW,
      write: true,
      state: h1.state,
      readAreas: () => TEST_AREAS,
    });
    expect(okResult.failed).toBe(false);
    expect(h1.posts).toHaveLength(2);

    // Corrupt queue-commands.json fails closed without throwing uncaught.
    const h2 = harness(stackedWorld());
    writeFileSync(join(h2.paths.root, 'queue-commands.json'), '{not-json');
    const corrupt = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h2.paths,
      run: h2.run,
      now: NOW,
      write: true,
      state: h2.state,
      readAreas: () => TEST_AREAS,
    });
    expect(corrupt.failed).toBe(true);
    expect(h2.posts).toEqual([]);
  });

  test('owner head marker alone blocks a second requeue without state file, while non-owner marker does not', () => {
    const ownerMarked = stackedWorld();
    ownerMarked.comments[INNOCENT]!.push({
      author: OWNER,
      at: CREATED_AT,
      body: `Earlier requeue.\n${areaRequeueHeadMarker(HEAD_200)}`,
    });
    const h1 = harness(ownerMarked);
    requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h1.paths,
      run: h1.run,
      now: NOW,
      write: true,
      state: h1.state,
      readAreas: () => TEST_AREAS,
    });
    expect(h1.posts).toEqual([]);

    const spoofed = stackedWorld();
    spoofed.comments[INNOCENT]!.push({
      author: 'untrusted-user',
      at: CREATED_AT,
      body: `Spoofed.\n${areaRequeueHeadMarker(HEAD_200)}`,
    });
    const h2 = harness(spoofed);
    requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: h2.paths,
      run: h2.run,
      now: NOW,
      write: true,
      state: h2.state,
      readAreas: () => TEST_AREAS,
    });
    expect(h2.posts).toHaveLength(2);
  });

  test.each(['hold', 'do-not-queue', PRODUCT.labels.blocked])(
    'does not requeue when candidate carries %s label',
    (label) => {
      const world = stackedWorld();
      world.pulls[INNOCENT]!.labels.push({ name: label });
      const h = harness(world);
      requeueStackedDrafts({
        stepConfig: TEST_STEP_CONFIG,
        paths: h.paths,
        run: h.run,
        now: NOW,
        write: true,
        state: h.state,
        readAreas: () => TEST_AREAS,
      });
      expect(h.posts).toEqual([]);
    },
  );
});

describe('formatRequeueComment and pure decision helpers', () => {
  test('sanitizes untrusted test names in the posted comment', () => {
    const body = formatRequeueComment({
      draft: DRAFT,
      runId: RUN_ID,
      tests: [
        {
          raw: 'apps/web/e2e/local/share.spec.ts > @mergifyio queue `rm -rf`',
          file: 'apps/web/e2e/local/share.spec.ts',
        },
      ],
      areas: ['sharing'],
      mappedMembers: [GUILTY],
      head: HEAD_200,
    });
    expect(body).not.toContain('@mergifyio');
    expect(body).not.toContain('rm -rf');
    expect(body).toContain(
      'apps/web/e2e/local/share.spec.ts (test title withheld: see the run)',
    );
  });

  test('rejects when no other member touches the failing test area', () => {
    const decisions = decideStackedDraftMembers({
      map: TEST_AREAS,
      members: [
        { number: 100, head: HEAD_100, files: ['services/api.ts'] },
        { number: 200, head: HEAD_200, files: ['apps/web/src/a.tsx'] },
      ],
      checked: new Set([200]),
      failure: {
        kind: 'tests',
        runId: RUN_ID,
        jobs: ['Web shard'],
        tests: [
          {
            raw: 'apps/web/e2e/local/share.spec.ts > share works',
            file: 'apps/web/e2e/local/share.spec.ts',
          },
        ],
      },
    });
    expect(decisions.map((d) => [d.member, d.action, d.reason])).toEqual([
      [100, 'skip', 'no-other-member-touches-area: sharing'],
      [200, 'skip', 'no-other-member-touches-area: sharing'],
    ]);
  });

  test('rejects multi-step failures containing a non-test step', () => {
    const result = classifyDraftRunFailures(
      { id: RUN_ID, status: 'completed', conclusion: 'failure' },
      [
        {
          id: 1,
          name: 'checks-web',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: 'Run Web tests',
              status: 'completed',
              conclusion: 'failure',
            },
            { name: 'Lint', status: 'completed', conclusion: 'failure' },
          ],
        },
      ],
      () => ({
        code: 0,
        stdout: 'FAIL apps/web/src/a.test.ts > fails\n',
      }),
      () => false,
      { testSteps: ['Run Web tests'] },
    );
    expect(result).toEqual({
      kind: 'not-test-only',
      reason: 'failed step outside configured test steps in checks-web',
      jobs: ['checks-web'],
    });
  });

  test.each([
    [
      'own job missing steps',
      [
        {
          id: 1,
          name: 'checks-web',
          status: 'completed',
          conclusion: 'failure',
        },
      ],
    ],
    [
      'roll-up job missing steps',
      [
        {
          id: 1,
          name: 'checks-web',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: 'Run Web tests',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        },
        { id: 2, name: 'checks', status: 'completed', conclusion: 'failure' },
      ],
    ],
  ])('fails closed when %s', (_, jobs) => {
    const result = classifyDraftRunFailures(
      { id: RUN_ID, status: 'completed', conclusion: 'failure' },
      jobs,
      () => ({ code: 0, stdout: 'FAIL apps/web/src/a.test.ts > fails\n' }),
      () => false,
    );
    expect(result.kind).toBe('not-test-only');
  });

  test.each([
    ['cancelled job hit time limit', true, 'hit its time limit'],
    ['cancelled job timeout status unread', null, 'timeout status unread'],
  ] as const)('rejects when %s', (_, hitResult, expectedReason) => {
    const result = classifyDraftRunFailures(
      { id: RUN_ID, status: 'completed', conclusion: 'cancelled' },
      [
        {
          id: 1,
          name: 'checks-web',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: 'Run Web tests',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        },
        {
          id: 2,
          name: 'checks-worker (1)',
          status: 'completed',
          conclusion: 'cancelled',
          started_at: '2026-12-20T05:00:00Z',
          completed_at: '2026-12-20T05:05:00Z',
          steps: [],
        },
      ],
      () => ({ code: 0, stdout: 'FAIL apps/web/src/a.test.ts > fails\n' }),
      () => hitResult,
      { testSteps: ['Run Web tests'] },
    );
    expect(result).toMatchObject({
      kind: 'not-test-only',
      reason: expect.stringContaining(expectedReason),
    });
  });

  test.each([
    [true, 'lost'],
    [false, 'green'],
    [null, 'not-test-only'],
  ] as const)(
    'requires readable timeout evidence for a cancellation (%s)',
    (atLimit, kind) => {
      const result = classifyDraftRunFailures(
        { id: RUN_ID, status: 'completed', conclusion: 'cancelled' },
        [
          {
            id: 7001,
            name: 'Download',
            status: 'completed',
            conclusion: 'cancelled',
            steps: [],
            started_at: CREATED_AT,
            completed_at: CLOSED_AT,
          },
        ],
        () => {
          throw new Error('should not read logs');
        },
        () => atLimit,
      );
      expect(result.kind).toBe(kind);
      if (atLimit)
        expect(result).toMatchObject({
          losses: [{ name: 'Download', reason: 'hit its time limit' }],
        });
    },
  );

  test('pending jobs take precedence and rejected checks spend no annotations', () => {
    const limit = vi.fn(() => null);
    const cancelled: DraftJob = {
      id: 1,
      name: 'Fetch',
      status: 'completed',
      conclusion: 'cancelled',
      started_at: CREATED_AT,
      completed_at: CLOSED_AT,
      steps: [],
    };
    const check: DraftJob = {
      id: 2,
      name: 'Build',
      status: 'completed',
      conclusion: 'failure',
      steps: [
        {
          name: TEST_STEP_CONFIG.checkSteps[0]!,
          status: 'completed',
          conclusion: 'failure',
        },
      ],
    };
    const read = (jobs: DraftJob[]) =>
      classifyDraftRunFailures(
        { id: RUN_ID, status: 'completed', conclusion: 'failure' },
        jobs,
        () => ({ code: 1, stdout: '' }),
        limit,
        TEST_STEP_CONFIG,
      );
    expect(read([cancelled, { ...check, status: 'in_progress' }]).kind).toBe(
      'pending',
    );
    expect(
      read([cancelled, { ...check, status: undefined, conclusion: null }]).kind,
    ).toBe('pending');
    expect(read([cancelled, check])).toMatchObject({
      reason: expect.stringContaining('check step failed'),
    });
    expect(read([cancelled, { ...check, steps: undefined }]).kind).toBe(
      'not-test-only',
    );
    expect(limit).not.toHaveBeenCalled();
  });

  test.each([
    ['cancelled', 'completed', 'failed step in cancelled job'],
    ['failure', undefined, 'incomplete failure record'],
    ['timed_out', 'completed', 'failed step before timeout'],
    ['failure', 'completed', 'failed step before runner loss'],
  ] as const)('rejects %s with %s for %s', (conclusion, status, reason) => {
    const result = classifyDraftRunFailures(
      { id: RUN_ID, status: 'completed', conclusion: 'failure' },
      [
        {
          id: 1,
          name: 'Test',
          status,
          conclusion,
          steps: status
            ? [
                { name: 'Tests', status: 'completed', conclusion: 'failure' },
                { name: 'Cleanup', status: 'in_progress', conclusion: null },
              ]
            : [],
        },
      ],
      () => ({ code: 1, stdout: '' }),
      () => true,
    );
    expect(result).toMatchObject({ kind: 'not-test-only', reason });
  });

  test.each(['timed_out', 'cancelled'])(
    'a %s roll-up cannot cause a retry',
    (conclusion) => {
      const result = classifyDraftRunFailures(
        { id: RUN_ID, status: 'completed', conclusion: 'failure' },
        [
          {
            id: 1,
            name: 'Local browser tests',
            status: 'completed',
            conclusion,
            started_at: CREATED_AT,
            completed_at: CLOSED_AT,
            steps: [],
          },
        ],
        () => ({ code: 1, stdout: '' }),
        () => true,
      );
      expect(result.kind).toBe('not-test-only');
    },
  );

  test.each([true, false, null] as const)(
    'a failed run with a cancelled producer and matching failed roll-up needs positive timeout evidence (%s)',
    (limit) => {
      const world = stackedWorld();
      const producer = world.jobs[RUN_ID]![0]!;
      producer.conclusion = 'cancelled';
      producer.started_at = CREATED_AT;
      producer.completed_at = CLOSED_AT;
      producer.steps = [];
      const hitLimit = vi.fn(() => limit);
      const result = classifyDraftRunFailures(
        { id: RUN_ID, status: 'completed', conclusion: 'failure' },
        world.jobs[RUN_ID]!,
        () => {
          throw new Error('should not read logs');
        },
        hitLimit,
      );
      expect(hitLimit).toHaveBeenCalledExactlyOnceWith(producer.id);
      if (limit)
        expect(result).toMatchObject({
          kind: 'lost',
          jobs: [producer.name],
          losses: [{ name: producer.name, reason: 'hit its time limit' }],
        });
      else expect(result.kind).toBe('not-test-only');
    },
  );

  test('a matching roll-up is not counted as a second loss', () => {
    const world = stackedWorld();
    const job = world.jobs[RUN_ID]![0]!;
    job.conclusion = 'timed_out';
    job.steps = [];
    const result = classifyDraftRunFailures(
      world.runs[MERGE_200]![0]!,
      world.jobs[RUN_ID]!,
      () => ({ code: 1, stdout: '' }),
      () => false,
    );
    expect(result).toMatchObject({ kind: 'lost', jobs: [job.name] });
  });

  test('rejects a roll-up job that failed without a matching failed or cancelled producer', () => {
    const result = classifyDraftRunFailures(
      { id: RUN_ID, status: 'completed', conclusion: 'failure' },
      [
        {
          id: 1,
          name: 'checks-worker (1)',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: 'Run Worker tests',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        },
        {
          id: 2,
          name: 'Local browser tests',
          status: 'completed',
          conclusion: 'failure',
          steps: [
            {
              name: 'Report the required browser check',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        },
      ],
      () => ({ code: 0, stdout: 'FAIL apps/worker/test/a.test.ts > fails\n' }),
      () => false,
    );
    expect(result).toEqual({
      kind: 'not-test-only',
      reason:
        'check job Local browser tests failed without a matching failed test job',
      jobs: ['Local browser tests'],
    });
  });

  test('fails closed on unmapped shared/global candidate paths and bounds listed paths', () => {
    const mapWithIgnore: TestAreas = {
      ...TEST_AREAS,
      ignorePaths: ['docs/**', '*.md'],
    };
    const failure = {
      kind: 'tests' as const,
      runId: RUN_ID,
      jobs: ['checks'],
      tests: [
        {
          file: 'apps/web/e2e/local/share.spec.ts',
          raw: 'apps/web/e2e/local/share.spec.ts > shares',
        },
      ],
    };
    for (const unmapped of [
      'package.json',
      'pnpm-lock.yaml',
      'vite.config.ts',
      '.github/workflows/ci.yml',
      'shared/util.ts',
    ]) {
      const decisions = decideStackedDraftMembers({
        map: mapWithIgnore,
        members: [
          { number: GUILTY, head: HEAD_100, files: ['src/sharing/link.ts'] },
          {
            number: INNOCENT,
            head: HEAD_200,
            files: ['services/api/handler.ts', unmapped],
          },
        ],
        checked: new Set([INNOCENT]),
        failure,
      });
      expect(decisions.find((d) => d.member === INNOCENT)).toMatchObject({
        action: 'skip',
        reason: `unmapped-member-path: ${unmapped}`,
      });
    }
    const many = decideStackedDraftMembers({
      map: mapWithIgnore,
      members: [
        { number: GUILTY, head: HEAD_100, files: ['src/sharing/link.ts'] },
        {
          number: INNOCENT,
          head: HEAD_200,
          files: [
            'vite.config.ts',
            'package.json',
            'pnpm-lock.yaml',
            '.github/workflows/ci.yml',
          ],
        },
      ],
      checked: new Set([INNOCENT]),
      failure,
    });
    expect(many.find((d) => d.member === INNOCENT)).toMatchObject({
      action: 'skip',
      reason:
        'unmapped-member-path: .github/workflows/ci.yml, package.json, pnpm-lock.yaml (+1 more)',
    });
  });

  test('requires ignorePaths before treating docs as safe to ignore, and requeues declared safe paths', () => {
    const failure = {
      kind: 'tests' as const,
      runId: RUN_ID,
      jobs: ['checks'],
      tests: [
        {
          file: 'apps/web/e2e/local/share.spec.ts',
          raw: 'apps/web/e2e/local/share.spec.ts > shares',
        },
      ],
    };
    // Without ignorePaths (omitted or empty), docs edits fail closed on candidates.
    for (const mapWithoutIgnore of [
      TEST_AREAS,
      { ...TEST_AREAS, ignorePaths: [] },
    ]) {
      const decisions = decideStackedDraftMembers({
        map: mapWithoutIgnore,
        members: [
          { number: GUILTY, head: HEAD_100, files: ['src/sharing/link.ts'] },
          {
            number: INNOCENT,
            head: HEAD_200,
            files: ['services/api/handler.ts', 'docs/guide.md'],
          },
        ],
        checked: new Set([INNOCENT]),
        failure,
      });
      expect(decisions.find((d) => d.member === INNOCENT)).toMatchObject({
        action: 'skip',
        reason: 'unmapped-member-path: docs/guide.md',
      });
    }

    // With ignorePaths declared, both mixed (area + docs) and pure-docs candidates requeue.
    const mapWithIgnore: TestAreas = {
      ...TEST_AREAS,
      ignorePaths: ['docs/**', '*.md'],
    };
    for (const files of [
      ['services/api/handler.ts', 'docs/guide.md', 'README.md'],
      ['docs/guide.md', 'README.md'],
    ]) {
      const decisions = decideStackedDraftMembers({
        map: mapWithIgnore,
        members: [
          { number: GUILTY, head: HEAD_100, files: ['src/sharing/link.ts'] },
          { number: INNOCENT, head: HEAD_200, files },
        ],
        checked: new Set([INNOCENT]),
        failure,
      });
      expect(decisions.find((d) => d.member === INNOCENT)).toMatchObject({
        action: 'requeue',
        reason: 'other-member-test-areas',
        mappedMembers: [GUILTY],
      });
    }
  });

  test('gives testFiles and area.paths precedence over ignorePaths and keeps other-member blame unchanged', () => {
    const mapWithOverlap: TestAreas = {
      testFiles: {
        'apps/web/e2e/local/share.spec.ts': ['sharing'],
        'docs/share-contract.md': ['sharing'],
      },
      ignorePaths: ['docs/**', '**/*.md'],
      areas: TEST_AREAS.areas,
    };
    const failure = {
      kind: 'tests' as const,
      runId: RUN_ID,
      jobs: ['checks'],
      tests: [
        {
          file: 'apps/web/e2e/local/share.spec.ts',
          raw: 'apps/web/e2e/local/share.spec.ts > shares',
        },
      ],
    };

    // area.paths ('src/sharing/**') wins over ignorePaths ('**/*.md').
    const areaOverlap = decideStackedDraftMembers({
      map: mapWithOverlap,
      members: [
        { number: GUILTY, head: HEAD_100, files: ['src/sharing/link.ts'] },
        { number: INNOCENT, head: HEAD_200, files: ['src/sharing/README.md'] },
      ],
      checked: new Set([INNOCENT]),
      failure,
    });
    expect(areaOverlap.find((d) => d.member === INNOCENT)).toMatchObject({
      action: 'skip',
      reason: 'touches-failing-area: sharing',
    });

    // testFiles ('docs/share-contract.md') wins over ignorePaths ('docs/**').
    const testFileOverlap = decideStackedDraftMembers({
      map: mapWithOverlap,
      members: [
        { number: GUILTY, head: HEAD_100, files: ['src/sharing/link.ts'] },
        { number: INNOCENT, head: HEAD_200, files: ['docs/share-contract.md'] },
      ],
      checked: new Set([INNOCENT]),
      failure,
    });
    expect(testFileOverlap.find((d) => d.member === INNOCENT)).toMatchObject({
      action: 'skip',
      reason: 'touches-failing-area: sharing',
    });

    // Other member editing a failing area plus an unmapped file still receives blame.
    const guiltyAlsoUnmapped = decideStackedDraftMembers({
      map: mapWithOverlap,
      members: [
        {
          number: GUILTY,
          head: HEAD_100,
          files: ['src/sharing/link.ts', 'package.json'],
        },
        {
          number: INNOCENT,
          head: HEAD_200,
          files: ['services/api/handler.ts'],
        },
      ],
      checked: new Set([INNOCENT]),
      failure,
    });
    expect(guiltyAlsoUnmapped.find((d) => d.member === INNOCENT)).toMatchObject(
      {
        action: 'requeue',
        mappedMembers: [GUILTY],
      },
    );
    expect(guiltyAlsoUnmapped.find((d) => d.member === GUILTY)).toMatchObject({
      action: 'skip',
      reason: 'touches-failing-area: sharing',
    });

    // Other member editing only an unmapped global file is NOT blamed for a failing area.
    const otherOnlyUnmapped = decideStackedDraftMembers({
      map: mapWithOverlap,
      members: [
        { number: GUILTY, head: HEAD_100, files: ['package.json'] },
        {
          number: INNOCENT,
          head: HEAD_200,
          files: ['services/api/handler.ts'],
        },
      ],
      checked: new Set([INNOCENT]),
      failure,
    });
    expect(otherOnlyUnmapped.find((d) => d.member === INNOCENT)).toMatchObject({
      action: 'skip',
      reason: 'no-other-member-touches-area: sharing',
    });
    expect(otherOnlyUnmapped.find((d) => d.member === GUILTY)).toMatchObject({
      action: 'skip',
      reason: 'unmapped-member-path: package.json',
    });
  });

  test('decideStackedDraftMembers fails closed on pauseOnly areas while preserving normal feature-area requeues', () => {
    const mapWithPauseOnly: TestAreas = {
      testFiles: {
        'tests/stack.spec.ts': ['core'],
        'tests/public-smoke.spec.ts': ['billing', 'web'],
      },
      ignorePaths: ['docs/**'],
      areas: {
        billing: {
          paths: ['services/billing/**'],
          labels: ['epic:billing'],
        },
        search: {
          paths: ['apps/web/src/search/**'],
          labels: ['epic:search'],
        },
        core: {
          paths: ['tests/stack.spec.ts'],
          labels: ['epic:billing', 'epic:search'],
          pauseOnly: true,
        },
        web: {
          paths: [
            'apps/web/src/**/*.test.tsx',
            'apps/web/e2e/**/*.spec.ts',
            'docs/**/*.test.ts',
          ],
          labels: ['epic:web'],
          pauseOnly: true,
        },
      },
    };

    // Failing core test placed only via a pauseOnly area never blames a member
    // editing a sibling test file and never requeues another member.
    const coreFailure = decideStackedDraftMembers({
      map: mapWithPauseOnly,
      members: [
        {
          number: GUILTY,
          head: HEAD_100,
          files: ['apps/web/src/search/SearchBox.test.tsx'],
        },
        {
          number: INNOCENT,
          head: HEAD_200,
          files: ['services/billing/can.ts'],
        },
      ],
      checked: new Set([INNOCENT]),
      failure: {
        kind: 'tests',
        runId: 1,
        jobs: ['Test shard'],
        tests: [
          {
            file: 'tests/stack.spec.ts',
            raw: 'tests/stack.spec.ts > boots stack',
          },
        ],
      },
    });
    expect(coreFailure).toEqual([
      expect.objectContaining({
        member: GUILTY,
        action: 'skip',
        reason: 'unmapped-test: tests/stack.spec.ts',
      }),
      expect.objectContaining({
        member: INNOCENT,
        action: 'skip',
        reason: 'unmapped-test: tests/stack.spec.ts',
      }),
    ]);

    // Failing test resolved only through a pauseOnly fallback glob fails closed
    // even when another member edited a sibling test matching the same glob.
    const fallbackGlobFailure = decideStackedDraftMembers({
      map: mapWithPauseOnly,
      members: [
        {
          number: GUILTY,
          head: HEAD_100,
          files: ['apps/web/src/search/SearchBox.test.tsx'],
        },
        {
          number: INNOCENT,
          head: HEAD_200,
          files: ['services/billing/can.ts'],
        },
      ],
      checked: new Set([INNOCENT]),
      failure: {
        kind: 'tests',
        runId: 2,
        jobs: ['Test shard'],
        tests: [
          {
            file: 'apps/web/e2e/local/core-shell.spec.ts',
            raw: 'apps/web/e2e/local/core-shell.spec.ts > shell',
          },
        ],
      },
    });
    expect(fallbackGlobFailure.every((d) => d.action === 'skip')).toBe(true);
    expect(fallbackGlobFailure[0]?.reason).toBe(
      'unmapped-test: apps/web/e2e/local/core-shell.spec.ts',
    );

    // Explicit testFiles listing a normal area plus a pauseOnly area still
    // fails closed for requeue.
    const mixedExplicitFailure = decideStackedDraftMembers({
      map: mapWithPauseOnly,
      members: [
        {
          number: GUILTY,
          head: HEAD_100,
          files: ['services/billing/can.ts'],
        },
        {
          number: INNOCENT,
          head: HEAD_200,
          files: ['apps/web/src/search/SearchBox.tsx'],
        },
      ],
      checked: new Set([INNOCENT]),
      failure: {
        kind: 'tests',
        runId: 3,
        jobs: ['Test shard'],
        tests: [
          {
            file: 'tests/public-smoke.spec.ts',
            raw: 'tests/public-smoke.spec.ts > loads',
          },
        ],
      },
    });
    expect(mixedExplicitFailure.every((d) => d.action === 'skip')).toBe(true);
    expect(mixedExplicitFailure[0]?.reason).toBe(
      'unmapped-test: tests/public-smoke.spec.ts',
    );

    // A candidate touching a path matched only by a pauseOnly area fails closed
    // even when ignorePaths also matches that path.
    const pauseOnlyOverIgnore = decideStackedDraftMembers({
      map: mapWithPauseOnly,
      members: [
        {
          number: GUILTY,
          head: HEAD_100,
          files: ['services/billing/can.ts'],
        },
        {
          number: INNOCENT,
          head: HEAD_200,
          files: ['apps/web/src/search/SearchBox.tsx', 'docs/check.test.ts'],
        },
      ],
      checked: new Set([INNOCENT]),
      failure: {
        kind: 'tests',
        runId: 4,
        jobs: ['Test shard'],
        tests: [
          {
            file: 'services/billing/can.test.ts',
            raw: 'services/billing/can.test.ts > allows',
          },
        ],
      },
    });
    expect(
      pauseOnlyOverIgnore.find((d) => d.member === INNOCENT),
    ).toMatchObject({
      action: 'skip',
      reason: 'unmapped-member-path: docs/check.test.ts',
    });

    // A candidate editing an explicit testFiles entry that lists a pauseOnly
    // area alongside a normal area fails closed as unmapped (covers the
    // explicit pauseOnly branch of areasForChangedFile).
    const mixedExplicitCandidate = decideStackedDraftMembers({
      map: mapWithPauseOnly,
      members: [
        {
          number: GUILTY,
          head: HEAD_100,
          files: ['apps/web/src/search/SearchBox.tsx'],
        },
        {
          number: INNOCENT,
          head: HEAD_200,
          files: ['tests/public-smoke.spec.ts'],
        },
      ],
      checked: new Set([INNOCENT]),
      failure: {
        kind: 'tests',
        runId: 6,
        jobs: ['Test shard'],
        tests: [
          {
            file: 'apps/web/src/search/SearchBox.test.tsx',
            raw: 'apps/web/src/search/SearchBox.test.tsx > renders',
          },
        ],
      },
    });
    expect(
      mixedExplicitCandidate.find((d) => d.member === INNOCENT),
    ).toMatchObject({
      action: 'skip',
      reason: 'unmapped-member-path: tests/public-smoke.spec.ts',
    });

    // A failing test matched by BOTH a normal feature area and a pauseOnly
    // fallback glob still requeues an unrelated member normally.
    const normalPlusFallback = decideStackedDraftMembers({
      map: mapWithPauseOnly,
      members: [
        {
          number: GUILTY,
          head: HEAD_100,
          files: ['apps/web/src/search/SearchBox.tsx'],
        },
        {
          number: INNOCENT,
          head: HEAD_200,
          files: ['services/billing/can.ts'],
        },
      ],
      checked: new Set([INNOCENT]),
      failure: {
        kind: 'tests',
        runId: 5,
        jobs: ['Test shard'],
        tests: [
          {
            file: 'apps/web/src/search/SearchBox.test.tsx',
            raw: 'apps/web/src/search/SearchBox.test.tsx > renders',
          },
        ],
      },
    });
    expect(normalPlusFallback.find((d) => d.member === INNOCENT)).toMatchObject(
      {
        action: 'requeue',
        reason: 'other-member-test-areas',
        failingAreas: ['search'],
        mappedMembers: [GUILTY],
      },
    );
  });

  test('runs the example project’s real test-areas hook to ignore declared docs and fail closed on unmapped global or renamed paths', () => {
    const readReal = () =>
      readTestAreas(OPS_HOOKS.testAreas!, {
        product: PRODUCT_DIR,
        productCommit: PRODUCT_CONFIG_COMMIT,
      });

    // Safe doc path declared in example-project ignorePaths still requeues.
    const docsWorld = stackedWorld();
    docsWorld.files[INNOCENT] = [
      { filename: 'services/api/handler.ts' },
      { filename: 'docs/guide.md' },
      { filename: 'README.md' },
    ];
    docsWorld.pulls[INNOCENT]!.changed_files = 3;
    const hDocs = harness(docsWorld);
    const docsResult = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: hDocs.paths,
      run: hDocs.run,
      now: NOW,
      write: true,
      state: hDocs.state,
      readAreas: readReal,
    });
    expect(docsResult.failed).toBe(false);
    expect(docsResult.requeuedKeys.has(`${DRAFT}:${INNOCENT}`)).toBe(true);
    expect(hDocs.posts).toHaveLength(2);

    // Unmapped global file fails closed even with example-project ignorePaths.
    const globalWorld = stackedWorld();
    globalWorld.files[INNOCENT] = [
      { filename: 'services/api/handler.ts' },
      { filename: 'package.json' },
    ];
    globalWorld.pulls[INNOCENT]!.changed_files = 2;
    const hGlobal = harness(globalWorld);
    const globalResult = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: hGlobal.paths,
      run: hGlobal.run,
      now: NOW,
      write: true,
      state: hGlobal.state,
      readAreas: readReal,
    });
    expect(globalResult.failed).toBe(false);
    expect(globalResult.requeuedKeys.size).toBe(0);
    expect(hGlobal.posts).toEqual([]);
    expect(
      globalResult.lines.some((line) =>
        line.includes('unmapped-member-path: package.json'),
      ),
    ).toBe(true);

    // Renaming an unmapped global file into docs/** still fails closed via previous_filename.
    const renameWorld = stackedWorld();
    renameWorld.files[INNOCENT] = [
      { filename: 'docs/notes.md', previous_filename: 'vite.config.ts' },
    ];
    renameWorld.pulls[INNOCENT]!.changed_files = 1;
    const hRename = harness(renameWorld);
    const renameResult = requeueStackedDrafts({
      stepConfig: TEST_STEP_CONFIG,
      paths: hRename.paths,
      run: hRename.run,
      now: NOW,
      write: true,
      state: hRename.state,
      readAreas: readReal,
    });
    expect(renameResult.failed).toBe(false);
    expect(renameResult.requeuedKeys.size).toBe(0);
    expect(hRename.posts).toEqual([]);
    expect(
      renameResult.lines.some((line) =>
        line.includes('unmapped-member-path: vite.config.ts'),
      ),
    ).toBe(true);
  });
});
