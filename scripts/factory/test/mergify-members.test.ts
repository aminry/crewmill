// A failed queue draft can reach the red report before any collect pass read it
// while it was open, so the fold holds no members for it (product issue 4706).
// The hook asks the factory, which verifies them from GitHub. The shapes follow
// queue draft #4703: it checked #4681, stacked on #4694 and #4666, and #4666
// was pushed again soon after the draft closed.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { standIn } from '../../testing/stand-in.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { factoryPaths } from '../log.ts';
import { PRODUCT } from '../project.ts';
import {
  testedMembers,
  type QueueCommit,
  type QueuePull,
} from '../queue-members.ts';
import { current, record } from '../state.ts';
import { exposeGit, fixtureGit, projectFixture } from './project-fixture.ts';

const DRAFT = 4703;
const CHECKED = 4681;
const AHEAD = 4666;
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
  } });
  await next();
}
send({ type: 'result', failed: false, lines: ['dequeued: ' + JSON.stringify(members)] });
input.close();
process.stdin.pause();
`;

function fixture() {
  const root = testTempDir('factory-mergify-members-');
  const home = join(root, 'home');
  mkdirSync(home);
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
  const worldFile = join(root, 'world.json');
  const calls = join(root, 'calls');
  standIn(
    join(bin, 'gh'),
    `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const world = JSON.parse(readFileSync(${JSON.stringify(worldFile)}, 'utf8'));
const args = process.argv.slice(2);
const path = args.find((arg) => arg.startsWith('repos/'));
const out = (body) => process.stdout.write(JSON.stringify(body));
appendFileSync(${JSON.stringify(calls)}, path + '\\n');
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
else process.exit(95);
`,
  );

  const paths = factoryPaths({ FACTORY_HOME: home });
  for (const [number, role] of [
    [CHECKED, 'backend-a'],
    [AHEAD, 'platform'],
  ] as const)
    record(paths, () => ({
      by: 'collector:github',
      op: 'set',
      subject: `pr:${number}`,
      state: 'review',
      role,
    }));

  const module = resolve(import.meta.dirname, '../mergify-hook.ts');
  return {
    paths,
    /** One red report pass over the fold as it stands. */
    pass(
      seen: World,
      {
        write = true,
        absent = false,
        draft = DRAFT,
      }: { write?: boolean; absent?: boolean; draft?: number } = {},
    ) {
      writeFileSync(worldFile, JSON.stringify(seen));
      writeFileSync(calls, '');
      const script = `
        const { readRedReport } = await import(${JSON.stringify(module)});
        const { factoryPaths } = await import(${JSON.stringify(resolve(import.meta.dirname, '../log.ts'))});
        const { current } = await import(${JSON.stringify(resolve(import.meta.dirname, '../state.ts'))});
        const paths = factoryPaths();
        const told = [];
        const result = await readRedReport(paths, new Date(${JSON.stringify(at)}), ${write}, current(paths), (role, message) => {
          told.push({ role, message });
          return ${absent} && role !== 'lead' ? 'absent' : true;
        });
        process.stdout.write(JSON.stringify({ ...result, told }));
      `;
      const child = spawnSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          '--input-type=module',
          '-e',
          script,
        ],
        {
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            PATH: bin,
            HOME: process.env.HOME!,
            FACTORY_HOME: home,
            FACTORY_PRODUCT_DIR: checkout,
            ASKED_DRAFT: String(draft),
          },
        },
      );
      expect(child.status, child.stderr).toBe(0);
      return {
        ...(JSON.parse(child.stdout) as {
          failed: boolean;
          lines: string[];
          told: { role: string; message: string }[];
        }),
        stderr: child.stderr,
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

test('a draft no pass read is reported to the checked member only, and recorded', () => {
  const h = fixture();
  const first = h.pass(world());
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
  const later = h.pass(world({ checkedHead: sha('e') }));
  expect(later.told).toEqual([toOwner]);
  expect(later.calls).toEqual([]);
});

test('the lead is told, naming the member, only when it has no live owner', () => {
  const h = fixture();
  const lead = {
    role: 'lead',
    message: `INCIDENT No live PR owner: ${toOwner.message}`,
  };
  expect(h.pass(world(), { absent: true }).told).toEqual([toOwner, lead]);
});

test.each([
  ['the checked member was pushed since', { checkedHead: sha('e') }],
  ['the checked member is closed', { checkedState: 'closed' }],
  ['the draft is not Mergify’s', { author: 'someone' }],
  ['the draft is still open', { state: 'open' }],
  ['the title names no member', { title: 'A queue draft' }],
])('desk routing stands when %s', (_, extra) => {
  const h = fixture();
  const result = h.pass(world(extra));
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
  (part, error) => {
    const h = fixture();
    const result = h.pass(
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
  (part, status, text) => {
    const h = fixture();
    const result = h.pass(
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
  (part, body) => {
    const h = fixture();
    const result = h.pass(world({ garbled: [part], body }));
    expect(result.lines).toEqual(['dequeued: null']);
    expect(result.told).toEqual([toLead]);
    expect(result.stderr).toContain(
      `queue draft #${DRAFT} members not verified: GitHub sent an unreadable answer\n`,
    );
    expect(result.stderr).not.toContain('PRIVATE');
    expect(h.record()).toBeUndefined();
  },
);

test('a dry pass reads the members and records nothing', () => {
  const h = fixture();
  const before = readFileSync(h.paths.log, 'utf8');
  const result = h.pass(world(), { write: false });
  expect(result.lines).toEqual([`dequeued: [${CHECKED}]`]);
  expect(result.told).toEqual([]);
  expect(readFileSync(h.paths.log, 'utf8')).toBe(before);
});

test('a request for no draft number is refused before any read', () => {
  const h = fixture();
  const result = h.pass(world(), { draft: 0 });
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

test('a draft at GitHub’s commit limit may be missing some, so is no evidence', () => {
  expect(() => testedMembers(draft(), commits(250), [pull(CHECKED)])).toThrow(
    `lists 250 commits, GitHub's limit`,
  );
});
