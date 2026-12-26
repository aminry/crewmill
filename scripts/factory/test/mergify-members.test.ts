// A failed queue draft can reach the red report before any collect pass read it
// while it was open, so the fold holds no members for it (product issue 4706).
// The hook asks the factory, which verifies them from GitHub. The shapes follow
// queue draft #4703: it checked #4681, stacked on #4694 and #4666, and #4666
// was pushed again soon after the draft closed.
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { fileTempDir, testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { dequeueMessage } from '../mergify-hook.ts';
import { PRODUCT } from '../project.ts';
import {
  testedMembers,
  type QueueCommit,
  type QueuePull,
} from '../queue-members.ts';
import { current, record } from '../state.ts';
import { exposeGit, fixtureGit, projectFixture } from './project-fixture.ts';
import type { RecoveryTarget } from '../pr-recovery.ts';

const DRAFT = 4703;
const CHECKED = 4681;
const AHEAD = 4666;
/** Checked with CHECKED when the draft is a batch (the product issue 5104). */
const BATCHED = 4682;
const RUN = 49744831454;
const at = '2026-12-16T07:36:00.000Z';
const sha = (digit: string) => digit.repeat(40);
const CHECKED_HEAD = sha('c');

interface World {
  title: string;
  author: string;
  state: string;
  checkedHead: string;
  checkedState: string;
  /** The batch partner's state: Mergify may land it before the blamed one leaves. */
  batchedState: string;
  /** The API paths GitHub fails to answer, and what `gh` then prints. */
  failing: string[];
  error: string;
  /** The API paths GitHub answers with this body instead. */
  garbled: string[];
  body: string;
}

const world = (extra: Partial<World> = {}): World => ({
  title: `merge queue: checking #${CHECKED} on main (7f42691), stacked on #4694 and #${AHEAD}`,
  author: PRODUCT.mergeQueue.bot,
  state: 'closed',
  checkedHead: CHECKED_HEAD,
  checkedState: 'open',
  batchedState: 'open',
  failing: [],
  error: 'gh: Server Error (HTTP 502) private response text',
  garbled: [],
  body: '',
  ...extra,
});

/** Asks for the draft's members, then reports the first of them as the red report does. */
const hook = `import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const replies = input[Symbol.asyncIterator]();
const next = async () => JSON.parse((await replies.next()).value);
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
await next();
send({ type: 'members', draft: Number(process.env.ASKED_DRAFT) });
const members = await next();
if (process.argv[4] === 'write') {
  send({ type: 'dequeue', receipts: [], notice: {
    member: Array.isArray(members) ? members[0] : null, draft: ${DRAFT},
    flake: null, jobs: ['Factory contract tests'], repeated: false, run: ${RUN},
    ...JSON.parse(process.env.NOTICE_EXTRA || '{}'),
  } });
  await next();
}
send({ type: 'result', failed: false, lines: ['dequeued: ' + JSON.stringify(members)] });
input.close();
process.stdin.pause();
`;

interface PassRequest {
  home: string;
  write: boolean;
  absent: boolean;
  draft: number;
  notice: Record<string, unknown>;
  skipDequeue: string[];
  worldFile: string;
  callsFile: string;
  recover?: boolean;
}

interface PassReply {
  failed: boolean;
  lines: string[];
  told: { role: string; message: string }[];
  stderr: string;
  recovered: RecoveryTarget[];
}

let sharedRunner:
  | {
      child: ChildProcess;
      run: (request: PassRequest) => Promise<PassReply>;
    }
  | undefined;

afterAll(async () => {
  if (!sharedRunner) return;
  const { child } = sharedRunner;
  sharedRunner = undefined;
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit').catch(() => undefined);
    if (child.connected) child.disconnect();
    child.kill();
    await exited;
  }
});

/**
 * Reuse one read-only product checkout, stand-in `bin`, and Node process across
 * the file (docs/notes/maintenance.md, issue #343), while every test keeps its
 * own `FACTORY_HOME`, `world.json`, and `calls` log.
 */
function redReportRunner() {
  if (sharedRunner) return sharedRunner.run;
  const root = fileTempDir('factory-mergify-members-shared-');
  const checkout = projectFixture(join(root, 'product'));
  mkdirSync(join(checkout, 'scripts/ops/mergify'), { recursive: true });
  writeFileSync(join(checkout, 'scripts/ops/mergify/red-command.ts'), hook);
  writeFileSync(join(checkout, 'package.json'), '{"type":"module"}\n');
  fixtureGit(checkout, 'add', 'scripts', 'package.json');
  fixtureGit(checkout, 'commit', '--quiet', '-m', 'Add a stand-in red report');
  fixtureGit(checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

  const bin = join(root, 'bin');
  mkdirSync(bin);
  exposeGit(bin);
  standIn(
    join(bin, 'gh'),
    `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const world = JSON.parse(readFileSync(process.env.TEST_WORLD_FILE, 'utf8'));
const args = process.argv.slice(2);
const path = args.find((arg) => arg.startsWith('repos/'));
const out = (body) => process.stdout.write(JSON.stringify(body));
appendFileSync(process.env.TEST_CALLS_FILE, path + '\\n');
if (world.failing.some((part) => path.includes(part))) {
  process.stderr.write(world.error);
  process.exit(1);
}
if (world.garbled.some((part) => path.includes(part))) {
  process.stdout.write(world.body);
  process.exit(0);
}
const pull = (number, state, head, ref) =>
  ({ number, state, head: { sha: head, ref }, base: { ref: '${PRODUCT.base}' } });
if (path.endsWith('/pulls/${DRAFT}')) out({
  ...pull(${DRAFT}, world.state, '${sha('d')}', '${PRODUCT.mergeQueue.branchPrefix}92dc21fae1'),
  title: world.title, user: { login: world.author },
});
// Two pages, as --slurp gives them: the checked head is on the second.
else if (path.includes('/pulls/${DRAFT}/commits?')) out([
  [{ sha: '${sha('a')}' }, { sha: '${sha('b')}' }],
  [{ sha: '${CHECKED_HEAD}' }, { sha: '${sha('d')}' }],
]);
else if (path.endsWith('/pulls/${CHECKED}'))
  out(pull(${CHECKED}, world.checkedState, world.checkedHead, 'backend-a/issue'));
else if (path.endsWith('/pulls/${BATCHED}'))
  out(pull(${BATCHED}, world.batchedState, '${sha('b')}', 'frontend-a/issue'));
else process.exit(95);
`,
  );

  const worker = join(root, 'runner.mjs');
  const hookModule = resolve(import.meta.dirname, '../mergify-hook.ts');
  const logModule = resolve(import.meta.dirname, '../log.ts');
  const stateModule = resolve(import.meta.dirname, '../state.ts');
  writeFileSync(
    worker,
    `const { readRedReport } = await import(${JSON.stringify(hookModule)});
const { factoryPaths } = await import(${JSON.stringify(logModule)});
const { current } = await import(${JSON.stringify(stateModule)});
const at = ${JSON.stringify(at)};
const originalStderrWrite = process.stderr.write.bind(process.stderr);
process.on('disconnect', () => process.exit(0));
process.on('message', async (request) => {
  const chunks = [];
  process.env.FACTORY_HOME = request.home;
  process.env.ASKED_DRAFT = String(request.draft);
  process.env.NOTICE_EXTRA = JSON.stringify(request.notice);
  process.env.TEST_WORLD_FILE = request.worldFile;
  process.env.TEST_CALLS_FILE = request.callsFile;
  process.stderr.write = (chunk, encodingOrCb, cb) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    if (typeof encodingOrCb === 'function') encodingOrCb();
    else if (typeof cb === 'function') cb();
    return true;
  };
  try {
    const paths = factoryPaths({ FACTORY_HOME: request.home });
    const told = [];
    const recovered = [];
    const result = await readRedReport(
      paths,
      new Date(at),
      request.write,
      current(paths),
      (role, message) => {
        told.push({ role, message });
        return request.absent && role !== 'lead' ? 'absent' : true;
      },
      new Set(request.skipDequeue),
      request.recover ? (target) => { recovered.push(target); return true; } : undefined,
    );
    process.send({ ...result, told, recovered, stderr: chunks.join('') });
  } catch (error) {
    process.send({ error: String(error instanceof Error ? error.stack ?? error.message : error) });
  } finally {
    process.stderr.write = originalStderrWrite;
  }
});
`,
  );
  const child = fork(worker, {
    env: {
      PATH: bin,
      HOME: process.env.HOME!,
      FACTORY_PRODUCT_DIR: checkout,
      VITEST: '1',
    },
    execArgv: [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
    ],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const clear = () => {
    if (sharedRunner?.child === child) sharedRunner = undefined;
  };
  child.once('exit', clear);
  child.once('disconnect', clear);
  const run = async (request: PassRequest): Promise<PassReply> => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const reply = once(child, 'message', options);
    const disconnected = once(child, 'disconnect', options).then(() => {
      clear();
      throw new Error('Red report runner disconnected');
    });
    const sent = new Promise<void>((resolveSend, rejectSend) => {
      child.send(request, (error) => {
        if (error) {
          clear();
          rejectSend(error);
        } else resolveSend();
      });
    });
    try {
      const [[result]] = await Promise.all([
        Promise.race([reply, disconnected]),
        sent,
      ]);
      if (result && typeof result === 'object' && 'error' in result)
        throw new Error(String((result as { error: unknown }).error));
      return result as PassReply;
    } finally {
      controller.abort();
    }
  };
  sharedRunner = { child, run };
  return run;
}

function fixture() {
  const root = testTempDir('factory-mergify-members-');
  const home = join(root, 'home');
  mkdirSync(home);
  const worldFile = join(root, 'world.json');
  const calls = join(root, 'calls');
  const runPass = redReportRunner();

  const paths = factoryPaths({ FACTORY_HOME: home });
  for (const [number, role] of [
    [CHECKED, 'backend-a'],
    [AHEAD, 'platform'],
    [BATCHED, 'frontend-a'],
  ] as const)
    record(paths, () => ({
      by: 'collector:github',
      op: 'set',
      subject: `pr:${number}`,
      state: 'review',
      role,
    }));

  return {
    paths,
    /** One red report pass over the fold as it stands. */
    async pass(
      seen: World,
      {
        write = true,
        absent = false,
        draft = DRAFT,
        notice = {},
        recover = false,
        skipDequeue = [],
      }: {
        write?: boolean;
        absent?: boolean;
        draft?: number;
        notice?: Record<string, unknown>;
        recover?: boolean;
        skipDequeue?: string[];
      } = {},
    ) {
      writeFileSync(worldFile, JSON.stringify(seen));
      writeFileSync(calls, '');
      const result = await runPass({
        home,
        write,
        absent,
        draft,
        notice,
        skipDequeue,
        worldFile,
        callsFile: calls,
        recover,
      });
      return {
        ...result,
        calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean),
      };
    },
    record: () => current(paths).subjects[`train:q${DRAFT}`],
    writers: () =>
      readFileSync(paths.log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { by: string; subject: string })
        .filter((event) => event.subject === `train:q${DRAFT}`)
        .map((event) => event.by),
  };
}

const failure = `queue draft #${DRAFT} failed in Factory contract tests. Run: https://github.com/${PRODUCT.repo}/actions/runs/${RUN}.`;
const toOwner = {
  role: 'backendA',
  message: `Mergify dequeued #${CHECKED}: ${failure} The failing tests are on the pull request.`,
};
const toLead = {
  role: 'lead',
  message: `INCIDENT No live PR owner: Mergify dequeued a pull request (members unknown): ${failure}`,
};

test('a draft no pass read is reported to the checked member only, and recorded', async () => {
  const h = fixture();
  const first = await h.pass(world());
  expect(first.told).toEqual([toOwner]);
  expect(first.lines).toEqual([`dequeued: [${CHECKED}]`]);
  expect(h.record()).toMatchObject({
    state: 'closed',
    fields: { checking: [CHECKED] },
  });
  // Not the collector's name: its rule accounts for every commit, this one not.
  expect(h.writers()).toEqual(['collector:red-report']);
  // Nothing about the pull requests ahead is read: they may have moved.
  expect(first.calls.some((path) => /\/pulls\/(4694|4666)\b/.test(path))).toBe(
    false,
  );

  // A later pass routes from the record, though GitHub has moved on.
  const later = await h.pass(world({ checkedHead: sha('e') }));
  expect(later.told).toEqual([toOwner]);
  expect(later.calls).toEqual([]);
});

test('the lead is told, naming the member, only when it has no live owner', async () => {
  const h = fixture();
  const lead = {
    role: 'lead',
    message: `INCIDENT No live PR owner: ${toOwner.message}`,
  };
  expect((await h.pass(world(), { absent: true })).told).toEqual([
    toOwner,
    lead,
  ]);
});

test('a red report offers recovery for the checked member and current head before delivery', async () => {
  const h = fixture();
  record(h.paths, () => ({
    by: 'collector:github',
    op: 'set',
    subject: `pr:${CHECKED}`,
    sha: CHECKED_HEAD,
  }));
  const result = await h.pass(world(), { recover: true });
  expect(result.recovered).toEqual([
    {
      repo: PRODUCT.repo,
      number: CHECKED,
      head: CHECKED_HEAD,
      notice: { kind: 'red', draft: DRAFT, run: RUN },
    },
  ]);
  expect(result.told).toEqual([]);
});

test.each([
  ['the checked member was pushed since', { checkedHead: sha('e') }],
  ['the checked member is closed', { checkedState: 'closed' }],
  ['the draft is not Mergify’s', { author: 'someone' }],
  ['the draft is still open', { state: 'open' }],
  ['the title names no member', { title: 'A queue draft' }],
])('desk routing stands when %s', async (_, extra) => {
  const h = fixture();
  const result = await h.pass(world(extra));
  expect(result.told).toEqual([toLead]);
  expect(result.lines).toEqual(['dequeued: null']);
  expect(result.stderr).toContain(
    `queue draft #${DRAFT} members not verified:`,
  );
  expect(h.record()).toBeUndefined();
});

const reads = [
  `/pulls/${DRAFT}`,
  `/pulls/${DRAFT}/commits?`,
  `/pulls/${CHECKED}`,
];

test.each<[part: string, error: string]>([
  ...reads.map((part): [string, string] => [
    part,
    'gh: Server Error (HTTP 502)',
  ]),
  // A later read can answer these: they say nothing about what was asked for.
  ['/pulls/', 'gh: Bad credentials (HTTP 401)'],
  ['/pulls/', 'gh: Request Timeout (HTTP 408)'],
  ['/pulls/', 'gh: Too Many Requests (HTTP 429)'],
  ['/pulls/', 'gh: API rate limit exceeded for user ID 1. (HTTP 403)'],
  ['/pulls/', 'gh: You have exceeded a secondary rate limit. (HTTP 403)'],
  ['/pulls/', 'gh: You have triggered an abuse detection mechanism (HTTP 403)'],
  ['/pulls/', 'Error: spawnSync gh ETIMEDOUT'],
])(
  'an unanswered read of %s (%s) is told apart, recorded nowhere and not quoted',
  async (part, error) => {
    const h = fixture();
    const result = await h.pass(
      world({ failing: [part], error: `${error} private response text` }),
    );
    expect(result.lines).toEqual(['dequeued: "unread"']);
    expect(result.told).toEqual([toLead]);
    expect(result.stderr).toContain('GitHub did not answer');
    expect(result.stderr).not.toContain('private response text');
    expect(h.record()).toBeUndefined();
  },
);

// As `gh` prints them; asking again cannot change these answers.
test.each(
  reads.flatMap((part) =>
    (
      [
        [403, 'Resource not accessible by personal access token'],
        [404, 'Not Found'],
        [410, 'Gone'],
        [422, 'Validation Failed'],
      ] as const
    ).map(([status, text]) => [part, status, text] as const),
  ),
)(
  'a read of %s answered HTTP %i leaves the members unverifiable',
  async (part, status, text) => {
    const h = fixture();
    const result = await h.pass(
      world({
        failing: [part],
        error: `gh: ${text}: private response text (HTTP ${status})`,
      }),
    );
    expect(result.lines).toEqual(['dequeued: null']);
    expect(result.told).toEqual([toLead]);
    expect(result.stderr).toContain(
      `queue draft #${DRAFT} members not verified: GitHub answered HTTP ${status}\n`,
    );
    expect(result.stderr).not.toContain('private response text');
    expect(h.record()).toBeUndefined();
  },
);

test.each(
  reads.flatMap((part) =>
    [
      'PRIVATE response text',
      '[{"sha": PRIVATE',
      '{"number": "PRIVATE response text", "state": "closed"}',
      'null',
      '"PRIVATE"',
    ].map((body) => [part, body] as const),
  ),
)(
  'a successful read of %s with the body %s logs a fixed reason',
  async (part, body) => {
    const h = fixture();
    const result = await h.pass(world({ garbled: [part], body }));
    expect(result.lines).toEqual(['dequeued: null']);
    expect(result.told).toEqual([toLead]);
    expect(result.stderr).toContain(
      `queue draft #${DRAFT} members not verified: GitHub sent an unreadable answer\n`,
    );
    expect(result.stderr).not.toContain('PRIVATE');
    expect(h.record()).toBeUndefined();
  },
);

test('a dry pass reads the members and records nothing', async () => {
  const h = fixture();
  const before = readFileSync(h.paths.log, 'utf8');
  const result = await h.pass(world(), { write: false });
  expect(result.lines).toEqual([`dequeued: [${CHECKED}]`]);
  expect(result.told).toEqual([]);
  expect(readFileSync(h.paths.log, 'utf8')).toBe(before);
});

test('a request for no draft number is refused before any read', async () => {
  const h = fixture();
  const result = await h.pass(world(), { draft: 0 });
  expect(result).toMatchObject({ failed: true, told: [], calls: [] });
});

const pull = (number: number, extra: Partial<QueuePull> = {}): QueuePull => ({
  number,
  state: 'open',
  created_at: at,
  merged_at: null,
  head: { sha: CHECKED_HEAD, ref: 'backend-a/issue' },
  base: { ref: PRODUCT.base },
  ...extra,
});
const draft = (extra: Partial<QueuePull> = {}) => ({
  ...pull(DRAFT, {
    state: 'closed',
    head: { sha: sha('d'), ref: `${PRODUCT.mergeQueue.branchPrefix}92dc21` },
    ...extra,
  }),
  user: { login: PRODUCT.mergeQueue.bot },
});
const commits = (count: number): QueueCommit[] => [
  { sha: CHECKED_HEAD, parents: [] },
  ...Array.from({ length: count - 1 }, (_, index) => ({
    sha: String(index),
    parents: [],
  })),
];
const notADraft = `#${DRAFT} is not a closed queue draft of ${PRODUCT.mergeQueue.bot}.`;
const testedNone = `The queue draft #${DRAFT} tested no open pull request its title names at its present head.`;

test('a queue draft tested the named pull request whose head it holds', () => {
  expect(testedMembers(draft(), commits(249), [pull(CHECKED)])).toEqual([
    CHECKED,
  ]);
});

test.each([
  ['is based on another branch', { base: { ref: 'release' } }],
  [
    'has a branch outside the queue',
    { head: { sha: sha('d'), ref: 'backend-a/issue' } },
  ],
])('a draft that %s is no evidence', (_, extra) => {
  expect(() =>
    testedMembers(draft(extra), commits(2), [pull(CHECKED)]),
  ).toThrow(notADraft);
});

test.each([
  ['on another base', { base: { ref: 'release' } }],
  [
    'on a queue branch',
    {
      head: {
        sha: CHECKED_HEAD,
        ref: `${PRODUCT.mergeQueue.branchPrefix}other`,
      },
    },
  ],
])('a named pull request %s is no member', (_, extra) => {
  expect(() =>
    testedMembers(draft(), commits(2), [pull(CHECKED, extra)]),
  ).toThrow(testedNone);
});

test('a release branch queue draft tests only the named pull requests on its own branch', () => {
  // Release flow (issue 505): release/N has its own Mergify queue.
  const release = { base: { ref: 'release/25' } };
  expect(
    testedMembers(draft(release), commits(2), [pull(CHECKED, release)]),
  ).toEqual([CHECKED]);
  expect(() =>
    testedMembers(draft(release), commits(2), [pull(CHECKED)]),
  ).toThrow(testedNone);
  expect(() =>
    testedMembers(draft(), commits(2), [pull(CHECKED, release)]),
  ).toThrow(testedNone);
});

test('a draft at GitHub’s commit limit may be missing some, so is no evidence', () => {
  expect(() => testedMembers(draft(), commits(250), [pull(CHECKED)])).toThrow(
    `lists 250 commits, GitHub's limit`,
  );
});

// A batch draft (the product issue 5104): Mergify split it, landed what passed
// and dequeued the member it blamed without testing it alone.
// The form of the real batch draft #2583: "merge queue: checking #2501 +
// #2505 + #2506 together on probe/civ2-queue (34d946b)".
const batchTitle = `merge queue: checking #${CHECKED} + #${BATCHED} together on main (7f42691), stacked on #4694 and #${AHEAD}`;
const plain = `Mergify dequeued #${CHECKED}: queue draft #${DRAFT} failed in Factory contract tests. Run: https://github.com/${PRODUCT.repo}/actions/runs/${RUN}. The failing tests are on the pull request.`;

test('a batch notice tells the blamed member it was checked with the others and not tested alone', async () => {
  const h = fixture();
  const result = await h.pass(world({ title: batchTitle }), {
    notice: { batch: [BATCHED] },
  });
  expect(result.lines).toEqual([`dequeued: [${CHECKED},${BATCHED}]`]);
  expect(result.told).toEqual([
    {
      role: 'backendA',
      message: `Mergify dequeued #${CHECKED} after splitting batch queue draft #${DRAFT}, which checked it with #${BATCHED}: the batch failed in Factory contract tests. Run: https://github.com/${PRODUCT.repo}/actions/runs/${RUN}. The failing tests are on the pull request. It was not tested alone: if the change cannot reach those tests, treat them as a flake.`,
    },
  ]);
});

test('a partner Mergify landed before a late verification leaves the plain message', async () => {
  const h = fixture();
  const result = await h.pass(
    world({ title: batchTitle, batchedState: 'closed' }),
    {
      notice: { batch: [BATCHED] },
    },
  );
  // The factory verified only the open member; the notice still goes out.
  expect(result.lines).toEqual([`dequeued: [${CHECKED}]`]);
  expect(result.failed).toBe(false);
  expect(result.told).toEqual([{ role: 'backendA', message: plain }]);
});

test('a member queued ahead, which the draft did not check, is not named as a partner', async () => {
  const h = fixture();
  const result = await h.pass(world({ title: batchTitle }), {
    notice: { batch: [AHEAD] },
  });
  expect(result.told).toEqual([{ role: 'backendA', message: plain }]);
});

test('a batch for a notice that names no member is refused', async () => {
  const h = fixture();
  // Unverifiable members: the notice names nobody and the fold records none.
  const result = await h.pass(
    world({ failing: [`/pulls/${DRAFT}`], error: 'gh: Not Found (HTTP 404)' }),
    { notice: { batch: [BATCHED] } },
  );
  expect(result.told).toEqual([]);
  expect(result.lines).toEqual(['dequeued: Mergify red report hook failed']);
});

test.each<[string, Record<string, unknown>]>([
  ['the member itself', { batch: [CHECKED] }],
  ['a member twice', { batch: [BATCHED, BATCHED] }],
  ['no member', { batch: [] }],
  ['128 members', { batch: Array.from({ length: 128 }, (_, at) => at + 1) }],
  ['not a number', { batch: ['4682'] }],
  ['not a list', { batch: BATCHED }],
  ['no blamed member', { member: null, batch: [BATCHED] }],
])('a batch naming %s is refused, and nobody is told', async (_, notice) => {
  const h = fixture();
  const result = await h.pass(world({ title: batchTitle }), { notice });
  expect(result.told).toEqual([]);
  expect(result.failed).toBe(true);
  expect(result.lines).toEqual(['dequeued: Mergify red report hook failed']);
});

test('skipDequeue suppresses the dequeue notice for a member being requeued', async () => {
  const h = fixture();
  record(h.paths, () => ({
    by: 'collector:github',
    op: 'set',
    subject: `pr:${CHECKED}`,
    sha: CHECKED_HEAD,
  }));
  const suppressed = await h.pass(world(), {
    skipDequeue: [`${DRAFT}:${CHECKED}`],
    recover: true,
  });
  expect(suppressed.failed).toBe(false);
  expect(suppressed.told).toEqual([]);
  expect(suppressed.recovered).toEqual([]);

  const other = await h.pass(world(), {
    skipDequeue: [`${DRAFT}:${BATCHED}`],
  });
  expect(other.failed).toBe(false);
  expect(other.told).toEqual([toOwner]);
});

test('the batch message lists three or more members as a sentence', () => {
  expect(
    dequeueMessage({
      member: 7,
      draft: 9,
      jobs: ['checks', 'CI result'],
      flake: 12,
      run: null,
      batch: [5, 6, 8],
    }),
  ).toBe(
    'Mergify dequeued #7 after splitting batch queue draft #9, which checked it with #5, #6 and #8: the batch failed in checks, CI result; matches flaky issue #12. The failing tests are on the pull request. It was not tested alone: if the change cannot reach those tests, treat them as a flake.',
  );
  expect(
    dequeueMessage({
      member: 7,
      draft: 9,
      jobs: ['checks'],
      flake: null,
      run: 3,
    }),
  ).toBe(
    `Mergify dequeued #7: queue draft #9 failed in checks. Run: https://github.com/${PRODUCT.repo}/actions/runs/3. The failing tests are on the pull request.`,
  );
});
