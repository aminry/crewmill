import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  lstatSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import { hostReadings } from '../host-readings.ts';
import {
  contractDue,
  reserveContract,
  startGate,
  suiteGate,
  saveWaits,
  builderWaits,
  retryDue,
  builderWaitLine,
} from '../contract-priority.ts';
import { ensureScratchRoot } from '../scratch.ts';
import { homedir } from 'node:os';
import {
  CONTRACT_RUNS_LOGS,
  CONTRACT_RUNS_SWITCH,
  contractBuildEnv,
  contractPlan,
  contractProblem,
  contractRuns,
  firstFailingTest,
  emptyContractState,
  FORK_READS_PER_PASS,
  FORK_TRACK_LIMIT,
  contractForksLine,
  contractWaitLine,
  stateFile,
  isQueueDraft,
  listOpenPulls,
  trackedForks,
  lockedPass,
  batchPlan,
  FORK_BATCH,
  contractTick,
  PULL_HEADS_PER_PASS,
  pairRefs,
  PROJECT_RERUNS,
  projectRerun,
  QUEUE_CHECKS_TIMEOUT_MS,
  QUEUE_NEXT_LOCK,
  QUEUE_TIMEOUT_MARGIN_MS,
  readContractState,
  recordComplete,
  rerunSlack,
  STARVED_RERUNS,
  TURN_LOCK,
  takeTurn,
  unaffecting,
  workItems,
  type ContractState,
  type ContractTarget,
  type HeadRecord,
  type Lane,
  type OpenPull,
} from '../contract-runs.ts';
import { targetsOf } from '../contract-targets.ts';
import {
  CONTRACT_TIMES,
  contractTimesLines,
  readTestTimes,
  TEST_TIME_PREFIX,
} from '../contract-times.ts';
import {
  PACE_INTERVAL_MS,
  PACE_SLICE_MS,
  paceSummary,
  worstStretch,
  type PaceSample,
} from '../host-pace.ts';
import { forkReleaseBody } from '../fork-release.ts';
import { takeLock, LockBusyError } from '../lock.ts';
import type { SubjectState } from '../fold.ts';
import { FACTORY, G6_APPROVAL } from '../project.ts';
import type { Runner } from '../runner.ts';
import { testTempDir } from '../../testing/temp-dir.ts';
import { approvedAt } from '../workflow-refresh.ts';

const sha = (digit: string) => digit.repeat(40);
const HEAD = sha('a');
const MERGE = sha('b');
const MAIN = sha('c');
const PROJECT = sha('d');
const PAIRED = sha('f');
const OLD_HEAD = sha('8');
const BOT = { login: 'app/mergify', is_bot: true };
const DRAFT_TITLE = (member: number) =>
  `merge queue: batch chipper-chocolat checking #${member} on main (d7f0496)`;
const REPO = 'owner/factory';
const SECRET_NAME = 'secret-project';

const targets: ContractTarget[] = [
  {
    context: 'Contract: project 1',
    repo: `owner/${SECRET_NAME}`,
    url: `https://github.com/owner/${SECRET_NAME}.git`,
  },
];

const pull = (overrides: Partial<OpenPull> = {}): OpenPull => ({
  number: 7,
  headRefOid: HEAD,
  headRefName: 'feature',
  isDraft: false,
  isCrossRepository: false,
  body: '',
  updatedAt: '2026-12-23T10:00:00Z',
  ...overrides,
});

/** The pull requests as GitHub's REST list gives them, a hundred a page. */
function restPages(pulls: readonly OpenPull[]) {
  const rest = pulls.map((one) => ({
    number: one.number,
    draft: one.isDraft,
    title: one.title ?? '',
    body: one.body,
    updated_at: one.updatedAt,
    created_at: one.createdAt ?? one.updatedAt,
    user: one.author?.is_bot
      ? {
          login: `${one.author.login!.replace(/^app\//, '')}[bot]`,
          type: 'Bot',
        }
      : { login: one.author?.login ?? 'owner', type: 'User' },
    head: {
      sha: one.headRefOid,
      ref: one.headRefName,
      repo: one.isCrossRepository
        ? { full_name: 'someone/fork' }
        : { full_name: REPO },
    },
  }));
  const pages = [];
  for (let at = 0; at < rest.length; at += 100)
    pages.push(rest.slice(at, at + 100));
  return pages.length ? pages : [[]];
}

interface World {
  installation?: string;
  missingRelease?: string;
  /** GitHub cannot list the open pull requests. */
  listDown?: boolean;
  /** `git ls-remote` finds no merge-queue branch. */
  noQueueBranches?: boolean;
  /** `git ls-remote` cannot look for the merge-queue branches. */
  queueBranchesFail?: boolean;
  pulls: OpenPull[];
  files: Record<number, string[]>;
  calls: {
    command: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
    cwd?: string;
  }[];
  testCode: number;
  /** What GitHub's merge ref of a pull request has as its second parent. */
  mergedHead?: string;
  refuseStatus?: boolean;
  pairFork?: boolean;
  pairedMerged?: string;
  /** `git cat-file commit` of a queue draft's commits, by SHA. */
  draftCommits?: Record<string, string>;
  projectUnreadable?: boolean;
  /** The commit the project's default branch is at, PROJECT by default. */
  projectAt?: string;
  /** The commit a run's fetch of that branch gets, in place of `projectAt`. */
  projectFetched?: string;
  baseUnlisted?: boolean;
  mergedHeadOf?: (ref: string) => string;
  /** A pull request's comments: G6's verdicts and the lead's fork releases. */
  comments?: Record<number, { user: { login: string }; body: string }[]>;
  commentsDown?: boolean;
  /** What `gh pr view` says of a queue draft's member outside the list. */
  members?: Record<
    number,
    { state: string; body?: string; isCrossRepository?: boolean }
  >;
  /** `gh pr view` of a member fails as a rate limit or the network does. */
  memberViewDown?: boolean;
  /** `gh pr view`'s raw answer for a member, in place of `members`. */
  memberAnswer?: string;
  /** When each `pnpm test:contract` started, by the clock. */
  testedAt?: number[];
  /** What the host-pace sampler measured while the tests ran. */
  pace?: PaceSample[];
  /** How `pnpm typecheck:contract` exits; 0 by default. */
  typeCode?: number;
  /** What `pnpm test:contract` prints, in place of its default line. */
  testOutput?: string;
  /** What it prints, by the factory ref, in place of `testOutput`. */
  testOutputOf?: (ref: string) => string;
  /** How `pnpm install` exits; 0 by default. */
  installCode?: number;
  /** The commit a fetched `/head` ref is at, in place of HEAD. */
  headOf?: (ref: string) => string;
  /** What `gh api repos/<repo>/pulls/<n>` says of a pull request now, as `<state> <head>`. */
  pullNow?: Record<number, string>;
  /** For each `pullNow` read, whether the contract turn was held then. */
  turnHeldAtRead?: boolean[];
  /** Called as `pnpm test:contract` runs, with the factory ref: its exit code, in place of `testCode`. */
  onTest?: (ref: string) => number | undefined;
  /** The collector's approvals a pass reads (ContractRunDeps.approved). */
  approved?: (number: number, head: string) => boolean;
  /** The pass's clock, in place of 2026-12-23T11:00:00Z. */
  now?: string;
}
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    existsSync: (path: string) =>
      String(path).endsWith('/run-group.ts') && world?.missingRelease
        ? false
        : fs.existsSync(path),
  };
});

let world: World;
let factoryRef = '';
let root: string;
let scratch: string;

/** Pace samples of a host running work `slowdown` times slower than an idle core. */
const paced = (slowdown: number): PaceSample[] =>
  Array.from({ length: 30 }, (_, index) => ({
    at:
      Date.parse('2026-12-23T11:00:00Z') +
      index * (PACE_INTERVAL_MS + slowdown * PACE_SLICE_MS),
    wall: slowdown * PACE_SLICE_MS,
    cpu: PACE_SLICE_MS,
  }));

const run: Runner = (command, args, options) => {
  world.calls.push({
    command,
    args,
    ...(options?.env ? { env: options.env } : {}),
    ...(options?.cwd ? { cwd: options.cwd } : {}),
  });
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  if (
    command === 'gh' &&
    args[0] === 'api' &&
    args.some((arg) => arg.startsWith(`repos/${REPO}/pulls?state=open`))
  ) {
    if (world.listDown) return { code: 1, stdout: '', stderr: 'HTTP 502' };
    // As gh does: one page without --paginate, and each page's own array,
    // one after another, without --slurp.
    const pages = restPages(world.pulls);
    if (!args.includes('--paginate')) return ok(JSON.stringify(pages[0]));
    if (!args.includes('--slurp'))
      return ok(pages.map((page) => JSON.stringify(page)).join(''));
    return ok(JSON.stringify(pages));
  }
  if (
    command === 'gh' &&
    args[0] === 'pr' &&
    args[1] === 'view' &&
    args.at(-1) === 'state,body,isCrossRepository'
  ) {
    if (world.memberViewDown)
      return { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
    if (world.memberAnswer !== undefined) return ok(world.memberAnswer);
    const member = world.members?.[Number(args[2])];
    return member
      ? ok(JSON.stringify(member))
      : {
          code: 1,
          stdout: '',
          stderr: `GraphQL: Could not resolve to a PullRequest with the number of ${args[2]}. (repository.pullRequest)`,
        };
  }
  if (command === 'gh' && args[0] === 'pr' && args[1] === 'view')
    return ok(
      JSON.stringify({
        isCrossRepository: world.pairFork ?? false,
        headRefOid: PAIRED,
        state: 'OPEN',
      }),
    );
  const comments = /issues\/(\d+)\/comments/.exec(args.join(' '));
  if (command === 'gh' && args[0] === 'api' && comments && world.commentsDown)
    return { code: 1, stdout: '', stderr: 'HTTP 502' };
  if (command === 'gh' && args[0] === 'api' && comments)
    return ok(JSON.stringify([world.comments?.[Number(comments[1])] ?? []]));
  const one = /^repos\/owner\/factory\/pulls\/(\d+)$/.exec(args[1] ?? '');
  if (command === 'gh' && args[0] === 'api' && one && world.pullNow) {
    (world.turnHeldAtRead ??= []).push(existsSync(join(root, TURN_LOCK)));
    return ok(`${world.pullNow[Number(one[1])] ?? ''}\n`);
  }
  if (command === 'gh' && args[0] === 'api' && args.includes('--paginate')) {
    const number = Number(/pulls\/(\d+)\/files/.exec(args.join(' '))?.[1]);
    return ok((world.files[number] ?? ['scripts/factory/x.ts']).join('\n'));
  }
  if (command === 'gh' && args[0] === 'api')
    return world.refuseStatus
      ? { code: 1, stdout: '', stderr: 'HTTP 502' }
      : ok('{}');
  if (command === 'git') {
    if (world.missingRelease && args.includes(world.missingRelease))
      return { code: 1, stdout: '', stderr: 'Cannot find module run-group.ts' };
    if (args[0] === 'ls-remote' && args[1] === '--')
      return world.baseUnlisted
        ? { code: 2, stdout: '', stderr: '' }
        : ok(`${MAIN}\trefs/heads/main\n`);
    if (args.includes('refs/heads/mergify/merge-queue/*'))
      return world.queueBranchesFail
        ? { code: 128, stdout: '', stderr: 'unreachable' }
        : ok(
            world.noQueueBranches
              ? ''
              : `${HEAD}\trefs/heads/mergify/merge-queue/a\n`,
          );
    if (args.includes('ls-remote') && world.projectUnreadable)
      return { code: 128, stdout: '', stderr: 'unreachable' };
    if (args.includes('ls-remote'))
      return ok(
        `ref: refs/heads/trunk\tHEAD\n${world.projectAt ?? PROJECT}\tHEAD\n`,
      );
    if (
      args.includes('fetch') &&
      args.includes(`https://github.com/${REPO}.git`)
    )
      factoryRef = args.at(-1)!;
    if (args.at(-1) === 'FETCH_HEAD' && args.includes('rev-parse'))
      return ok(
        `${factoryRef === 'refs/heads/main' ? MAIN : factoryRef.endsWith('/head') ? (world.headOf?.(factoryRef) ?? HEAD) : MERGE}\n`,
      );
    if (args.at(-1) === 'refs/remotes/origin/trunk^2')
      return ok(`${world.pairedMerged ?? PAIRED}\n`);
    if (args.at(-1) === 'FETCH_HEAD^2')
      return ok(
        `${world.mergedHeadOf?.(factoryRef) ?? world.mergedHead ?? HEAD}\n`,
      );
    if (args.includes('cat-file')) {
      const raw = world.draftCommits?.[args.at(-1)!];
      return raw === undefined
        ? { code: 128, stdout: '', stderr: 'not a valid object' }
        : ok(raw);
    }
    if (args.at(-1) === 'HEAD' && args.includes('rev-parse'))
      return ok(`${world.projectFetched ?? world.projectAt ?? PROJECT}\n`);
    return ok();
  }
  if (command === 'bash') return ok('Staged 2 contract files.');
  if (command === 'pnpm' && args.includes('test:contract')) {
    (world.testedAt ??= []).push(Date.now());
    return {
      code: world.onTest?.(factoryRef) ?? world.testCode,
      stdout:
        world.testOutputOf?.(factoryRef) ??
        world.testOutput ??
        `${SECRET_NAME} test output`,
      stderr: '',
    };
  }
  if (command === 'pnpm' && args.includes('typecheck:contract'))
    return { code: world.typeCode ?? 0, stdout: '', stderr: '' };
  if (command === 'pnpm' && args.includes('install') && world.installCode)
    return { code: world.installCode, stdout: '', stderr: 'no store' };
  if (command === 'pnpm') return ok();
  return { code: 1, stdout: '', stderr: `unexpected ${command}` };
};

const pass = (
  write = true,
  against = targets,
  notifyLead?: (message: string) => boolean,
  lane: Lane = 'pulls',
  turnWaitMs?: number,
) => {
  const lines: string[] = [];
  const ok = contractRuns({
    installation: world.installation,
    run,
    root,
    scratch,
    repo: REPO,
    base: 'main',
    url: `https://github.com/${REPO}.git`,
    targets: against,
    write,
    now: () => new Date(world.now ?? '2026-12-23T11:00:00Z'),
    out: (line) => lines.push(line),
    buildEnv: (dir) => contractBuildEnv(dir, scratch, { PATH: '/bin' }),
    sleep: (ms) => {
      world.now = new Date(
        Date.parse(world.now ?? '2026-12-23T11:00:00Z') + ms,
      ).toISOString();
    },
    pace: () => () => world.pace ?? [],
    ...(world.approved ? { approved: world.approved } : {}),
    ...(notifyLead ? { notifyLead } : {}),
    lane,
    ...(turnWaitMs === undefined ? {} : { turnWaitMs }),
  });
  return { ok, lines };
};
const statuses = () =>
  world.calls.filter(
    (call) =>
      call.command === 'gh' && call.args.some((a) => a.includes('/statuses/')),
  );
const testRuns = () =>
  world.calls.filter(
    (call) => call.command === 'pnpm' && call.args.includes('test:contract'),
  );
function markScratch() {
  expect(
    ensureScratchRoot(scratch, { uid: process.getuid!(), home: homedir() }),
  ).toEqual({ root: scratch });
}
const switchOn = () => writeFileSync(join(root, CONTRACT_RUNS_SWITCH), '');

beforeEach(() => {
  root = testTempDir('contract-runs-');
  scratch = join(root, 'scratch');
  mkdirSync(scratch);
  world = { pulls: [], files: {}, calls: [], testCode: 0 };
});

describe('which heads run', () => {
  test('merge-queue drafts come first, then the base branch, ready pull requests and drafts; a fork is held until it is released, and other bot branches never run', () => {
    const items = workItems(
      [
        pull({ number: 1, headRefOid: sha('1'), isDraft: true }),
        pull({
          number: 2,
          headRefOid: sha('2'),
          updatedAt: '2026-12-23T09:00:00Z',
        }),
        pull({ number: 3, headRefOid: sha('3') }),
        pull({ number: 4, headRefOid: sha('4'), isCrossRepository: true }),
        pull({
          number: 5,
          headRefOid: sha('5'),
          headRefName: 'mergify/merge-queue/x',
          isDraft: true,
          author: BOT,
        }),
        // A look-alike: not a draft, or not the bot's, is a pull request.
        pull({
          number: 7,
          headRefOid: sha('7'),
          headRefName: 'mergify/merge-queue/y',
          author: BOT,
        }),
        pull({
          number: 8,
          headRefOid: sha('8'),
          headRefName: 'mergify/merge-queue/z',
          isDraft: true,
          author: { login: 'someone', is_bot: false },
        }),
        pull({
          number: 6,
          headRefOid: sha('6'),
          headRefName: 'mergify/bp/main/pr-1',
        }),
      ],
      'main',
      MAIN,
    );
    // GitHub's update time orders nothing: a comment moves it.
    expect(items.map((item) => item.subject)).toEqual([
      'queue:5',
      'main',
      'pr:2',
      'pr:3',
      'pr:4',
      'pr:7',
      'pr:1',
      'pr:8',
    ]);
    expect(items.find((item) => item.subject === 'pr:7')).toMatchObject({
      ref: 'refs/pull/7/merge',
      kind: 'pull',
    });
    // A fork nobody cleared: held, nothing of it runs.
    expect(items.find((item) => item.subject === 'pr:4')?.held).toBe(
      'fork #4: its release could not be read',
    );
    expect(
      items.filter((item) => item.subject !== 'pr:4').map(({ held }) => held),
    ).toEqual(Array(7).fill(undefined));
    // A queue draft is already on top of the base: its head, with no pair.
    expect(items[0]).toMatchObject({
      ref: 'refs/pull/5/head',
      kind: 'queue',
      body: '',
    });
    expect(items[1]!.ref).toBe('refs/heads/main');
    expect(items[2]!.ref).toBe('refs/pull/2/merge');
  });

  test('closest to landing first: a queue draft, the base branch, approved ready pull requests, ready ones awaiting review, then drafts, each longest wait first', () => {
    const at = (time: string) => Date.parse(`2026-12-23T${time}:00Z`);
    const waited: Record<string, number> = {
      [sha('1')]: at('08:00'),
      [sha('2')]: at('10:00'),
      [sha('3')]: at('09:00'),
      [sha('4')]: at('07:00'),
      [sha('5')]: at('09:00'),
      [sha('6')]: at('06:00'),
      // 7 is new: no pass listed it yet.
      [sha('8')]: at('09:00'),
      [sha('9')]: at('05:00'),
    };
    const approvedAsked: number[] = [];
    const items = workItems(
      [
        // Drafts: the longest waiting first, whatever their number.
        pull({ number: 1, headRefOid: sha('1'), isDraft: true }),
        pull({ number: 6, headRefOid: sha('6'), isDraft: true }),
        // Ready, approved: 3 before 2, its head waited longer.
        pull({ number: 2, headRefOid: sha('2') }),
        pull({ number: 3, headRefOid: sha('3') }),
        // Ready, approved, and new: behind every approved one that waited.
        pull({ number: 7, headRefOid: sha('7') }),
        // Ready, awaiting review, waiting longer than any approved one.
        pull({ number: 4, headRefOid: sha('4') }),
        // Awaiting review, as long as 8: the lower number first.
        pull({ number: 5, headRefOid: sha('5') }),
        pull({ number: 8, headRefOid: sha('8') }),
        // A draft approved at this head is still a draft.
        pull({ number: 10, headRefOid: sha('0'), isDraft: true }),
        // A queue draft waiting less than any other still runs first.
        pull({
          number: 9,
          headRefOid: sha('9'),
          headRefName: 'mergify/merge-queue/x',
          isDraft: true,
          author: BOT,
        }),
      ],
      'main',
      MAIN,
      new Map(),
      {
        approved: (number, head) => {
          approvedAsked.push(number);
          return (
            [2, 3, 7, 10].includes(number) && head === sha(String(number % 10))
          );
        },
        waitingSince: (head) => waited[head],
      },
    );
    expect(items.map((item) => item.subject)).toEqual([
      'queue:9',
      'main',
      'pr:3',
      'pr:2',
      'pr:7',
      'pr:4',
      'pr:5',
      'pr:8',
      'pr:6',
      'pr:1',
      'pr:10',
    ]);
    // Only a ready pull request asks for its approval.
    expect(approvedAsked.sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 7, 8]);
    // An approval of another head does not count.
    expect(
      workItems(
        [
          pull({ number: 1, headRefOid: sha('1') }),
          pull({ number: 2, headRefOid: sha('2') }),
        ],
        'main',
        null,
        new Map(),
        { approved: (number, head) => number === 2 && head === OLD_HEAD },
      ).map((item) => item.subject),
    ).toEqual(['pr:1', 'pr:2']);
  });

  test("the command's approval reader counts only gates that approved this exact head", () => {
    /** A collector subject at `at` whose G5 and G6 approved `approved`. */
    const subject = (at: string, approved: string): SubjectState => ({
      kind: 'pr',
      id: 'pr:7',
      title: null,
      state: 'review',
      since: null,
      updated: '2026-12-23T10:00:00Z',
      sha: at,
      role: null,
      eta: null,
      eta_by: null,
      fields: {
        draft: false,
        labels: [G6_APPROVAL],
        reviewGuarded: true,
        g5Verdict: 'APPROVE',
        g5Head: approved,
        g6Head: approved,
      },
      links: [],
      notes: 0,
    });
    const state = (one: SubjectState) => ({ subjects: { 'pr:7': one } });
    // Both gates approved the head the collector holds, which is this one.
    expect(approvedAt(state(subject(HEAD, HEAD)), 7, HEAD)).toBe(true);
    // The collector holds this head, approved only at an older one.
    expect(approvedAt(state(subject(HEAD, OLD_HEAD)), 7, HEAD)).toBe(false);
    // The collector still holds the older, approved head: a push since then
    // is not approved.
    expect(approvedAt(state(subject(OLD_HEAD, OLD_HEAD)), 7, HEAD)).toBe(false);
    // Another pull request, or none collected.
    expect(approvedAt(state(subject(HEAD, HEAD)), 8, HEAD)).toBe(false);
    expect(approvedAt({ subjects: {} }, 7, HEAD)).toBe(false);
  });

  test('only documentation and GitHub settings are not affected', () => {
    for (const path of [
      'CONTRIBUTING.md',
      'docs/notes/x.txt',
      '.github/workflows/ci.yml',
      'LICENSE',
    ])
      expect(unaffecting(path)).toBe(true);
    for (const path of [
      'scripts/factory/x.ts',
      'package.json',
      'pnpm-lock.yaml',
      '.nvmrc',
      // Markdown the factory's own scripts read.
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      'scripts/factory/README.md',
    ])
      expect(unaffecting(path)).toBe(false);
  });

  test('a pair line names a project by repository or by its public number', () => {
    expect(pairRefs('Contract pair: project-1#12', targets)).toEqual({
      'Contract: project 1': 'refs/pull/12/merge',
    });
    expect(pairRefs(`Contract pair: owner/${SECRET_NAME}#13`, targets)).toEqual(
      {
        'Contract: project 1': 'refs/pull/13/merge',
      },
    );
    expect(pairRefs('', targets)).toEqual({ 'Contract: project 1': '' });
    expect(() => pairRefs('Contract pair: project-2#12', targets)).toThrow(
      /names no project/,
    );
  });

  test('the targets are the other enabled projects in order, numbered, never the factory', () => {
    const registry = {
      version: 1 as const,
      projects: [
        { id: 'a', repo: 'owner/a', home: '.', enabled: true },
        { id: 'f', repo: 'Owner/Factory', home: 'f', enabled: true },
        { id: 'b', repo: 'owner/b', home: 'b', enabled: false },
        { id: 'c', repo: 'owner/c', home: 'c', enabled: true },
      ],
    };
    expect(
      targetsOf(registry, root, 'owner/factory', () => null).map(
        ({ context, repo }) => [context, repo],
      ),
    ).toEqual([
      ['Contract: project 1', 'owner/a'],
      ['Contract: project 2', 'owner/c'],
    ]);
    expect(targetsOf(null, root, 'owner/factory', () => null)).toEqual([]);
  });
});

describe('a pass', () => {
  test('without contract-runs.on it only says what it would run', () => {
    world.pulls = [pull()];
    const { lines } = pass();
    expect(lines).toContain(
      'contract-runs: pr:7 at aaaaaaaa: would run Contract: project 1',
    );
    expect(testRuns()).toEqual([]);
    expect(statuses()).toEqual([]);
    expect(existsSync(join(root, 'contract-runs.json'))).toBe(false);
  });

  test.each(['init', 'checkout'])(
    'the log names a release lost at git %s',
    (step) => {
      switchOn();
      world.missingRelease = step;
      world.pulls = [pull()];
      pass();
      const logs = join(root, CONTRACT_RUNS_LOGS);
      const log = readFileSync(join(logs, readdirSync(logs)[0]!), 'utf8');
      expect(log).toContain(
        'result: waiting, the running job is missing its app release',
      );
      expect(log).not.toContain('the factory tree cannot be fetched');
    },
  );

  test('runs each head once, posts only the context and a word, and keeps the log private', () => {
    switchOn();
    world.pulls = [pull()];
    expect(pass().ok).toBe(true);
    // The base branch, first while it has no result, and the pull request.
    expect(testRuns()).toHaveLength(2);
    const posted = statuses().map((call) => call.args.join(' '));
    expect(posted).toEqual([
      `api -X POST repos/${REPO}/statuses/${MAIN} -f state=pending -f context=Contract: project 1 -f description=running`,
      `api -X POST repos/${REPO}/statuses/${MAIN} -f state=success -f context=Contract: project 1 -f description=passed`,
      `api -X POST repos/${REPO}/statuses/${MAIN} -f state=success -f context=Contract runs -f description=passed`,
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=pending -f context=Contract: project 1 -f description=running`,
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=success -f context=Contract: project 1 -f description=passed`,
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=success -f context=Contract runs -f description=passed`,
    ]);
    expect(posted.join('\n')).not.toContain(SECRET_NAME);
    const logs = readdirSync(join(root, CONTRACT_RUNS_LOGS));
    expect(logs).toHaveLength(2);
    const log = join(root, CONTRACT_RUNS_LOGS, logs[0]!);
    expect(readFileSync(log, 'utf8')).toContain(`${SECRET_NAME} test output`);
    expect(statSync(log).mode & 0o777).toBe(0o600);
    expect(contractProblem(readContractState(root), HEAD)).toBeNull();
    // The scratch clones are gone.
    expect(readdirSync(scratch)).toEqual([]);

    world.calls = [];
    pass();
    expect(testRuns()).toEqual([]);
    expect(statuses()).toEqual([]);
  });

  test('a final status GitHub refused is posted again on a later pass, without running again', () => {
    switchOn();
    world.pulls = [pull()];
    world.refuseStatus = true;
    pass();
    expect(testRuns()).toHaveLength(2);
    delete world.refuseStatus;
    world.calls = [];
    pass();
    expect(testRuns()).toEqual([]);
    // The base branch first, as every pass takes it.
    expect(statuses().map((call) => call.args.join(' '))).toEqual([
      `api -X POST repos/${REPO}/statuses/${MAIN} -f state=success -f context=Contract: project 1 -f description=passed`,
      `api -X POST repos/${REPO}/statuses/${MAIN} -f state=success -f context=Contract runs -f description=passed`,
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=success -f context=Contract: project 1 -f description=passed`,
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=success -f context=Contract runs -f description=passed`,
    ]);
    world.calls = [];
    pass();
    expect(statuses()).toEqual([]);
  });

  test('the build and test steps get none of the job environment', () => {
    switchOn();
    world.pulls = [pull()];
    pass();
    for (const call of world.calls.filter((c) => c.command === 'pnpm')) {
      expect(Object.keys(call.env!).sort()).toEqual(
        [
          'CI',
          'FACTORY_TEST_TIMES',
          'GIT_CONFIG_NOSYSTEM',
          'GIT_TERMINAL_PROMPT',
          'HOME',
          'LANG',
          'PATH',
          'TMPDIR',
          'npm_config_store_dir',
        ].sort(),
      );
      expect(call.env!.HOME!.startsWith(scratch)).toBe(true);
    }
  });

  test('each pnpm step runs inside its checkout, never pointed at it from another folder', () => {
    switchOn();
    world.pulls = [pull()];
    pass();
    // Corepack runs the pnpm that the working folder's package.json pins, and
    // anywhere else its latest, which refuses the checkout's pinned version.
    const pnpm = world.calls.filter((call) => call.command === 'pnpm');
    for (const call of pnpm) expect(call.cwd?.startsWith(scratch)).toBe(true);
    const steps = new Set(
      pnpm.map((call) => [basename(call.cwd ?? ''), ...call.args].join(' ')),
    );
    expect([...steps].map((step) => step.split(' '))).toEqual([
      ['factory', 'install', '--frozen-lockfile'],
      ['product', 'install', '--frozen-lockfile'],
      ['factory', 'test:contract'],
      ['factory', 'typecheck:contract'],
    ]);
  });

  test('a failed suite fails its status and the merge job condition, and does not run again', () => {
    switchOn();
    world.pulls = [pull()];
    world.testCode = 1;
    pass();
    const posted = statuses().map((call) => call.args.join(' '));
    expect(posted).toContain(
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=failure -f context=Contract: project 1 -f description=failed`,
    );
    expect(contractProblem(readContractState(root), HEAD)).toEqual({
      problem: 'Contract: project 1 failed on aaaaaaaa',
      awaiting: false,
    });
    world.calls = [];
    pass();
    expect(testRuns()).toEqual([]);
  });

  test("each run that ran the tests keeps every passed test's duration and limit from its log, whether the run passed or failed", () => {
    switchOn();
    world.pulls = [pull()];
    const time = (name: string, ms: number) =>
      `${TEST_TIME_PREFIX}${JSON.stringify({ file: 'scripts/factory/contract/hooks.test.ts', name, ms, timeoutMs: 30_000, state: ms > 30_000 ? 'failed' : 'passed' })}`;
    // The base branch passes; the pull request's run times one test out,
    // which is left out: the run is red and its owner hears of it.
    world.onTest = (ref) => (ref === 'refs/heads/main' ? 0 : 1);
    const outputs: Record<string, string> = {
      'refs/heads/main': `${time('hooks > runs the hook', 19_000)}\n${time('hooks > is quick', 40)}\n`,
      'refs/pull/7/merge': `${time('hooks > runs the hook', 27_000)}\n${time('hooks > is quick', 30_004)}\n FAIL  |contract| scripts/factory/contract/hooks.test.ts > hooks > is quick\n`,
    };
    world.testOutputOf = (ref) => outputs[ref] ?? '';
    const { lines } = pass();
    expect(lines.filter((one) => one.includes('test times'))).toEqual([]);
    const project = readTestTimes(root).projects[`owner/${SECRET_NAME}`]!;
    expect(project.context).toBe('Contract: project 1');
    expect(project.runs.map(({ head }) => head)).toEqual([MAIN, HEAD]);
    const logOf = (head: string) =>
      readContractState(root).heads[head]!.results['Contract: project 1']!.log!;
    expect(project.runs.map(({ log }) => log)).toEqual([
      logOf(MAIN),
      logOf(HEAD),
    ]);
    expect(project.tests).toEqual({
      'scripts/factory/contract/hooks.test.ts > hooks > runs the hook': {
        timeoutMs: 30_000,
        ms: [19_000, 27_000],
      },
      'scripts/factory/contract/hooks.test.ts > hooks > is quick': {
        timeoutMs: 30_000,
        ms: [40, null],
      },
    });
    expect(statSync(join(root, CONTRACT_TIMES)).mode & 0o777).toBe(0o600);
    expect(contractTimesLines(root)).toEqual([
      'Contract tests near their time limit (slowest of the last 20 runs over 60%): 1',
      'Contract: project 1: scripts/factory/contract/hooks.test.ts > hooks > runs the hook: slowest 27 s, median 23 s of its 30 s limit (90%) in 2 of 2 runs',
    ]);
    expect(
      readFileSync(join(root, CONTRACT_RUNS_LOGS, logOf(HEAD)), 'utf8'),
    ).toContain('test times: 1 test kept');
  });

  test('a run the host starved keeps no test times, and says so in its log', () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.pace = paced(5);
    world.testOutput = `${TEST_TIME_PREFIX}${JSON.stringify({ file: 'scripts/factory/contract/hooks.test.ts', name: 'slow only here', ms: 29_000, timeoutMs: 30_000, state: 'passed' })}\n`;
    const { lines } = pass();
    expect(lines.filter((one) => one.includes('test times'))).toEqual([]);
    expect(existsSync(join(root, CONTRACT_TIMES))).toBe(false);
    expect(runLogs().join('')).toContain(
      'test times: not kept, the host starved the run\n',
    );
  });

  test('a project no longer among the targets is dropped from the record at the next run', () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.testOutput = `${TEST_TIME_PREFIX}${JSON.stringify({ file: 'scripts/factory/contract/hooks.test.ts', name: 'a test', ms: 25_000, timeoutMs: 30_000, state: 'passed' })}\n`;
    const second: ContractTarget = {
      context: 'Contract: project 2',
      repo: 'owner/second',
      url: 'https://github.com/owner/second.git',
    };
    pass(true, [...targets, second]);
    expect(Object.keys(readTestTimes(root).projects).sort()).toEqual([
      'owner/second',
      `owner/${SECRET_NAME}`,
    ]);
    // The first project leaves the registry; the second takes its place.
    world.pulls = [pull({ headRefOid: OLD_HEAD })];
    world.mergedHead = OLD_HEAD;
    pass(true, [{ ...second, context: 'Contract: project 1' }]);
    expect(Object.keys(readTestTimes(root).projects)).toEqual(['owner/second']);
    expect(contractTimesLines(root)).toEqual([
      'Contract tests near their time limit (slowest of the last 20 runs over 60%): 1',
      'Contract: project 1: scripts/factory/contract/hooks.test.ts > a test: slowest 25 s, median 25 s of its 30 s limit (83%) in 2 of 2 runs',
    ]);
  });

  test('a record that cannot be written is said in one line, and the run is judged as before', () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.testOutput = `${TEST_TIME_PREFIX}${JSON.stringify({ file: 'scripts/factory/contract/hooks.test.ts', name: 'a test', ms: 25_000, timeoutMs: 30_000, state: 'passed' })}\n`;
    // A folder where the record goes: the rename fails.
    mkdirSync(join(root, CONTRACT_TIMES, 'x'), { recursive: true });
    const { lines } = pass();
    expect(
      lines.filter((one) => one.includes('test times cannot be kept')),
    ).toHaveLength(1);
    expect(
      readdirSync(root).filter((name) => name.startsWith(`${CONTRACT_TIMES}.`)),
    ).toEqual([]);
    expect(contractProblem(readContractState(root), HEAD)).toBeNull();
  });

  test('a log no test times can be read from is skipped with one line, and the run is judged as before', () => {
    switchOn();
    world.pulls = [pull()];
    const { lines } = pass();
    const logOf = (head: string) =>
      readContractState(root).heads[head]!.results['Contract: project 1']!.log!;
    expect(lines.filter((one) => one.includes('test times'))).toEqual([
      `contract-runs: main at cccccccc: Contract: project 1: no test times can be read from ${logOf(MAIN)}, so none are kept`,
      `contract-runs: pr:7 at aaaaaaaa: Contract: project 1: no test times can be read from ${logOf(HEAD)}, so none are kept`,
    ]);
    expect(existsSync(join(root, CONTRACT_TIMES))).toBe(false);
    expect(contractProblem(readContractState(root), HEAD)).toBeNull();
    // A run that never reached the tests has no times to read.
    world.pulls = [pull({ headRefOid: OLD_HEAD })];
    world.mergedHead = OLD_HEAD;
    world.installCode = 1;
    world.calls = [];
    const again = pass();
    expect(testRuns()).toEqual([]);
    expect(again.lines.filter((one) => one.includes('test times'))).toEqual([]);
  });

  test('a failed suite keeps the first test Vitest reported failing, for the contract notices', () => {
    switchOn();
    world.pulls = [pull()];
    world.testCode = 1;
    world.testOutput = [
      ' RUN  v4.1.9 /scratch/factory',
      ' ❯ |contract| scripts/factory/contract/hooks.test.ts (3 tests | 2 failed) 4ms',
      '',
      ' FAIL  |contract| scripts/factory/contract/hooks.test.ts > hooks > runs the hook',
      'AssertionError: expected 1 to be 2',
      ' FAIL  |contract| scripts/factory/contract/hooks.test.ts > hooks > runs it again',
    ].join('\n');
    pass();
    expect(
      readContractState(root).heads[HEAD]!.results['Contract: project 1'],
    ).toMatchObject({
      state: 'failed',
      reason: 'the contract tests failed',
      test: 'scripts/factory/contract/hooks.test.ts > hooks > runs the hook',
    });
  });

  test('the first failing test is a contract test file and a bounded, printable name, or nothing', () => {
    const fail = (rest: string) => ` FAIL  |contract| ${rest}`;
    // A file that failed to load is named alone, and colour codes go.
    expect(
      firstFailingTest(
        fail(
          'scripts/factory/contract/a.test.ts [ scripts/factory/contract/a.test.ts ]',
        ),
      ),
    ).toBe('scripts/factory/contract/a.test.ts');
    expect(
      firstFailingTest(
        '\x1b[31m FAIL  \x1b[39m|contract| scripts/factory/contract/c.test.ts > c',
      ),
    ).toBe('scripts/factory/contract/c.test.ts > c');
    // In colour, as Vitest prints with CI set, the project is a badge.
    expect(
      firstFailingTest(
        '\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m \x1b[30m\x1b[42m contract \x1b[49m\x1b[39m scripts/factory/contract/f.test.ts\x1b[2m > \x1b[22mreads the hook',
      ),
    ).toBe('scripts/factory/contract/f.test.ts > reads the hook');
    // Only a contract test file, never one outside it or with `..`.
    expect(firstFailingTest(fail('docs/x.test.ts > x'))).toBeUndefined();
    expect(
      firstFailingTest(fail('scripts/factory/contract/../../x.test.ts > x')),
    ).toBeUndefined();
    // A name with a control character is left out; a long one is cut.
    expect(
      firstFailingTest(fail('scripts/factory/contract/d.test.ts > d\u0007e')),
    ).toBe('scripts/factory/contract/d.test.ts');
    expect(
      firstFailingTest(
        fail(`scripts/factory/contract/e.test.ts > ${'n'.repeat(400)}`),
      ),
    ).toBe(`scripts/factory/contract/e.test.ts > ${'n'.repeat(157)}...`);
    expect(firstFailingTest('all passed')).toBeUndefined();
  });

  /** 30 samples in a row, each slice taking `slowdown` times its CPU time. */
  const paceOf = (slowdown: number) =>
    paceSummary(worstStretch(paced(slowdown)));
  const runLogs = () =>
    readdirSync(join(root, CONTRACT_RUNS_LOGS))
      .sort()
      .map((name) =>
        readFileSync(join(root, CONTRACT_RUNS_LOGS, name), 'utf8'),
      );

  const heldOffer = { role: 'backend-a', issue: '42', since: 0, urgent: false };
  test.each(['{', 'null', '[]', 'false', '{"bad":null}', '{"bad":[false]}'])(
    'invalid wait data %s cannot stop either lane or the next builder pass',
    (raw) => {
      const file = join(root, 'contract-builders.json');
      writeFileSync(file, raw);
      expect(builderWaitLine(root, root, new Date(0))).toBeNull();
      expect(builderWaits(root, root)).toEqual([]);
      suiteGate(root, () => new Date(0))!();
      saveWaits(root, root, [heldOffer], 0);
      expect(builderWaits(root, root)).toEqual([heldOffer]);
    },
  );

  test('malformed offers are dropped without losing a sibling or dispatching its work', () => {
    const sibling = join(root, 'other');
    writeFileSync(
      join(root, 'contract-builders.json'),
      JSON.stringify({
        [root]: [
          null,
          { ...heldOffer, issue: 'bad' },
          { ...heldOffer, role: 42 },
          { ...heldOffer, since: 'today' },
          { ...heldOffer, until: 'later' },
          { ...heldOffer, urgent: 'true' },
        ],
        [sibling]: [heldOffer],
      }),
    );
    expect(builderWaits(root, root)).toEqual([]);
    expect(retryDue(root, root, scratch, 0)).toBe(false);
    expect(retryDue(root, sibling, scratch, 0)).toBe(true);
    saveWaits(root, root, [{ ...heldOffer, issue: '43' }], 0);
    saveWaits(root, root, [], 0);
    expect(builderWaits(root, sibling)).toEqual([heldOffer]);
    expect(builderWaits(root, root)).toEqual([]);
  });

  test('handoff write failure after the suite preserves its result, success status and turn cleanup', () => {
    switchOn();
    markScratch();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.onTest = () => {
      saveWaits(root, root, [heldOffer], 0);
      mkdirSync(join(root, 'contract-builders.json.new'));
      return 0;
    };
    const attempt = pass();
    expect(attempt.lines.join(' ')).toContain(
      'could not record the builder handoff',
    );
    expect(testRuns()).toHaveLength(1);
    expect(contractProblem(readContractState(root), HEAD)).toBeNull();
    expect(
      statuses().some(
        (call) =>
          call.args.includes('state=success') &&
          call.args.includes('context=Contract runs'),
      ),
    ).toBe(true);
    expect(contractDue(scratch)).toBe(false);
    expect(existsSync(join(root, TURN_LOCK))).toBe(false);
    expect(existsSync(join(root, 'contract-start.lock'))).toBe(false);
  });

  test.each([true, false])(
    'a live refusal renews an expired launch window and retains age across slots (urgent %s)',
    (urgent) => {
      let now = 12 * 60_000 + 10_000;
      const clock = () => new Date(now);
      const offer = { ...heldOffer, urgent };
      const end = suiteGate(root, clock)!;
      saveWaits(root, root, [offer], now);
      end();
      expect(suiteGate(root, clock)).toBeNull();
      now += 90_000;
      const next = suiteGate(root, clock)!;
      try {
        saveWaits(
          root,
          root,
          [{ ...offer, role: 'backend-b', since: now }],
          now,
        );
        expect(builderWaits(root, root)).toEqual([
          { ...offer, role: 'backend-b' },
        ]);
        now = 17 * 60_000;
      } finally {
        next();
      }
      expect(builderWaits(root, root)[0]?.until).toBe(now + 90_000);
      expect(suiteGate(root, clock)).toBeNull();
      now += 90_000;
      suiteGate(root, clock)!();
    },
  );

  test('an abandoned priority request releases the queue after 16 minutes 30 seconds', () => {
    saveWaits(root, root, [{ ...heldOffer, urgent: true }], 0);
    expect(suiteGate(root, () => new Date(15 * 60_000))).toBeNull();
    suiteGate(root, () => new Date(16 * 60_000 + 30_000))!();
  });

  test('unreadable start markers fail closed and dead owners are reclaimable in both directions', () => {
    const suite = join(root, 'contract-start.lock');
    const marker = join(
      root,
      'contract-builder-' +
        createHash('sha256').update(root).digest('hex') +
        '.lock',
    );
    const stale = JSON.stringify({ pid: 2147483647, start: 'dead' });
    saveWaits(root, root, [heldOffer], 0);
    mkdirSync(suite);
    writeFileSync(join(suite, 'owner'), 'broken');
    expect(startGate(root)).toBeNull();
    expect(retryDue(root, root, scratch, 0)).toBe(false);
    writeFileSync(join(suite, 'owner'), stale);
    expect(retryDue(root, root, scratch, 0)).toBe(true);
    startGate(root)!();
    mkdirSync(marker);
    writeFileSync(join(marker, 'owner'), 'broken');
    expect(suiteGate(root, () => new Date(0))).toBeNull();
    writeFileSync(join(marker, 'owner'), stale);
    suiteGate(root, () => new Date(0))!();
    startGate(root)!();
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(suite)).toBe(false);
  });

  test('a held advisory reservation still makes the lane check the installation handoff', () => {
    switchOn();
    markScratch();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    const signal = reserveContract(scratch, 'pulls');
    const launch = startGate(root)!;
    try {
      const messages = pass().lines.join(' ');
      expect(messages).toContain('priority lock is busy or unreadable');
      expect(messages).toContain('yielding this turn');
      expect(testRuns()).toHaveLength(0);
      expect(contractDue(scratch)).toBe(true);
    } finally {
      launch();
      signal();
    }
    expect(pass().ok).toBe(true);
    expect(testRuns()).toHaveLength(1);
  });

  test('a suite yields to a launch already inside the shared start gate and retries on the next pass', () => {
    switchOn();
    markScratch();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    const first = startGate(root, join(root, 'first'))!;
    const release = startGate(root, join(root, 'second'))!;
    first();
    try {
      expect(pass().lines.join(' ')).toContain('yielding this turn');
      expect(testRuns()).toHaveLength(0);
      expect(contractDue(scratch)).toBe(false);
    } finally {
      release();
    }
    expect(pass().ok).toBe(true);
    expect(testRuns()).toHaveLength(1);
  });

  test.each(['held', 'unreadable'])(
    'a %s priority signal cannot end a lane pass or bypass its suite',
    (kind) => {
      switchOn();
      markScratch();
      world.baseUnlisted = true;
      world.pulls = [pull()];
      const release =
        kind === 'held' ? reserveContract(scratch, 'pulls') : undefined;
      if (!release) {
        const folder = join(scratch, 'contract-priority-pulls.lock');
        mkdirSync(folder);
        writeFileSync(join(folder, 'owner'), 'broken');
      }
      try {
        const warnings: string[] = [];
        const ok = lockedPass(
          root,
          () => {
            const attempt = pass();
            warnings.push(...attempt.lines);
            return attempt.ok;
          },
          (line) => warnings.push(line),
        );
        expect(ok).toBe(true);
        expect(warnings.join('\n')).toContain(
          'priority lock is busy or unreadable',
        );
        expect(warnings.join('\n')).not.toContain('pass is still running');
        expect(testRuns()).toHaveLength(1);
        expect(
          readContractState(root).heads[HEAD]!.results['Contract: project 1']
            ?.state,
        ).toBe('passed');
        expect(contractDue(scratch)).toBe(kind === 'held');
        const session = join(scratch, 'session-test');
        mkdirSync(session, { mode: 0o700 });
        mkdirSync(join(session, '.git'));
        writeFileSync(join(session, '.factory-session'), 'session-test');
        expect(contractDue(session)).toBe(kind === 'held');
        rmSync(join(session, '.factory-session'));
        symlinkSync(
          join(scratch, 'missing'),
          join(session, '.factory-session'),
        );
        expect(contractDue(session)).toBe(false);
      } finally {
        release?.();
      }
    },
  );

  test('a lock failure inside a pass escapes and the lane is free again', () => {
    const failed = new LockBusyError('inner lock');
    expect(() =>
      lockedPass(
        root,
        () => {
          throw failed;
        },
        () => {},
      ),
    ).toThrow(failed);
    expect(
      lockedPass(
        root,
        () => false,
        () => {},
      ),
    ).toBe(false);
  });

  test.each(['during', 'recent', 'none', 'absent'] as const)(
    'app publication in a separate installation home: %s',
    (update) => {
      switchOn();
      world.installation = join(root, 'installation');
      mkdirSync(world.installation);
      const app = join(world.installation, 'app');
      symlinkSync('old', join(root, 'app'));
      if (update !== 'absent') {
        symlinkSync('release', app);
        const published = lstatSync(app).ctimeMs;
        const minutes = { during: -1, recent: 5, none: 11 }[update];
        world.now = new Date(published + minutes * 60000).toISOString();
      }
      pass();
      expect(readContractState(root).runs![0]!.update).toBe(
        update === 'absent' ? undefined : update,
      );
    },
  );

  test.each(['{"ms":10000}', '{"start":', 'null'])(
    'legacy or broken clocks preserve suite readings and the private log: %s',
    (record) => {
      switchOn();
      world.testOutput = TEST_TIME_PREFIX + record + '\n';
      world.pace = paced(5);
      pass();
      expect(readContractState(root).runs![0]).toMatchObject({
        slowest: 5,
        starved: true,
      });
      expect(runLogs().join('')).toContain('host readings: ');
    },
  );

  test('a stall between timed tests is recorded separately from starvation during a passing test', () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.approved = () => true;
    const samples = paced(1);
    for (const sample of samples.slice(12)) sample.at += 60_000;
    world.pace = samples;
    world.testOutput =
      TEST_TIME_PREFIX +
      JSON.stringify({
        file: 'scripts/factory/contract/hooks.test.ts',
        name: 'quiet',
        ms: 15000,
        start: samples[0]!.at,
        timeoutMs: 30000,
        state: 'passed',
      }) +
      '\n';
    pass();
    expect(readContractState(root).runs![0]).toMatchObject({
      slowest: 1,
      starved: false,
      state: 'passed',
      host: { samples: 30 },
    });
  });

  test('a passing suite counts a starved test at low load without a retry', () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.approved = () => true;
    world.pace = paced(5);
    world.testOutput =
      TEST_TIME_PREFIX +
      JSON.stringify({
        file: 'scripts/factory/contract/hooks.test.ts',
        name: 'slow',
        ms: 26000,
        start: world.pace[0]!.at,
        timeoutMs: 30000,
        state: 'passed',
      }) +
      '\n';
    pass();
    const history = readContractState(root);
    expect(history.runs).toHaveLength(1);
    expect(history.runs![0]).toMatchObject({
      state: 'passed',
      starved: true,
      slowest: 5,
    });
    history.runs![0]!.load1 = 12;
    writeFileSync(join(root, stateFile('pulls')), JSON.stringify(history));
    expect(contractWaitLine(root, new Date(history.runs![0]!.start))).toContain(
      '1 of 1 starved at any load',
    );
  });

  test('an approved head reserves the host, records slow retries and clears its wait after a pass', () => {
    markScratch();
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.approved = () => true;
    world.pace = paced(5);
    world.onTest = () => {
      expect(contractDue(scratch)).toBe(true);
      return 1;
    };
    pass();
    expect(contractDue(scratch)).toBe(false);
    const first = readContractState(root).runs![0]!;
    expect(first).toMatchObject({
      head: HEAD,
      start: '2026-12-23T11:00:00.000Z',
      end: '2026-12-23T11:00:00.000Z',
      load1: expect.any(Number),
      slowest: 5,
      starved: true,
      state: 'failed',
    });
    expect(first.rerunOf).toBeUndefined();
    world.now = '2026-12-23T11:09:00Z';
    expect(contractWaitLine(root, new Date(world.now))).toContain(
      'pr:7 for 9 min',
    );
    world.onTest = () => 0;
    world.pace = paced(1);
    pass();
    expect(readContractState(root).runs?.[1]).toMatchObject({
      rerunOf: first.log,
      rerunKind: 'starved',
      slowest: 1,
      starved: false,
      state: 'passed',
    });
    expect(contractWaitLine(root, new Date(world.now))).toContain(
      'none waiting; 1 starvation rerun',
    );
    const history = readContractState(root);
    for (const run of history.runs!) run.load1 = 12;
    writeFileSync(join(root, stateFile('pulls')), JSON.stringify(history));
    expect(contractWaitLine(root, new Date(world.now))).toContain(
      '1 of 2 starved at any load',
    );
    writeFileSync(
      join(root, stateFile('pulls')),
      JSON.stringify({
        ...history,
        runs: [
          ...history.runs!,
          { start: world.now, load1: 25 },
          { start: world.now, slowest: 5 },
        ],
      }),
    );
    expect(contractWaitLine(root, new Date(world.now))).toContain(
      '1 of 2 starved at any load',
    );
  });

  test(`a suite that fails while the host starved it is not judged: it runs again, ${STARVED_RERUNS} times at most, and is then judged with the starving in its reason`, () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.testCode = 1;
    world.testOutput =
      ' FAIL  |contract| scripts/factory/contract/hooks.test.ts > hooks > times out';
    // The host ran work at a fifth of its speed throughout.
    world.pace = paced(5);
    expect(paceOf(5)).toMatch(
      /^host pace: the slowest \d+ s ran work 5\.0x slower than an idle core, from 11:00:00Z \(starved\)$/,
    );
    for (let run = 1; run <= STARVED_RERUNS; run += 1) {
      const { lines } = pass();
      expect(testRuns()).toHaveLength(run);
      const again = lines.filter((line) => line.includes(' runs again, '));
      expect(again).toHaveLength(1);
      expect(
        again[0]!.startsWith(
          `contract-runs: pr:7 at aaaaaaaa: Contract: project 1 runs again, its tests failed while the host starved them (${paceOf(5)}; aaaaaaaaaaaa-p1-`,
        ),
      ).toBe(true);
      expect(again[0]).toMatch(/-p1-[0-9a-f]{6}\.log\)$/);
      // Pending, as a head still running: never a failure.
      expect(statuses().map((call) => call.args.join(' '))).not.toContainEqual(
        expect.stringContaining('state=failure'),
      );
      expect(contractProblem(readContractState(root), HEAD)).toEqual({
        problem: 'the contract runs are still running on aaaaaaaa',
        awaiting: true,
      });
    }
    const logs = runLogs();
    expect(logs).toHaveLength(STARVED_RERUNS);
    for (const log of logs) {
      expect(log).toContain(`${paceOf(5)}\n`);
      expect(log).toContain(
        'result: failed, the contract tests failed while the host starved them\n',
      );
    }

    pass();
    expect(testRuns()).toHaveLength(STARVED_RERUNS + 1);
    expect(statuses().map((call) => call.args.join(' '))).toContain(
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=failure -f context=Contract: project 1 -f description=failed`,
    );
    const result =
      readContractState(root).heads[HEAD]!.results['Contract: project 1'];
    expect(result).toMatchObject({
      state: 'failed',
      reason: `the contract tests failed while the host starved them, in ${STARVED_RERUNS + 1} runs`,
      // The judged run keeps its first failing test too.
      test: 'scripts/factory/contract/hooks.test.ts > hooks > times out',
    });
    expect(result!.log).toMatch(/^aaaaaaaaaaaa-p1-[0-9a-f]{6}\.log$/);
    world.calls = [];
    pass();
    expect(testRuns()).toEqual([]);
  });

  test.each([false, true])(
    'pending checks on main and pulls recover after a pressure hold (after installs: %s)',
    (afterInstall) => {
      switchOn();
      world.pulls = [pull()];
      const reader = vi.mocked(hostReadings);
      const normal = { cpu: 0, memory: 50, free: 50 };
      if (afterInstall) reader.mockReturnValueOnce(normal);
      reader.mockReturnValue({ ...normal, pressure: 'critical' });
      try {
        pass();
        expect(testRuns()).toEqual([]);
        expect(world.calls.some(({ command }) => command === 'pnpm')).toBe(
          afterInstall,
        );
        expect(readContractState(root).runs ?? []).toEqual([]);
        for (const head of [MAIN, HEAD]) {
          expect(readContractState(root).heads[head]?.results ?? {}).toEqual(
            {},
          );
        }
        expect(
          statuses()
            .map((call) => call.args.join(' '))
            .join(' '),
        ).not.toContain('state=failure');
      } finally {
        reader.mockReturnValue(normal);
      }
      pass();
      expect(testRuns()).toHaveLength(2);
    },
  );

  test('critical pressure and slow launches rerun a failed suite at 2.3x and keep process names private', () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.testCode = 1;
    const samples = paced(2.3);
    const at = samples[0]!.at;
    samples[0]!.starts = { git: { at, ms: 5108.6 }, true: { at, ms: 1961.1 } };
    samples[0]!.counters = { pressure: 'normal', swapOut: 0 };
    samples[1]!.counters = { pressure: 'warning', swapOut: 0 };
    samples[2]!.counters = { pressure: 'critical', swapOut: 61086990336 };
    samples[2]!.footprints = [
      { name: 'example-daemon', system: true, bytes: 12345678, pid: 42 },
    ];
    samples[2]!.residents = [
      { name: 'example-worker', count: 4, rssKiB: 1024 },
    ];
    world.pace = samples;
    const retry = pass().lines.join(' ');
    expect(retry).toContain('critical memory pressure');
    expect(retry).toContain('61086990336 bytes swapped out');
    expect(readContractState(root).runs![0]).toMatchObject({
      starved: true,
      slowest: 2.3,
    });
    expect(runLogs().join('')).toContain('example-daemon');
    expect(JSON.stringify(readContractState(root))).not.toContain(
      'example-daemon',
    );
    expect(JSON.stringify(statuses())).not.toContain('example-daemon');
    expect(runLogs().join('')).toContain('example-worker');
    expect(JSON.stringify(readContractState(root))).not.toContain(
      'example-worker',
    );
    pass();
    pass();
    const attempts = readContractState(root).runs!;
    expect(attempts[1]).toMatchObject({
      rerunOf: attempts[0]!.log,
      rerunKind: 'starved',
    });
    expect(JSON.stringify(statuses())).not.toContain('example-worker');
    expect(testRuns()).toHaveLength(STARVED_RERUNS + 1);
    expect(
      readContractState(root).heads[HEAD]!.results['Contract: project 1']!
        .reason,
    ).toContain('critical memory pressure');
  });

  test('normal pressure with slow launches still judges a test failure immediately', () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.testCode = 1;
    world.pace = paced(2);
    const first = world.pace[0]!;
    first.counters = { pressure: 'normal', swapOut: 0 };
    first.starts = {
      git: { at: first.at, ms: 1543 },
      true: { at: first.at, ms: 1071.2 },
    };
    pass();
    expect(
      readContractState(root).heads[HEAD]!.results['Contract: project 1'],
    ).toMatchObject({ state: 'failed', reason: 'the contract tests failed' });
  });

  test('a suite that fails on a host that ran it at its own pace, or only twice as slow, is judged at once', () => {
    for (const slowdown of [1, 2]) {
      root = testTempDir('contract-runs-');
      scratch = join(root, 'scratch');
      mkdirSync(scratch);
      world = { pulls: [pull()], files: {}, calls: [], testCode: 1 };
      world.baseUnlisted = true;
      world.pace = paced(slowdown);
      switchOn();
      pass();
      expect(testRuns()).toHaveLength(1);
      expect(
        readContractState(root).heads[HEAD]!.results['Contract: project 1'],
      ).toMatchObject({
        state: 'failed',
        reason: 'the contract tests failed',
      });
      expect(paceOf(slowdown)).toMatch(
        new RegExp(
          `^host pace: the slowest \\d+ s ran work ${slowdown}\\.0x slower than an idle core, from 11:00:00Z$`,
        ),
      );
      expect(runLogs()[0]).toContain(`${paceOf(slowdown)}\n`);
    }
  });

  test('a starved suite that also fails to typecheck is judged at once, since it fails wherever it runs', () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.testCode = 1;
    world.typeCode = 2;
    world.pace = paced(5);
    pass();
    expect(testRuns()).toHaveLength(1);
    expect(
      readContractState(root).heads[HEAD]!.results['Contract: project 1'],
    ).toMatchObject({ state: 'failed', reason: 'the contract tests failed' });
  });

  test('a suite the host starved but which passed, passes; one it did not measure is judged as before', () => {
    switchOn();
    world.baseUnlisted = true;
    world.pulls = [pull()];
    world.pace = paced(5);
    pass();
    expect(
      readContractState(root).heads[HEAD]!.results['Contract: project 1'],
    ).toMatchObject({ state: 'passed' });

    world.pulls = [pull({ headRefOid: OLD_HEAD })];
    world.mergedHead = OLD_HEAD;
    world.testCode = 1;
    world.pace = [];
    pass();
    expect(
      readContractState(root).heads[OLD_HEAD]!.results['Contract: project 1'],
    ).toMatchObject({
      state: 'failed',
      reason: 'the contract tests failed',
    });
    expect(runLogs().join('')).toContain('host pace: not measured\n');
  });

  describe("a starved queue draft and the merge queue's check timeout", () => {
    const MINUTE = 60_000;
    const OPENED = Date.parse('2026-12-23T10:00:00Z');
    /** Drafts 30, 31, ... opened a minute apart, each holding one pull request. */
    const drafts = (count: number) =>
      Array.from({ length: count }, (_, index) => [
        pull({
          number: 30 + index,
          headRefOid: sha(String(index + 1)),
          headRefName: `mergify/merge-queue/d${index}`,
          isDraft: true,
          author: BOT,
          title: DRAFT_TITLE(7 + index),
          createdAt: new Date(OPENED + index * MINUTE).toISOString(),
          // The last opened is the last updated: updatedAt order would run
          // the back of the queue first.
          updatedAt: new Date(OPENED + (10 + index) * MINUTE).toISOString(),
        }),
        pull({ number: 7 + index, headRefOid: sha(String(index + 5)) }),
      ]).flat();
    const deadlineOf = (draft: number) =>
      OPENED + (draft - 30) * MINUTE + QUEUE_CHECKS_TIMEOUT_MS;
    let clock = 0;
    /** Every test run, by draft, with when it started and ended by the clock. */
    let runs: { draft: number; from: number; to: number }[] = [];
    /** When each draft's `Contract runs` failure was posted, by the clock. */
    let judgedAt: Map<number, number>;
    /** Every run takes `runMs` on the clock; `code` says how it ends. */
    const host = (
      runMs: number,
      code: (draft: number, run: number) => number,
    ) => {
      clock = OPENED + 3 * MINUTE;
      runs = [];
      judgedAt = new Map();
      world.headOf = (ref) => sha(String(Number(/\d+/.exec(ref)![0]) - 29));
      world.pace = paced(5);
      world.onTest = (ref) => {
        const draft = Number(/refs\/pull\/(\d+)\/head/.exec(ref)![1]);
        runs.push({ draft, from: clock, to: clock + runMs });
        clock += runMs;
        return code(draft, runs.filter((one) => one.draft === draft).length);
      };
    };
    const timed: Runner = (command, args, options) => {
      const head = args
        .map((arg) => /\/statuses\/([0-9a-f]{40})$/.exec(arg)?.[1])
        .find(Boolean);
      if (
        head &&
        args.includes('state=failure') &&
        args.includes(`context=Contract runs`)
      )
        judgedAt.set(29 + parseInt(head[0]!, 16), clock);
      return run(command, args, options);
    };
    const queuePass = (turnWaitMs?: number, against = targets) => {
      const lines: string[] = [];
      contractRuns({
        run: timed,
        root,
        scratch,
        repo: REPO,
        base: 'main',
        url: `https://github.com/${REPO}.git`,
        targets: against,
        write: true,
        now: () => new Date(clock),
        sleep: (ms) => {
          clock += ms;
        },
        out: (line) => lines.push(line),
        buildEnv: (dir) => contractBuildEnv(dir, scratch, { PATH: '/bin' }),
        pace: () => () => world.pace ?? [],
        lane: 'queue',
        ...(turnWaitMs === undefined ? {} : { turnWaitMs }),
      });
      return lines;
    };
    /** A tick a minute, as the job runs, until every draft has a result. */
    const ticks = (count: number, against = targets) => {
      const lines: string[] = [];
      for (let tick = 0; tick < 20; tick += 1) {
        lines.push(...queuePass(undefined, against));
        clock += MINUTE;
        const state = readContractState(root, 'queue');
        if (
          Array.from(
            { length: count },
            (_, index) => state.heads[sha(String(index + 1))],
          ).every((record) => record && recordComplete(record))
        )
          return lines;
      }
      throw new Error('the drafts never all got a result');
    };
    const resultOf = (draft: number) =>
      readContractState(root, 'queue').heads[sha(String(draft - 29))]!.results[
        'Contract: project 1'
      ];

    test("the check timeout is the merge queue's own, for every queue rule", () => {
      const mergify = parse(
        readFileSync(
          join(import.meta.dirname, '../../../.mergify.yml'),
          'utf8',
        ),
      ) as { queue_rules: { name: string; checks_timeout?: string }[] };
      expect(mergify.queue_rules.length).toBeGreaterThan(0);
      for (const rule of mergify.queue_rules)
        expect([rule.name, rule.checks_timeout]).toEqual([
          rule.name,
          `${QUEUE_CHECKS_TIMEOUT_MS / MINUTE} min`,
        ]);
    });

    test('a rerun fits only while it ends in time, and leaves each draft behind it in time that would be without it', () => {
      const now = OPENED;
      const due = (minutes: number, runsOwed: number) => ({
        deadline: now + minutes * MINUTE + QUEUE_TIMEOUT_MARGIN_MS,
        runsOwed,
      });
      // Alone: the rerun ends 10 minutes before the margin.
      expect(rerunSlack(now, 10 * MINUTE, [due(20, 1)])).toBe(10 * MINUTE);
      // Its other owed runs count too.
      expect(rerunSlack(now, 10 * MINUTE, [due(20, 3)])).toBe(-10 * MINUTE);
      // A draft behind, in time without the rerun, must stay in time.
      expect(rerunSlack(now, 10 * MINUTE, [due(60, 1), due(25, 1)])).toBe(
        5 * MINUTE,
      );
      expect(rerunSlack(now, 10 * MINUTE, [due(60, 1), due(15, 1)])).toBe(
        -5 * MINUTE,
      );
      // One that misses its timeout even without the rerun does not stop it.
      expect(rerunSlack(now, 10 * MINUTE, [due(60, 1), due(5, 1)])).toBe(
        50 * MINUTE,
      );
      // A draft behind owing nothing costs nothing and is not held to its timeout.
      expect(rerunSlack(now, 10 * MINUTE, [due(60, 1), due(5, 0)])).toBe(
        50 * MINUTE,
      );
    });

    test('three drafts the host starves on every run: each run ends before its draft times out, and each draft is judged before it does', () => {
      switchOn();
      world.pulls = drafts(3);
      host(12 * MINUTE, () => 1);
      const lines = ticks(3);
      // In queue order, the front draft's rerun at once, and no rerun that
      // would push a draft behind past its timeout.
      expect(runs.map(({ draft }) => draft)).toEqual([30, 30, 31, 32]);
      for (const { draft, to } of runs)
        expect(to).toBeLessThanOrEqual(
          deadlineOf(draft) - QUEUE_TIMEOUT_MARGIN_MS,
        );
      for (const draft of [30, 31, 32]) {
        expect(judgedAt.get(draft)).toBeLessThan(deadlineOf(draft));
        expect(resultOf(draft)).toMatchObject({ state: 'failed' });
      }
      expect(resultOf(30)!.reason).toBe(
        "the contract tests failed while the host starved them, in 2 runs, with no time left for another before the merge queue's check timeout",
      );
      expect(resultOf(31)!.reason).toBe(
        "the contract tests failed while the host starved them, in 1 run, with no time left for another before the merge queue's check timeout",
      );
      // The judged run keeps its log.
      expect(resultOf(32)!.log).toMatch(/^333333333333-p1-[0-9a-f]{6}\.log$/);
      expect(
        lines.filter((line) => line.includes(' runs again, ')),
      ).toHaveLength(1);
    });

    test('a front draft the host starves once runs again at once and passes before the drafts behind it run', () => {
      switchOn();
      world.pulls = drafts(2);
      host(6 * MINUTE, (draft, run) => (draft === 30 && run === 1 ? 1 : 0));
      ticks(2);
      expect(runs.map(({ draft }) => draft)).toEqual([30, 30, 31]);
      for (const { draft, to } of runs)
        expect(to).toBeLessThanOrEqual(
          deadlineOf(draft) - QUEUE_TIMEOUT_MARGIN_MS,
        );
      expect(resultOf(30)).toMatchObject({ state: 'passed' });
      expect(resultOf(31)).toMatchObject({ state: 'passed' });
      expect(judgedAt.size).toBe(0);
    });

    test('with time to spare, a starved draft still runs at most STARVED_RERUNS more times', () => {
      switchOn();
      world.pulls = drafts(1);
      host(2 * MINUTE, () => 1);
      ticks(1);
      expect(runs).toHaveLength(STARVED_RERUNS + 1);
      expect(resultOf(30)!.reason).toBe(
        `the contract tests failed while the host starved them, in ${STARVED_RERUNS + 1} runs`,
      );
    });

    /** The lane's state with draft 30's head planned at `at`, maybe after a starved run. */
    const planned = (at: number, lastStarved?: { ms: unknown }) => {
      const context = 'Contract: project 1';
      writeFileSync(
        join(root, stateFile('queue')),
        JSON.stringify({
          version: 1,
          heads: {
            [sha('1')]: {
              subject: 'queue:30',
              pairs: batchPlan(
                [{ number: 7, body: '', isCrossRepository: false }],
                targets,
              ).pairs,
              contexts: [context],
              results: {},
              ...(lastStarved
                ? {
                    starved: { [context]: 1 },
                    lastStarved: {
                      [context]: {
                        result: { state: 'failed', at: '', log: 'starved.log' },
                        ...lastStarved,
                      },
                    },
                  }
                : {}),
              at: new Date(at).toISOString(),
            },
          },
        }),
      );
    };

    test("a draft with a failed suite runs none of its other projects' suites, so its Contract runs failure comes before its timeout", () => {
      switchOn();
      world.pulls = drafts(1);
      host(10 * MINUTE, () => 1);
      const two: ContractTarget[] = [
        ...targets,
        {
          context: 'Contract: project 2',
          repo: 'owner/other-project',
          url: 'https://github.com/owner/other-project.git',
        },
      ];
      // The first starved run ends 8 minutes before the timeout: no rerun of
      // it and a first run of the other project fit.
      clock = deadlineOf(30) - 18 * MINUTE;
      queuePass(undefined, two);
      expect(runs).toHaveLength(1);
      expect(judgedAt.get(30)).toBe(deadlineOf(30) - 8 * MINUTE);
      expect(resultOf(30)).toMatchObject({ state: 'failed' });
      const record = readContractState(root, 'queue').heads[sha('1')]!;
      expect(record.results['Contract: project 2']).toBeUndefined();
      expect(
        contractProblem(readContractState(root, 'queue'), sha('1')),
      ).toEqual({
        problem: 'Contract: project 1 failed on 11111111',
        awaiting: false,
      });
      // Nor does a later pass run it.
      clock += MINUTE;
      queuePass(undefined, two);
      expect(runs).toHaveLength(1);
    });

    test('an at-once rerun is not stopped by the pass budget, which its slack already bounds', () => {
      switchOn();
      world.pulls = drafts(1);
      host(11 * MINUTE, () => 1);
      clock = OPENED + MINUTE;
      const lines = queuePass();
      // The third run starts 22 minutes into the pass.
      expect(runs.map(({ from }) => (from - OPENED) / MINUTE)).toEqual([
        1, 12, 23,
      ]);
      expect(lines).not.toContain(
        'contract-runs: the pass is out of time; the next one goes on',
      );
      expect(resultOf(30)!.reason).toBe(
        `the contract tests failed while the host starved them, in ${STARVED_RERUNS + 1} runs`,
      );
    });

    test('a draft Mergify closed or rebuilt since the list was read does not run again, and is not judged', () => {
      for (const now of [`closed ${sha('1')}`, `open ${sha('9')}`]) {
        root = testTempDir('contract-runs-');
        scratch = join(root, 'scratch');
        mkdirSync(scratch);
        world = { pulls: drafts(1), files: {}, calls: [], testCode: 0 };
        switchOn();
        host(10 * MINUTE, () => 1);
        world.pullNow = { 30: now };
        const lines = queuePass();
        expect(runs).toHaveLength(1);
        expect(resultOf(30)).toBeUndefined();
        expect(lines).toContain(
          'contract-runs: queue:30 at 11111111: no longer open at this head, so Contract: project 1 does not run again',
        );
        // Read with the turn still held, so no pulls run gets in meanwhile.
        expect(world.turnHeldAtRead).toEqual([true]);
      }
      // Still open at its head: it runs again.
      world.pullNow = { 30: `open ${sha('1')}` };
      runs = [];
      clock += MINUTE;
      queuePass();
      expect(runs.length).toBeGreaterThan(0);
    });

    test('a draft GitHub gives no opening time for times out from when the lane first planned its head', () => {
      switchOn();
      world.pulls = drafts(1).map((one) =>
        one.number === 30 ? { ...one, createdAt: '' } : one,
      );
      host(12 * MINUTE, () => 1);
      // Planned 50 minutes before the run: its timeout is 10 minutes after.
      planned(clock - 50 * MINUTE);
      queuePass();
      expect(runs).toHaveLength(1);
      expect(resultOf(30)!.reason).toBe(
        "the contract tests failed while the host starved them, in 1 run, with no time left for another before the merge queue's check timeout",
      );

      // Planned now: a full timeout ahead, so it runs again.
      root = testTempDir('contract-runs-');
      scratch = join(root, 'scratch');
      mkdirSync(scratch);
      world.calls = [];
      switchOn();
      host(12 * MINUTE, () => 1);
      queuePass();
      expect(runs).toHaveLength(STARVED_RERUNS + 1);
    });

    test('a draft behind that runs nothing more, held, unread or already failed, does not stop a rerun', () => {
      // Draft 31 opened so early that, if it still owed a run, it would leave
      // the front draft no rerun.
      const early = (one: OpenPull) =>
        one.number === 31
          ? { ...one, createdAt: new Date(OPENED - 25 * MINUTE).toISOString() }
          : one;
      for (const behind of [
        'held',
        'unread',
        'failed',
        'owing',
        'released',
      ] as const) {
        root = testTempDir('contract-runs-');
        scratch = join(root, 'scratch');
        mkdirSync(scratch);
        world = { pulls: [], files: {}, calls: [], testCode: 0 };
        switchOn();
        world.pulls = drafts(2)
          .map(early)
          // Held: it holds a fork's pull request nobody released.
          .map((one) =>
            behind === 'held' && one.number === 8
              ? { ...one, isCrossRepository: true }
              : one,
          )
          // Unread: its pull request is outside the list, and GitHub cannot
          // say what it is now.
          .filter((one) => behind !== 'unread' || one.number !== 8);
        if (behind === 'unread') world.memberViewDown = true;
        // Released: held in an earlier pass, so its record is the one `hold`
        // left, and no longer held now; it owes its run.
        if (behind === 'released')
          writeFileSync(
            join(root, stateFile('queue')),
            JSON.stringify({
              version: 1,
              heads: {
                [sha('2')]: {
                  subject: 'queue:31',
                  pairs: 'held',
                  contexts: [],
                  results: {},
                  held: 'fork #8: not released',
                  at: new Date(OPENED).toISOString(),
                },
              },
            }),
          );
        if (behind === 'failed')
          writeFileSync(
            join(root, stateFile('queue')),
            JSON.stringify({
              version: 1,
              heads: {
                [sha('2')]: {
                  subject: 'queue:31',
                  pairs: batchPlan(
                    [{ number: 8, body: '', isCrossRepository: false }],
                    targets,
                  ).pairs,
                  contexts: ['Contract: project 1'],
                  results: {
                    'Contract: project 1': { state: 'failed', at: '' },
                  },
                  at: new Date(OPENED).toISOString(),
                },
              },
            }),
          );
        host(12 * MINUTE, () => 1);
        queuePass();
        expect([behind, runs.map(({ draft }) => draft)]).toEqual([
          behind,
          // The control: one that still owes its run stops the rerun, and
          // then runs it.
          behind === 'owing' || behind === 'released' ? [30, 31] : [30, 30, 30],
        ]);
      }
    });

    test('a starved run whose length the state does not hold as a number runs again as before', () => {
      switchOn();
      world.pulls = drafts(1);
      host(MINUTE, () => 0);
      planned(OPENED, { ms: 'x' });
      queuePass();
      expect(runs).toHaveLength(1);
      expect(resultOf(30)).toMatchObject({ state: 'passed' });
    });

    test('the queue waits once through warning and critical pressure and starts when the reading disappears', () => {
      switchOn();
      world.pulls = drafts(1);
      host(MINUTE, () => 0);
      const reading = { cpu: 0, memory: 50, free: 50 };
      vi.mocked(hostReadings)
        .mockReturnValueOnce({ ...reading, pressure: 'warning' })
        .mockReturnValueOnce({ ...reading, pressure: 'critical' });
      const start = clock;
      expect(
        queuePass().filter((line) => line.includes('memory pressure')),
      ).toHaveLength(1);
      expect(runs[0]!.from).toBe(start + 10000);
    });

    test('a first run has a two minute cap even with ample queue time', () => {
      switchOn();
      world.pulls = drafts(1);
      host(MINUTE, () => 0);
      const start = clock;
      for (let poll = 0; poll <= 24; poll++)
        vi.mocked(hostReadings).mockReturnValueOnce({
          cpu: 0,
          memory: 50,
          free: 50,
          pressure: 'warning',
        });
      queuePass();
      expect(clock).toBe(start + 2 * MINUTE);
      expect(runs).toEqual([]);
      expect(resultOf(30)).toMatchObject({
        state: 'failed',
        reason: expect.stringContaining('memory pressure'),
      });
    });

    test('checkout and test startup share one cap even when the probe itself stalls', () => {
      switchOn();
      world.pulls = drafts(1);
      host(MINUTE, () => 0);
      const normal = { cpu: 0, memory: 50, free: 50 };
      const reader = vi.mocked(hostReadings);
      const start = clock;
      reader
        .mockImplementationOnce(() => {
          clock += 3000;
          return { ...normal, pressure: 'warning' };
        })
        .mockReturnValueOnce(normal)
        .mockReturnValue({ ...normal, pressure: 'critical' });
      try {
        const lines = queuePass();
        expect(
          lines.filter((line) => line.includes('waiting up to two minutes')),
        ).toHaveLength(1);
        expect(clock).toBe(start + 2 * MINUTE);
        expect(world.calls.some((call) => call.args.includes('install'))).toBe(
          true,
        );
        expect(runs).toEqual([]);
        expect(readContractState(root, 'queue').runs ?? []).toEqual([]);
        expect(resultOf(30)?.state).toBe('failed');
      } finally {
        reader.mockReturnValue(normal);
      }
    });

    test('the draft behind caps the front pressure wait', () => {
      switchOn();
      world.pulls = drafts(2);
      host(5 * MINUTE, () => 0);
      clock = deadlineOf(31) - QUEUE_TIMEOUT_MARGIN_MS - 10 * MINUTE - 2000;
      const start = clock;
      const reading = { cpu: 0, memory: 50, free: 50, pressure: 'warning' };
      vi.mocked(hostReadings)
        .mockReturnValueOnce(reading)
        .mockReturnValueOnce(reading);
      queuePass();
      expect(judgedAt.get(30)).toBe(start + 2000);
      expect(runs.map((run) => run.draft)).toEqual([31]);
      expect(runs[0]!.to).toBeLessThan(
        deadlineOf(31) - QUEUE_TIMEOUT_MARGIN_MS,
      );
    });

    test('persistent pressure consumes only the remaining queue slack and posts a failure', () => {
      switchOn();
      world.pulls = drafts(1);
      host(10 * MINUTE, () => 1);
      planned(OPENED, { ms: 10 * MINUTE });
      clock = deadlineOf(30) - QUEUE_TIMEOUT_MARGIN_MS - 10 * MINUTE - 2000;
      const start = clock;
      const reader = vi.mocked(hostReadings);
      reader.mockReturnValue({
        cpu: 0,
        memory: 50,
        free: 50,
        pressure: 'critical',
      });
      try {
        queuePass();
        expect(clock).toBe(start + 2000);
        expect(runs).toEqual([]);
        expect(judgedAt.get(30)).toBeLessThan(deadlineOf(30));
        expect(resultOf(30)!.reason).toContain('memory pressure');
      } finally {
        reader.mockReturnValue({ cpu: 0, memory: 50, free: 50 });
      }
    });

    test('a rerun waits for its turn no longer than the time it has left, then is judged on its starved run', () => {
      switchOn();
      world.pulls = drafts(1);
      host(10 * MINUTE, () => 1);
      const context = 'Contract: project 1';
      planned(OPENED, { ms: 10 * MINUTE });
      // Two seconds left once the rerun and the margin are kept free.
      clock = deadlineOf(30) - QUEUE_TIMEOUT_MARGIN_MS - 10 * MINUTE - 2_000;
      const release = takeLock(join(root, TURN_LOCK), {
        self: { pid: process.pid, start: '' },
      });
      const started = Date.now();
      // The default wait for the turn is half an hour.
      const lines = queuePass();
      release();
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(runs).toEqual([]);
      expect(resultOf(30)).toMatchObject({
        state: 'failed',
        log: 'starved.log',
        reason:
          "the contract tests failed while the host starved them, in 1 run, with no time left for another before the merge queue's check timeout",
      });
      expect(lines).toContain(
        `contract-runs: queue:30 at 11111111: ${context} failed, ${resultOf(30)!.reason}`,
      );
    }, 30_000);
  });

  test('a head that changes only documentation runs nothing and passes', () => {
    switchOn();
    world.pulls = [pull()];
    world.files[7] = ['CONTRIBUTING.md', 'docs/notes/x.md'];
    pass();
    // The base branch only.
    expect(testRuns()).toHaveLength(1);
    expect(statuses().map((call) => call.args.join(' '))).toContain(
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=success -f context=Contract: project 1 -f description=not affected`,
    );
    expect(contractProblem(readContractState(root), HEAD)).toBeNull();
  });

  test("a fork's head runs nothing until G6 approved that exact head and the lead released it; until then its status is pending", () => {
    switchOn();
    world.pulls = [pull({ isCrossRepository: true })];
    const approve = {
      user: { login: FACTORY.reviewerLogin },
      body: `g6-approved ${HEAD}`,
    };
    const release = (head: string) => ({
      user: { login: FACTORY.reviewerLogin },
      body: forkReleaseBody(head),
    });
    const ran = () =>
      world.calls.some((call) => call.args.includes('refs/pull/7/merge'));
    /** The Contract runs states posted on the fork's head, in order. */
    const contractStates = () =>
      statuses()
        .filter(
          (call) =>
            call.args.includes(`repos/${REPO}/statuses/${HEAD}`) &&
            call.args.includes('context=Contract runs'),
        )
        .map((call) => call.args.find((arg) => arg.startsWith('state=')));
    // A verdict or a release is a comment, which moves the update time.
    let minute = 10;
    const comment = (comments: { user: { login: string }; body: string }[]) => {
      world.comments = { 7: comments };
      world.pulls[0]!.updatedAt = `2026-12-23T10:${String(minute++).padStart(2, '0')}:00Z`;
    };
    for (const comments of [
      [],
      // Approved, not released.
      [approve],
      // Released, never approved.
      [release(HEAD)],
      // Approved and released, but another head.
      [{ ...approve, body: `g6-approved ${OLD_HEAD}` }, release(OLD_HEAD)],
      // A release by anybody but the factory's reviewer login.
      [approve, { ...release(HEAD), user: { login: 'someone' } }],
      // Released, then G6 asked for changes on the same head.
      [approve, release(HEAD), { ...approve, body: `g6-changes ${HEAD}` }],
    ]) {
      comment(comments);
      world.calls = [];
      const { lines } = pass();
      expect(ran()).toBe(false);
      expect(testRuns()).toHaveLength(1); // the base branch only
      expect(lines.join('\n')).toContain('pr:7 at aaaaaaaa: held');
      // Pending, the one state Mergify and the merge job both wait on.
      expect(contractStates()).toEqual(['state=pending']);
      expect(contractProblem(readContractState(root), HEAD)).toMatchObject({
        awaiting: true,
      });
      rmSync(join(root, 'contract-runs.json'), { force: true });
    }
    comment([approve, release(HEAD)]);
    world.calls = [];
    pass();
    expect(ran()).toBe(true);
    expect(contractProblem(readContractState(root), HEAD)).toBeNull();
    expect(contractStates().at(-1)).toBe('state=success');
    // A new head with the same update time is read again, by its head key:
    // its release was of the old head, so it is held.
    const moved = sha('d');
    world.pulls[0]!.headRefOid = moved;
    world.calls = [];
    pass();
    expect(
      world.calls.some((call) =>
        call.args.some((arg) => arg.includes('issues/7/comments')),
      ),
    ).toBe(true);
    expect(ran()).toBe(false);
    expect(
      statuses().some(
        (call) =>
          call.args.includes(`repos/${REPO}/statuses/${moved}`) &&
          call.args.includes('context=Contract runs') &&
          call.args.includes('state=pending'),
      ),
    ).toBe(true);
    world.pulls[0]!.headRefOid = HEAD;
    // A later CHANGES on the same head holds it again, on GitHub too.
    comment([
      approve,
      release(HEAD),
      { ...approve, body: `g6-changes ${HEAD}` },
    ]);
    world.calls = [];
    pass();
    expect(ran()).toBe(false);
    expect(contractProblem(readContractState(root), HEAD)).toMatchObject({
      awaiting: true,
    });
    expect(contractStates()).toEqual(['state=pending']);
  });

  test("a fork's comments are read again only when its head or its update time moves, at most a capped number a pass, and the queue lane reads only the forks a draft holds", () => {
    switchOn();
    const forks = Array.from({ length: FORK_READS_PER_PASS + 2 }, (_, i) =>
      pull({
        number: 100 + i,
        headRefOid: sha(String(i % 10)),
        isCrossRepository: true,
      }),
    );
    world.pulls = forks;
    const reads = () =>
      world.calls.filter((call) =>
        call.args.some((arg) => /issues\/\d+\/comments/.test(arg)),
      ).length;
    const first = pass();
    expect(reads()).toBe(FORK_READS_PER_PASS);
    expect(first.lines.join('\n')).toContain(
      `${FORK_READS_PER_PASS} fork reads this pass; 2 more stay held`,
    );
    // The two left over are read next; nothing else is read again.
    world.calls = [];
    pass();
    expect(reads()).toBe(2);
    world.calls = [];
    pass();
    expect(reads()).toBe(0);
    // A comment moves the update time: that fork alone is read again.
    world.pulls[3]!.updatedAt = '2026-12-23T10:30:00Z';
    world.calls = [];
    pass();
    expect(reads()).toBe(1);
    // The queue lane, with no draft holding any of them, reads none.
    world.calls = [];
    pass(true, targets, undefined, 'queue');
    expect(reads()).toBe(0);
  });

  test(`the factory's own pull requests are listed and run whatever number of forks is open; only the ${FORK_TRACK_LIMIT} newest forks are tracked, and the rest are not read, run or given a status`, () => {
    switchOn();
    // Two of the factory's own, older than 130 forks: three pages of GitHub's list.
    const own = [1, 2].map((number) =>
      pull({
        number,
        headRefOid: sha(String(number)),
        createdAt: '2026-12-01T00:00:00Z',
      }),
    );
    world.mergedHeadOf = (ref) =>
      ref === 'refs/pull/1/merge'
        ? sha('1')
        : ref === 'refs/pull/2/merge'
          ? sha('2')
          : HEAD;
    const forkHead = (i: number) => (1000 + i).toString(16).padStart(40, '0');
    const forks = Array.from({ length: 130 }, (_, i) =>
      pull({
        number: 1000 + i,
        headRefOid: forkHead(i),
        isCrossRepository: true,
        createdAt: `2026-12-23T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`,
      }),
    );
    // The oldest fork is approved and released: untracked, it still runs nothing.
    world.comments = {
      1000: [
        {
          user: { login: FACTORY.reviewerLogin },
          body: `g6-approved ${forkHead(0)}`,
        },
        {
          user: { login: FACTORY.reviewerLogin },
          body: forkReleaseBody(forkHead(0)),
        },
      ],
    };
    world.pulls = [...forks].reverse().concat(own);
    const { ok, lines } = pass();
    expect(ok).toBe(true);
    expect(lines.join('\n')).toContain(
      `contract-runs: 110 more fork pull requests than the ${FORK_TRACK_LIMIT} newest wait untracked`,
    );
    // Both own heads ran and passed.
    const posted = statuses().map((call) => call.args.join(' '));
    for (const head of [sha('1'), sha('2')]) {
      expect(posted).toContain(
        `api -X POST repos/${REPO}/statuses/${head} -f state=success -f context=Contract runs -f description=passed`,
      );
      expect(contractProblem(readContractState(root), head)).toBeNull();
    }
    // Only the 20 newest forks are read, never an older one.
    const read = world.calls
      .flatMap((call) => call.args)
      .map((arg) => /issues\/(\d+)\/comments/.exec(arg)?.[1])
      .filter(Boolean)
      .map(Number);
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((number) => number >= 1110)).toBe(true);
    // An untracked fork gets no status, no record and no fetch.
    const state = readContractState(root);
    for (let i = 0; i < 110; i += 1) {
      expect(posted.some((line) => line.includes(forkHead(i)))).toBe(false);
      expect(state.heads[forkHead(i)]).toBeUndefined();
      expect(
        world.calls.some((call) =>
          call.args.includes(`refs/pull/${1000 + i}/merge`),
        ),
      ).toBe(false);
    }
    // A tracked one read this pass is held, with a pending status.
    expect(
      posted.some((line) => line.includes(`statuses/${forkHead(129)}`)),
    ).toBe(true);
    expect(state.untrackedForks).toBe(110);
    // crewmill status: the tracked ones read so far are held (no G6
    // verdict, no release), and the rest are counted.
    expect(contractForksLine(root)).toBe(
      `Contract runs: ${FORK_READS_PER_PASS} fork pull requests held for G6 and the lead's release; 110 more past the ${FORK_TRACK_LIMIT} newest wait untracked`,
    );
    expect(Object.keys(state.forks ?? {}).every((n) => Number(n) >= 1110)).toBe(
      true,
    );
    // The queue lane neither counts nor logs the untracked forks.
    world.calls = [];
    const queue = pass(true, targets, undefined, 'queue');
    expect(queue.lines.join('\n')).not.toContain('wait untracked');
    expect(readContractState(root, 'queue').untrackedForks).toBeUndefined();
  });

  test('a list GitHub will not give fails the pass and runs nothing', () => {
    switchOn();
    world.pulls = [pull()];
    world.listDown = true;
    const { ok, lines } = pass();
    expect(ok).toBe(false);
    expect(lines).toEqual([
      'contract-runs: cannot list the pull requests: HTTP 502',
    ]);
    expect(testRuns()).toEqual([]);
  });

  test('a fork whose comments cannot be read stays held, and is read again on the next pass', () => {
    switchOn();
    world.pulls = [pull({ isCrossRepository: true })];
    world.commentsDown = true;
    const { lines } = pass();
    expect(lines.join('\n')).toContain(
      'fork #7: cannot read its comments, so it stays held',
    );
    expect(
      world.calls.some((call) => call.args.includes('refs/pull/7/merge')),
    ).toBe(false);
    delete world.commentsDown;
    world.calls = [];
    pass();
    expect(
      world.calls.some((call) =>
        call.args.some((arg) => arg.includes('issues/7/comments')),
      ),
    ).toBe(true);
  });

  test("a queue draft holding a fork runs only once that fork's head is released, and one holding a member the list does not show waits", () => {
    switchOn();
    const fork = pull({
      number: 9,
      headRefOid: sha('9'),
      isCrossRepository: true,
    });
    const draft = pull({
      number: 12,
      headRefOid: sha('2'),
      headRefName: 'mergify/merge-queue/a',
      isDraft: true,
      author: BOT,
      title: DRAFT_TITLE(9),
    });
    world.pulls = [fork, draft];
    const draftRan = () =>
      world.calls.some((call) => call.args.includes('refs/pull/12/head'));
    pass(true, targets, undefined, 'queue');
    expect(draftRan()).toBe(false);
    expect(
      contractProblem(readContractState(root, 'queue'), sha('2')),
    ).toMatchObject({
      awaiting: true,
    });
    // The comments move the fork's update time.
    fork.updatedAt = '2026-12-23T10:20:00Z';
    world.comments = {
      9: [
        {
          user: { login: FACTORY.reviewerLogin },
          body: `g6-approved ${sha('9')}`,
        },
        {
          user: { login: FACTORY.reviewerLogin },
          body: forkReleaseBody(sha('9')),
        },
      ],
    };
    world.calls = [];
    pass(true, targets, undefined, 'queue');
    expect(draftRan()).toBe(true);
    // An open member that is not in the open list is read by itself, and
    // holds the draft while it is, or may be, a fork's.
    for (const [head, isCrossRepository] of [
      ['3', true],
      ['4', undefined],
    ] as const) {
      world.pulls = [
        { ...draft, headRefOid: sha(head), title: DRAFT_TITLE(44) },
      ];
      world.members = {
        44: {
          state: 'OPEN',
          body: '',
          ...(isCrossRepository === undefined ? {} : { isCrossRepository }),
        },
      };
      world.calls = [];
      const { lines } = pass(true, targets, undefined, 'queue');
      expect(lines.join('\n')).toContain(
        "member #44 is not in the open list and is a fork's or may be",
      );
      expect(
        world.calls.some((call) => call.args.includes('refs/pull/12/head')),
      ).toBe(false);
    }
  });

  test('a queue draft runs a released fork only when its merge of that fork is the released head, not one built on it', () => {
    const fork = pull({
      number: 9,
      headRefOid: sha('9'),
      isCrossRepository: true,
      updatedAt: '2026-12-23T10:20:00Z',
    });
    const draft = pull({
      number: 12,
      headRefOid: HEAD,
      headRefName: 'mergify/merge-queue/a',
      isDraft: true,
      author: BOT,
      title: DRAFT_TITLE(9),
    });
    const mergeOf = (number: number, first: string, second: string) =>
      `tree ${sha('f')}\nparent ${first}\nparent ${second}\nauthor Mergify <bot> 0 +0000\ncommitter Mergify <bot> 0 +0000\n\nMerge of PR ${number}\n`;
    const cases: [string, Record<string, string> | undefined, boolean][] = [
      ['the released head', { [HEAD]: mergeOf(9, MAIN, sha('9')) }, true],
      // Pushed on top of the released head before Mergify took it, and the
      // pull request pushed back: the list shows the released head.
      ['a commit built on it', { [HEAD]: mergeOf(9, MAIN, sha('b')) }, false],
      ['a draft commit that cannot be read', undefined, false],
      ['another pull request', { [HEAD]: mergeOf(8, MAIN, sha('9')) }, false],
    ];
    for (const [, commits, runs] of cases) {
      root = testTempDir('contract-runs-');
      scratch = join(root, 'scratch');
      mkdirSync(scratch);
      switchOn();
      world.pulls = [fork, draft];
      world.comments = {
        9: [
          {
            user: { login: FACTORY.reviewerLogin },
            body: `g6-approved ${sha('9')}`,
          },
          {
            user: { login: FACTORY.reviewerLogin },
            body: forkReleaseBody(sha('9')),
          },
        ],
      };
      world.draftCommits = commits;
      world.calls = [];
      const { lines } = pass(true, targets, undefined, 'queue');
      const checkedOut = world.calls.some(
        (call) => call.command === 'git' && call.args.includes('checkout'),
      );
      const installed = world.calls.some((call) => call.command === 'pnpm');
      expect([checkedOut, installed]).toEqual([runs, runs]);
      if (!runs) {
        expect(lines.join('\n')).toMatch(/Contract: project 1 waits, /);
        expect(
          contractProblem(readContractState(root, 'queue'), HEAD)?.awaiting,
        ).toBe(true);
      } else expect(testRuns()).toHaveLength(1);
    }
    delete world.draftCommits;
  });

  test('a merge ref GitHub has not refreshed waits for a later pass', () => {
    switchOn();
    world.pulls = [pull()];
    world.mergedHead = sha('e');
    pass();
    // The base branch still ran.
    expect(testRuns()).toHaveLength(1);
    expect(contractProblem(readContractState(root), HEAD)).toEqual({
      problem: 'the contract runs are still running on aaaaaaaa',
      awaiting: true,
    });
    delete world.mergedHead;
    world.calls = [];
    pass();
    expect(testRuns()).toHaveLength(1);
    expect(contractProblem(readContractState(root), HEAD)).toBeNull();
  });

  test('a paired pull request runs the project at its merge ref, and a body change runs it again', () => {
    switchOn();
    world.pulls = [pull({ body: 'Contract pair: project-1#42' })];
    pass();
    expect(
      world.calls.some((call) =>
        call.args.includes('+refs/pull/42/merge:refs/remotes/origin/trunk'),
      ),
    ).toBe(true);
    world.pulls = [pull({ body: '' })];
    world.calls = [];
    pass();
    expect(testRuns()).toHaveLength(1);
  });

  test("a fork's paired pull request never fetches, and fails the head", () => {
    switchOn();
    world.pulls = [pull({ body: 'Contract pair: project-1#9' })];
    world.pairFork = true;
    pass();
    expect(
      world.calls.some((call) =>
        call.args.some((arg) => arg.includes('refs/pull/9/merge')),
      ),
    ).toBe(false);
    expect(
      world.calls.some(
        (call) =>
          call.command === 'gh' &&
          call.args.join(' ') ===
            `pr view 9 -R owner/${SECRET_NAME} --json isCrossRepository,headRefOid,state`,
      ),
    ).toBe(true);
    expect(contractProblem(readContractState(root), HEAD)?.problem).toBe(
      'Contract: project 1 failed on aaaaaaaa',
    );
  });

  test('a paired merge ref GitHub has not refreshed waits, and runs nothing', () => {
    switchOn();
    world.pulls = [pull({ body: 'Contract pair: project-1#9' })];
    world.pairedMerged = sha('9');
    pass();
    // The base branch only.
    expect(testRuns()).toHaveLength(1);
    expect(contractProblem(readContractState(root), HEAD)?.awaiting).toBe(true);
  });

  test('an unreadable project waits, and a later pass runs it', () => {
    switchOn();
    world.pulls = [pull()];
    world.projectUnreadable = true;
    pass();
    expect(testRuns()).toEqual([]);
    expect(contractProblem(readContractState(root), HEAD)?.awaiting).toBe(true);
    delete world.projectUnreadable;
    pass();
    expect(testRuns()).toHaveLength(2);
  });

  test('a changed set of projects plans every head again', () => {
    switchOn();
    world.pulls = [pull()];
    pass();
    expect(contractProblem(readContractState(root), HEAD)).toBeNull();
    const more = [
      ...targets,
      { context: 'Contract: project 2', repo: 'owner/other', url: 'u' },
    ];
    expect(
      contractProblem(readContractState(root), HEAD, contractPlan('', more)),
    ).toEqual({
      problem:
        'the contract runs have not run on aaaaaaaa with the current projects and pair lines',
      awaiting: true,
    });
    world.calls = [];
    pass(true, more);
    expect(testRuns()).toHaveLength(4);
    expect(
      contractProblem(readContractState(root), HEAD, contractPlan('', more)),
    ).toBeNull();
  });

  test('a pass stops starting runs once it is out of time', () => {
    switchOn();
    world.pulls = [pull()];
    let clock = Date.parse('2026-12-23T11:00:00Z');
    const lines: string[] = [];
    contractRuns({
      run: (command, args, options) => {
        // Each suite takes 30 minutes.
        if (command === 'pnpm' && args.includes('test:contract'))
          clock += 30 * 60_000;
        return run(command, args, options);
      },
      root,
      scratch,
      repo: REPO,
      base: 'main',
      url: `https://github.com/${REPO}.git`,
      targets,
      write: true,
      now: () => new Date(clock),
      out: (line) => lines.push(line),
      buildEnv: (dir) => contractBuildEnv(dir, scratch, { PATH: '/bin' }),
    });
    // 30 minutes is past the budget: the base branch waits.
    expect(testRuns()).toHaveLength(1);
    world.calls = [];
    clock = Date.parse('2026-12-23T11:00:00Z');
    world.pulls = [pull(), pull({ number: 8, headRefOid: sha('8') })];
    world.mergedHead = sha('8');
    world.pulls.push(pull({ number: 9, headRefOid: sha('9') }));
    contractRuns({
      run: (command, args, options) => {
        if (command === 'pnpm' && args.includes('test:contract'))
          clock += 50 * 60_000;
        return run(command, args, options);
      },
      root,
      scratch,
      repo: REPO,
      base: 'main',
      url: `https://github.com/${REPO}.git`,
      targets,
      write: true,
      now: () => new Date(clock),
      out: (line) => lines.push(line),
      buildEnv: (dir) => contractBuildEnv(dir, scratch, { PATH: '/bin' }),
    });
    // #8 ran; the pass was then out of time for #9.
    expect(testRuns()).toHaveLength(1);
    expect(lines).toContain(
      'contract-runs: the pass is out of time; the next one goes on',
    );
  });

  test('a pass that finds an earlier one holding the lock says so and succeeds', () => {
    const lines: string[] = [];
    const inner = lockedPass(
      root,
      () =>
        lockedPass(
          root,
          () => false,
          (line) => lines.push(line),
          {
            timeoutMs: 1,
          },
        ),
      () => undefined,
    );
    expect(inner).toBe(true);
    expect(lines).toEqual([
      'contract-runs: an earlier pulls pass is still running',
    ]);
  });

  test('a queue pass runs while a pulls pass holds its own lock', () => {
    const lines: string[] = [];
    let innerRan = false;
    const outer = lockedPass(
      root,
      () =>
        lockedPass(
          root,
          () => {
            innerRan = true;
            return true;
          },
          (line) => lines.push(line),
          { timeoutMs: 1 },
          'queue',
        ),
      () => undefined,
      {},
      'pulls',
    );
    expect(outer).toBe(true);
    expect(innerRan).toBe(true);
    expect(lines).toEqual([]);
  });

  test("the tick's log rotation keeps what a running pass appends after it", () => {
    const tick = readFileSync(
      join(import.meta.dirname, '../contract-runs/tick.sh'),
      'utf8',
    );
    const rotate = /^ {2}tail -n 2000 .*$/m.exec(tick)?.[0];
    expect(rotate).toBeDefined();
    const log = join(root, 'contract-runs.log');
    writeFileSync(log, 'a line\n'.repeat(3000));
    // A detached pass holds the log open for appending, as launchd's
    // redirection does, across the rotation.
    const result = spawnSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-euo',
        'pipefail',
        '-c',
        `exec 3>>"$log"; ${rotate}; echo 'after the rotation' >&3`,
      ],
      { env: { PATH: process.env.PATH, log }, encoding: 'utf8' },
    );
    expect(result.status).toBe(0);
    const kept = readFileSync(log, 'utf8');
    expect(kept.endsWith('after the rotation\n')).toBe(true);
    expect(kept.split('\n')).toHaveLength(2002);
    expect(existsSync(`${log}.tmp`)).toBe(false);
  });

  test('the command refuses an unknown argument rather than running a pass', async () => {
    const command = (await import('../commands/contract-runs.ts')).default;
    for (const rest of [
      ['foo'],
      ['--wrte'],
      ['queue', '--write'],
      ['--lane'],
      ['--lane', 'other'],
      ['--write', '--lane', 'queue', 'extra'],
    ])
      expect(await command.run(rest)).toBe(2);
  });

  test('a merge-queue draft runs at its own head and gets the status the queue requires', () => {
    switchOn();
    world.pulls = [
      pull({
        number: 30,
        headRefOid: HEAD,
        headRefName: 'mergify/merge-queue/abc',
        isDraft: true,
        author: BOT,
        title: DRAFT_TITLE(7),
        // The draft's own body pairs nothing: only its members' bodies do.
        body: 'Contract pair: project-1#9',
      }),
      pull({ number: 7, headRefOid: sha('7') }),
    ];
    pass(true, targets, undefined, 'queue');
    expect(
      world.calls.some(
        (call) =>
          call.args.includes('fetch') &&
          call.args.includes('refs/pull/30/head'),
      ),
    ).toBe(true);
    expect(world.calls.some((call) => call.args[1] === 'view')).toBe(false);
    expect(statuses().map((call) => call.args.join(' '))).toContain(
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=success -f context=Contract runs -f description=passed`,
    );
  });

  test("a queue draft runs a paired project at the pair its batch's pull request names", () => {
    switchOn();
    world.pulls = [
      pull({
        number: 30,
        headRefOid: HEAD,
        headRefName: 'mergify/merge-queue/abc',
        isDraft: true,
        author: BOT,
        title: DRAFT_TITLE(7),
      }),
      pull({
        number: 7,
        headRefOid: sha('7'),
        body: 'Contract pair: project-1#42',
      }),
    ];
    pass(true, targets, undefined, 'queue');
    // The same fork and open checks as a pull request's pair.
    expect(
      world.calls.some(
        (call) =>
          call.command === 'gh' &&
          call.args.join(' ') ===
            `pr view 42 -R owner/${SECRET_NAME} --json isCrossRepository,headRefOid,state`,
      ),
    ).toBe(true);
    expect(
      world.calls.some((call) =>
        call.args.includes('+refs/pull/42/merge:refs/remotes/origin/trunk'),
      ),
    ).toBe(true);
    expect(contractProblem(readContractState(root, 'queue'), HEAD)).toBeNull();

    // A fork's pair is refused for a draft too, and nothing of it is fetched.
    root = testTempDir('contract-runs-');
    scratch = join(root, 'scratch');
    mkdirSync(scratch);
    switchOn();
    world.calls = [];
    world.pairFork = true;
    pass(true, targets, undefined, 'queue');
    expect(
      world.calls.some((call) =>
        call.args.some((arg) => arg.includes('refs/pull/42/merge')),
      ),
    ).toBe(false);
    expect(
      contractProblem(readContractState(root, 'queue'), HEAD)?.problem,
    ).toBe('Contract: project 1 failed on aaaaaaaa');
  });

  test('a stacked queue draft runs with the pairs of the pull requests queued ahead of its batch', () => {
    switchOn();
    const draft = pull({
      number: 30,
      headRefOid: HEAD,
      headRefName: 'mergify/merge-queue/stylish-rillettes-0555e2-b92c847f27',
      isDraft: true,
      author: BOT,
      // A real stacked draft's title (2026-12-23).
      title:
        'merge queue: batch stylish-rillettes-0555e2 checking #7 on main (c486541), stacked on #5 and #6',
    });
    world.pulls = [
      draft,
      pull({ number: 7, headRefOid: sha('7') }),
      pull({
        number: 5,
        headRefOid: sha('5'),
        body: 'Contract pair: project-1#42',
      }),
      pull({ number: 6, headRefOid: sha('6') }),
    ];
    pass(true, targets, undefined, 'queue');
    // #5 is only queued ahead of the batch, and its pair is still the one run.
    expect(
      world.calls.some((call) =>
        call.args.includes('+refs/pull/42/merge:refs/remotes/origin/trunk'),
      ),
    ).toBe(true);
    expect(contractProblem(readContractState(root, 'queue'), HEAD)).toBeNull();
  });

  test('a queue draft drops a member that merged meanwhile, and fails on one closed unmerged', () => {
    switchOn();
    const draft = pull({
      number: 30,
      headRefOid: HEAD,
      headRefName: 'mergify/merge-queue/abc',
      isDraft: true,
      author: BOT,
      title:
        'merge queue: batch abc checking #7 on main (c486541), stacked on #5',
    });
    // #5 merged, so the open list no longer has it, and the draft stays open.
    world.pulls = [draft, pull({ number: 7, headRefOid: sha('7') })];
    world.members = {
      5: { state: 'MERGED', body: 'Contract pair: project-1#42' },
    };
    pass(true, targets, undefined, 'queue');
    expect(
      world.calls.some(
        (call) =>
          call.args.join(' ') ===
          `pr view 5 -R ${REPO} --json state,body,isCrossRepository`,
      ),
    ).toBe(true);
    // On main now: its pair no longer counts, and the draft is not failed.
    expect(
      world.calls.some((call) =>
        call.args.some((arg) => arg.includes('refs/pull/42/merge')),
      ),
    ).toBe(false);
    expect(contractProblem(readContractState(root, 'queue'), HEAD)).toBeNull();

    // An open member beyond the list's limit is read by itself.
    root = testTempDir('contract-runs-');
    scratch = join(root, 'scratch');
    mkdirSync(scratch);
    switchOn();
    world.calls = [];
    world.members = {
      5: {
        state: 'OPEN',
        body: 'Contract pair: project-1#42',
        isCrossRepository: false,
      },
    };
    pass(true, targets, undefined, 'queue');
    expect(
      world.calls.some((call) =>
        call.args.includes('+refs/pull/42/merge:refs/remotes/origin/trunk'),
      ),
    ).toBe(true);

    // Closed without merging, or unknown to GitHub: the draft fails closed.
    for (const members of [{ 5: { state: 'CLOSED' } }, {}] as NonNullable<
      World['members']
    >[]) {
      root = testTempDir('contract-runs-');
      scratch = join(root, 'scratch');
      mkdirSync(scratch);
      switchOn();
      world.members = members;
      pass(true, targets, undefined, 'queue');
      expect(
        contractProblem(readContractState(root, 'queue'), HEAD)?.problem,
      ).toBe('Contract: project 1 failed on aaaaaaaa');
      expect(
        readContractState(root, 'queue').heads[HEAD]!.results[
          'Contract: project 1'
        ]!.reason,
      ).toMatch(/#5 of the batch is not open/);
    }
  });

  test("a queue draft holding a fork's pull request not released runs nothing: it is held", () => {
    const draft = pull({
      number: 30,
      headRefOid: HEAD,
      headRefName: 'mergify/merge-queue/abc',
      isDraft: true,
      author: BOT,
      title: 'merge queue: batch abc checking #7, #8 on main (c486541)',
    });
    const cases: [string, () => void][] = [
      [
        'a listed fork',
        () =>
          (world.pulls = [
            draft,
            pull({ number: 7, headRefOid: sha('7') }),
            pull({ number: 8, headRefOid: sha('8'), isCrossRepository: true }),
          ]),
      ],
      [
        'a fork outside the list',
        () => {
          world.pulls = [draft, pull({ number: 7, headRefOid: sha('7') })];
          world.members = {
            8: { state: 'OPEN', body: '', isCrossRepository: true },
          };
        },
      ],
      [
        'an open member outside the list GitHub does not say is not a fork',
        () => {
          world.pulls = [draft, pull({ number: 7, headRefOid: sha('7') })];
          world.members = { 8: { state: 'OPEN', body: '' } };
        },
      ],
    ];
    for (const [, arrange] of cases) {
      root = testTempDir('contract-runs-');
      scratch = join(root, 'scratch');
      mkdirSync(scratch);
      switchOn();
      world.calls = [];
      delete world.members;
      arrange();
      pass(true, targets, undefined, 'queue');
      expect(
        world.calls.filter(
          (call) =>
            call.command === 'pnpm' ||
            (call.command === 'git' && call.args.includes('fetch')),
        ),
      ).toEqual([]);
      const problem = contractProblem(readContractState(root, 'queue'), HEAD);
      expect(problem?.problem).toMatch(/^the contract runs hold aaaaaaaa: /);
      expect(problem?.awaiting).toBe(true);
      expect(statuses().map((call) => call.args.join(' '))).toContain(
        `api -X POST repos/${REPO}/statuses/${HEAD} -f state=pending -f context=Contract runs -f description=held: a fork head waits for G6 and the lead's release`,
      );
    }
  });

  test("a queue draft's plan fails with FORK_BATCH for a fork member not released, the second guard, and takes a released one", () => {
    const fork = {
      number: 8,
      body: 'Contract pair: project-1#42',
      isCrossRepository: true,
    };
    expect(batchPlan([fork], targets).pairs).toBe(`error:${FORK_BATCH}`);
    // GitHub not saying counts as a fork.
    expect(batchPlan([{ number: 8, body: '' }], targets).pairs).toBe(
      `error:${FORK_BATCH}`,
    );
    expect(batchPlan([{ ...fork, released: true }], targets).pairs).toBe(
      JSON.stringify({ 'Contract: project 1': 'refs/pull/42/merge' }),
    );
  });

  test('a finished draft does not run again when a paired member merges', () => {
    switchOn();
    const draft = pull({
      number: 30,
      headRefOid: HEAD,
      headRefName: 'mergify/merge-queue/abc',
      isDraft: true,
      author: BOT,
      title:
        'merge queue: batch abc checking #7 on main (c486541), stacked on #5',
    });
    const paired = 'Contract pair: project-1#42';
    world.pulls = [
      draft,
      pull({ number: 7, headRefOid: sha('7') }),
      pull({ number: 5, headRefOid: sha('5'), body: paired }),
    ];
    pass(true, targets, undefined, 'queue');
    expect(testRuns()).toHaveLength(1);
    expect(contractProblem(readContractState(root, 'queue'), HEAD)).toBeNull();
    // #5 lands while the draft is still open; its project side has not.
    world.calls = [];
    world.pulls = [draft, pull({ number: 7, headRefOid: sha('7') })];
    world.members = { 5: { state: 'MERGED', body: paired } };
    pass(true, targets, undefined, 'queue');
    expect(testRuns()).toEqual([]);
    expect(statuses()).toEqual([]);
    expect(contractProblem(readContractState(root, 'queue'), HEAD)).toBeNull();
    // A pair line changed on a member that is still open runs it again.
    world.calls = [];
    world.pulls = [
      draft,
      pull({
        number: 7,
        headRefOid: sha('7'),
        body: 'Contract pair: project-1#43',
      }),
    ];
    pass(true, targets, undefined, 'queue');
    expect(testRuns()).toHaveLength(1);
  });

  test('a member GitHub cannot tell of now leaves the draft for a later pass, with nothing posted', () => {
    switchOn();
    world.pulls = [
      pull({
        number: 30,
        headRefOid: HEAD,
        headRefName: 'mergify/merge-queue/abc',
        isDraft: true,
        author: BOT,
        title:
          'merge queue: batch abc checking #7 on main (c486541), stacked on #5',
      }),
      pull({ number: 7, headRefOid: sha('7') }),
    ];
    world.memberViewDown = true;
    const { ok, lines } = pass(true, targets, undefined, 'queue');
    // The pass fails, as a failed list does, so a lasting failure shows.
    expect(ok).toBe(false);
    expect(lines).toContain(
      'contract-runs: queue:30 at aaaaaaaa: cannot read #5 of the batch now; a later pass tries again',
    );
    expect(testRuns()).toEqual([]);
    expect(statuses()).toEqual([]);
    expect(readContractState(root, 'queue').heads[HEAD]).toBeUndefined();
    // So does an answer that is no pull request.
    world.memberViewDown = false;
    for (const answer of ['not json', 'null']) {
      world.memberAnswer = answer;
      expect(pass(true, targets, undefined, 'queue').ok).toBe(false);
      expect(testRuns()).toEqual([]);
      expect(statuses()).toEqual([]);
    }
    world.memberAnswer = undefined;
    // Once GitHub answers, it runs, and the pass succeeds.
    world.members = {
      5: { state: 'OPEN', body: '', isCrossRepository: false },
    };
    expect(pass(true, targets, undefined, 'queue').ok).toBe(true);
    expect(testRuns()).toHaveLength(1);
  });

  test('a queue draft fails when its members pair a project differently, or one is not open', () => {
    const member = (number: number, body: string | null) => ({
      number,
      body,
      isCrossRepository: false,
    });
    expect(
      batchPlan(
        [
          member(7, 'Contract pair: project-1#42'),
          member(8, 'Contract pair: project-1#43'),
        ],
        targets,
      ).pairs,
    ).toBe(
      'error:the batch pairs Contract: project 1 with refs/pull/42/merge and, in #8, with refs/pull/43/merge',
    );
    expect(batchPlan([member(7, null)], targets).pairs).toBe(
      'error:#7 of the batch is not open',
    );
    expect(batchPlan([], targets).pairs).toBe(
      'error:the queue draft names no pull request',
    );
    // With keepMerged, as for a plan made while it was open, it pairs again.
    expect(
      batchPlan(
        [{ number: 5, body: 'Contract pair: project-1#42', merged: true }],
        targets,
        { keepMerged: true },
      ).pairs,
    ).toBe(JSON.stringify({ 'Contract: project 1': 'refs/pull/42/merge' }));
    // A merged member is on the base branch and pairs nothing.
    expect(
      batchPlan(
        [
          { number: 5, body: null, merged: true },
          member(7, 'Contract pair: project-1#42'),
        ],
        targets,
      ).pairs,
    ).toBe(JSON.stringify({ 'Contract: project 1': 'refs/pull/42/merge' }));
    expect(
      batchPlan(
        [member(7, 'Contract pair: project-1#42'), member(8, '')],
        targets,
      ).pairs,
    ).toBe(JSON.stringify({ 'Contract: project 1': 'refs/pull/42/merge' }));
  });

  test('a queue draft whose head GitHub has not published waits, with the queue status pending', () => {
    switchOn();
    world.pulls = [
      pull({
        number: 30,
        headRefOid: sha('7'),
        headRefName: 'mergify/merge-queue/abc',
        isDraft: true,
        author: BOT,
        title: DRAFT_TITLE(8),
      }),
      pull({ number: 8, headRefOid: sha('8') }),
    ];
    pass(true, targets, undefined, 'queue');
    expect(statuses().map((call) => call.args.join(' '))).toContain(
      `api -X POST repos/${REPO}/statuses/${sha('7')} -f state=pending -f context=Contract runs -f description=running`,
    );
    expect(
      contractProblem(readContractState(root, 'queue'), sha('7'))?.awaiting,
    ).toBe(true);
  });

  test('each lane runs only its own heads, with a state file of its own', () => {
    switchOn();
    world.pulls = [
      pull(),
      pull({
        number: 30,
        headRefOid: sha('3'),
        headRefName: 'mergify/merge-queue/abc',
        isDraft: true,
        author: BOT,
        title: DRAFT_TITLE(7),
      }),
    ];
    world.files[30] = ['scripts/factory/x.ts'];
    world.mergedHead = HEAD;
    pass(true, targets, undefined, 'queue');
    // The draft only, at its head; no base branch read.
    expect(
      world.calls
        .filter((call) => call.args.includes('fetch'))
        .map((call) => call.args.find((arg) => arg.startsWith('refs/'))),
    ).toContain('refs/pull/30/head');
    expect(
      world.calls.some((call) => call.args.includes('refs/pull/7/merge')),
    ).toBe(false);
    expect(
      world.calls.some(
        (call) => call.args[0] === 'ls-remote' && call.args[1] === '--',
      ),
    ).toBe(false);
    expect(Object.keys(readContractState(root, 'queue').heads)).toEqual([
      sha('3'),
    ]);
    expect(readContractState(root, 'pulls').heads).toEqual({});
    world.calls = [];
    pass();
    expect(
      world.calls.some((call) => call.args.includes('refs/pull/30/head')),
    ).toBe(false);
    expect(Object.keys(readContractState(root, 'pulls').heads).sort()).toEqual(
      [HEAD, MAIN].sort(),
    );
    expect(Object.keys(readContractState(root, 'queue').heads)).toEqual([
      sha('3'),
    ]);
  });

  test(`a pulls pass starts runs for at most ${PULL_HEADS_PER_PASS} heads`, () => {
    switchOn();
    world.pulls = [1, 2, 3, 4, 5].map((n) =>
      pull({ number: n, headRefOid: sha(String(n)) }),
    );
    // Every merge ref holds its own head.
    world.mergedHeadOf = (ref) => sha(/refs\/pull\/(\d+)/.exec(ref)![1]!);
    const { lines } = pass();
    expect(testRuns()).toHaveLength(PULL_HEADS_PER_PASS);
    expect(lines).toContain(
      `contract-runs: ${PULL_HEADS_PER_PASS} heads this pass; the next one goes on`,
    );
    // The base branch, with no result yet, takes a slot of the first pass,
    // so steady pushes cannot hold off its red-base incident.
    expect(
      statuses().some((call) =>
        call.args.includes(`repos/${REPO}/statuses/${MAIN}`),
      ),
    ).toBe(true);
    // The merge job names where each waiting head stands (issue 316): the
    // one the pass planned without starting is next, the others behind it.
    const problem = (head: string) =>
      contractProblem(readContractState(root), head)?.problem;
    expect(readContractState(root).order).toEqual([
      MAIN,
      ...[1, 2, 3, 4, 5].map((n) => sha(String(n))),
    ]);
    expect(problem(sha('2'))).toBeUndefined();
    expect(problem(sha('3'))).toBe(
      'the contract runs are queued on 33333333, next in line',
    );
    expect(problem(sha('4'))).toBe(
      'the contract runs are queued on 44444444, 1 head ahead',
    );
    expect(problem(sha('5'))).toBe(
      'the contract runs are queued on 55555555, 2 heads ahead',
    );
    // A head the pass did not take up has no place to name.
    expect(problem(sha('6'))).toBe(
      'the contract runs have not run on 66666666',
    );
    world.calls = [];
    pass();
    // The other three pull requests.
    expect(testRuns()).toHaveLength(3);
    expect(problem(sha('5'))).toBeUndefined();
    expect(
      statuses().some((call) =>
        call.args.includes(`repos/${REPO}/statuses/${MAIN}`),
      ),
    ).toBe(false);
  });

  test('an approved, ready pull request runs before a draft and one awaiting review that waited longer', () => {
    switchOn();
    world.pulls = [
      pull({ number: 1, headRefOid: sha('1'), isDraft: true }),
      pull({ number: 2, headRefOid: sha('2') }),
      pull({ number: 3, headRefOid: sha('3') }),
      pull({ number: 4, headRefOid: sha('4') }),
    ];
    world.mergedHeadOf = (ref) => sha(/refs\/pull\/(\d+)/.exec(ref)![1]!);
    const asked: number[] = [];
    world.approved = (number, head) => {
      asked.push(number);
      return (number === 3 || number === 4) && head === sha(String(number));
    };
    const ran: string[] = [];
    world.onTest = (ref) => {
      ran.push(ref);
      return undefined;
    };
    // The draft and the one awaiting review were listed an hour earlier.
    writeFileSync(
      join(root, 'contract-runs.json'),
      JSON.stringify({
        version: 1,
        heads: {},
        waiting: {
          [sha('1')]: '2026-12-23T10:00:00.000Z',
          [sha('2')]: '2026-12-23T10:00:00.000Z',
        },
      }),
    );
    pass();
    expect(ran).toEqual([
      'refs/heads/main',
      'refs/pull/3/merge',
      'refs/pull/4/merge',
    ]);
    ran.length = 0;
    pass();
    expect(ran).toEqual(['refs/pull/2/merge', 'refs/pull/1/merge']);
    // The queue lane reads no approval.
    asked.length = 0;
    pass(true, targets, undefined, 'queue');
    expect(asked).toEqual([]);
  });

  test('a wait the lane did not write in its own form waits from now', () => {
    switchOn();
    world.mergedHeadOf = (ref) => sha(/refs\/pull\/(\d+)/.exec(ref)![1]!);
    const ran: string[] = [];
    world.onTest = (ref) => {
      ran.push(ref);
      return undefined;
    };
    world.pulls = [1, 2, 3, 4].map((n) =>
      pull({ number: n, headRefOid: sha(String(n)) }),
    );
    // A number, a numeric string Date.parse reads as long ago, and a real
    // wait: only 4's counts, so it runs first and the others by number.
    writeFileSync(
      join(root, 'contract-runs.json'),
      JSON.stringify({
        version: 1,
        heads: {},
        waiting: {
          [sha('1')]: 5,
          [sha('2')]: '5',
          [sha('3')]: '2026-12-23',
          [sha('4')]: '2026-12-23T10:00:00.000Z',
        },
      }),
    );
    pass();
    expect(ran).toEqual([
      'refs/heads/main',
      'refs/pull/4/merge',
      'refs/pull/1/merge',
    ]);
    expect(readContractState(root).waiting).toEqual({
      [sha('1')]: '2026-12-23T11:00:00.000Z',
      [sha('2')]: '2026-12-23T11:00:00.000Z',
      [sha('3')]: '2026-12-23T11:00:00.000Z',
      [sha('4')]: '2026-12-23T10:00:00.000Z',
    });
  });

  test('within a class the head listed longest ago runs first, and only open heads keep a wait', () => {
    switchOn();
    world.mergedHeadOf = (ref) =>
      world.pulls.find(({ number }) => ref === `refs/pull/${number}/merge`)!
        .headRefOid;
    const ran: string[] = [];
    world.onTest = (ref) => {
      ran.push(ref);
      return undefined;
    };
    world.pulls = [5, 6, 7].map((n) =>
      pull({ number: n, headRefOid: sha(String(n)) }),
    );
    pass();
    // The base branch and two of the three.
    expect(ran).toEqual([
      'refs/heads/main',
      'refs/pull/5/merge',
      'refs/pull/6/merge',
    ]);
    // A lower number opened later waits behind 7, and a closed one's wait
    // and an older head's are dropped.
    world.now = '2026-12-23T11:10:00Z';
    world.pulls = [
      pull({ number: 1, headRefOid: sha('1') }),
      pull({ number: 6, headRefOid: sha('9') }),
      pull({ number: 7, headRefOid: sha('7') }),
    ];
    ran.length = 0;
    pass();
    expect(ran).toEqual([
      'refs/pull/7/merge',
      'refs/pull/1/merge',
      'refs/pull/6/merge',
    ]);
    expect(readContractState(root).waiting).toEqual({
      [sha('1')]: '2026-12-23T11:10:00.000Z',
      [sha('9')]: '2026-12-23T11:10:00.000Z',
      [sha('7')]: '2026-12-23T11:00:00.000Z',
    });
  });

  test('a tick starts a pulls pass apart when one is due, and always runs the queue lane', () => {
    const started: string[] = [];
    const queue: string[] = [];
    const tick = (at: string, writes = true, spawned = true) =>
      contractTick({
        root,
        now: new Date(at),
        writes,
        startPulls: () => {
          started.push(at);
          return spawned;
        },
        queuePass: () => {
          queue.push(at);
          return true;
        },
        out: () => undefined,
      });
    expect(tick('2026-12-23T11:00:00Z')).toBe(true);
    tick('2026-12-23T11:01:00Z');
    tick('2026-12-23T11:04:59Z');
    tick('2026-12-23T11:05:00Z');
    expect(started).toEqual(['2026-12-23T11:00:00Z', '2026-12-23T11:05:00Z']);
    expect(queue).toHaveLength(4);
    // Dry, or switched off, it starts nothing.
    tick('2026-12-23T12:00:00Z', false);
    expect(started).toHaveLength(2);
    // A start that failed is tried again on the next tick.
    tick('2026-12-23T12:10:00Z', true, false);
    tick('2026-12-23T12:11:00Z');
    expect(started.slice(-2)).toEqual([
      '2026-12-23T12:10:00Z',
      '2026-12-23T12:11:00Z',
    ]);
  });

  test('a failed project fails the queue status', () => {
    switchOn();
    world.pulls = [pull()];
    world.testCode = 1;
    pass();
    expect(statuses().map((call) => call.args.join(' '))).toContain(
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=failure -f context=Contract runs -f description=failed`,
    );
  });

  test('with no other project, every head passes the queue status at once', () => {
    switchOn();
    world.pulls = [pull()];
    pass(true, []);
    expect(testRuns()).toEqual([]);
    expect(statuses().map((call) => call.args.join(' '))).toEqual([
      `api -X POST repos/${REPO}/statuses/${MAIN} -f state=success -f context=Contract runs -f description=passed`,
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=success -f context=Contract runs -f description=passed`,
    ]);
  });

  test('a red run on the base branch tells the lead once, and again only once sent', () => {
    switchOn();
    world.testCode = 1;
    const told: string[] = [];
    let sends = false;
    const notifyLead = (message: string) => {
      told.push(message);
      return sends;
    };
    pass(true, targets, notifyLead);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(
      /^INCIDENT contract-red: the contract suites fail on main at cccccccc; Contract: project 1: the contract tests failed \(cccccccccccc-p1-[0-9a-f]{6}\.log\); logs in contract-runs\/ in the factory home$/,
    );
    sends = true;
    pass(true, targets, notifyLead);
    expect(told).toHaveLength(2);
    pass(true, targets, notifyLead);
    expect(told).toHaveLength(2);
  });

  test('a red pull request tells nobody: its own status holds it', () => {
    switchOn();
    world.pulls = [pull()];
    world.testCode = 1;
    const told: string[] = [];
    world.baseUnlisted = true;
    pass(true, targets, (message) => told.push(message) > 0);
    expect(told).toEqual([]);
  });

  test('a malformed pair line fails the head without running it', () => {
    switchOn();
    world.pulls = [pull({ body: 'Contract pair: project-3#1' })];
    pass();
    expect(contractProblem(readContractState(root), HEAD)?.problem).toBe(
      'Contract: project 1 failed on aaaaaaaa',
    );
    expect(statuses().map((call) => call.args.join(' '))).toContain(
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=failure -f context=Contract: project 1 -f description=failed: Contract pair line`,
    );
  });
});

describe("a failed suite and the project's default branch", () => {
  const MOVED = sha('e');
  const AGAIN = sha('9');
  const result = (head: string, lane: Lane = 'pulls') =>
    readContractState(root, lane).heads[head]!.results['Contract: project 1'];
  const symrefReads = () =>
    world.calls.filter(
      (call) =>
        call.command === 'git' &&
        call.args.join(' ') === `ls-remote --symref -- ${targets[0]!.url} HEAD`,
    );

  test("runs a failed head again once the project's branch moves, and its status follows the new run", () => {
    switchOn();
    world.pulls = [pull()];
    world.baseUnlisted = true;
    world.testCode = 1;
    pass();
    expect(result(HEAD)).toMatchObject({ state: 'failed', project: PROJECT });
    // The project lands the change its contract test needed.
    world.projectAt = MOVED;
    world.testCode = 0;
    world.calls = [];
    const { lines } = pass();
    expect(testRuns()).toHaveLength(1);
    expect(lines).toContain(
      `contract-runs: pr:7 at aaaaaaaa: Contract: project 1 runs again, it failed on the project's default branch at dddddddd, which is now at eeeeeeee (project rerun 1 of ${PROJECT_RERUNS})`,
    );
    // The aggregate follows the cleared suite at once, not only once it ends.
    expect(statuses().map((call) => call.args.join(' '))).toEqual([
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=pending -f context=Contract: project 1 -f description=running`,
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=pending -f context=Contract runs -f description=running`,
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=success -f context=Contract: project 1 -f description=passed`,
      `api -X POST repos/${REPO}/statuses/${HEAD} -f state=success -f context=Contract runs -f description=passed`,
    ]);
    expect(result(HEAD)).toMatchObject({ state: 'passed', project: MOVED });
    expect(contractProblem(readContractState(root), HEAD)).toBeNull();
    // The run's log names the project commit it ran on and why it ran again.
    const log = readFileSync(
      join(root, CONTRACT_RUNS_LOGS, result(HEAD)!.log!),
      'utf8',
    );
    expect(log).toContain(
      `runs again: it failed on the project's default branch at ${PROJECT}, which moved to ${MOVED}`,
    );
    expect(log).toContain(`project: trunk at ${MOVED}`);
  });

  test('does not run a failed head again while the branch has not moved, and reads the branch only for a failure it could rerun', () => {
    switchOn();
    world.pulls = [pull()];
    world.baseUnlisted = true;
    pass();
    // A passed head never reads the branch.
    world.calls = [];
    pass();
    expect(symrefReads()).toEqual([]);
    world.pulls = [pull({ headRefOid: OLD_HEAD })];
    world.mergedHead = OLD_HEAD;
    world.testCode = 1;
    pass();
    expect(testRuns()).toHaveLength(1);
    world.calls = [];
    const { lines } = pass();
    expect(testRuns()).toEqual([]);
    expect(statuses()).toEqual([]);
    expect(symrefReads()).toHaveLength(1);
    expect(lines).toEqual([]);
    expect(result(OLD_HEAD)).toMatchObject({ state: 'failed' });
  });

  test('runs a failed head again at most once per project commit, and the base branch too', () => {
    switchOn();
    world.pulls = [pull()];
    world.testCode = 1;
    const told: string[] = [];
    pass(true, targets, (message) => told.push(message) > 0);
    expect(testRuns()).toHaveLength(2);
    world.projectAt = MOVED;
    world.calls = [];
    pass(true, targets, (message) => told.push(message) > 0);
    // Both still fail on the moved branch, and the lead heard once of main.
    expect(testRuns()).toHaveLength(2);
    expect(result(HEAD)).toMatchObject({ state: 'failed', project: MOVED });
    expect(result(MAIN)).toMatchObject({ state: 'failed', project: MOVED });
    expect(told).toHaveLength(1);
    world.calls = [];
    pass();
    expect(testRuns()).toEqual([]);
    // A run whose fetch got another commit than the branch read showed is
    // not run again for the commit the read showed.
    world.projectAt = AGAIN;
    world.projectFetched = sha('5');
    world.calls = [];
    pass();
    expect(testRuns()).toHaveLength(2);
    expect(result(HEAD)).toMatchObject({ project: sha('5') });
    expect(
      readContractState(root).heads[HEAD]!.projectReruns?.[
        'Contract: project 1'
      ],
    ).toMatchObject({ from: MOVED, to: AGAIN });
    world.calls = [];
    pass();
    expect(testRuns()).toEqual([]);
  });

  test('a suite judged on its starved runs gets its starved reruns again when it runs again for a moved branch', () => {
    switchOn();
    world.pulls = [pull()];
    world.baseUnlisted = true;
    world.testCode = 1;
    world.pace = paced(5);
    for (let run = 0; run <= STARVED_RERUNS; run += 1) pass();
    expect(result(HEAD)).toMatchObject({
      state: 'failed',
      reason: `the contract tests failed while the host starved them, in ${STARVED_RERUNS + 1} runs`,
    });
    world.projectAt = MOVED;
    world.calls = [];
    const { lines } = pass();
    const attempts = readContractState(root).runs!;
    expect(attempts.at(-1)).toMatchObject({
      rerunOf: attempts.at(-2)!.log,
      rerunKind: 'project',
    });
    expect(contractWaitLine(root, new Date())).toContain(
      `${STARVED_RERUNS} starvation reruns`,
    );
    expect(testRuns()).toHaveLength(1);
    // Starved again: not judged, it runs again in a later pass.
    expect(
      lines.filter((line) =>
        line.includes('its tests failed while the host starved them'),
      ),
    ).toHaveLength(1);
    expect(result(HEAD)).toBeUndefined();
    expect(contractProblem(readContractState(root), HEAD)).toEqual({
      problem: 'the contract runs are still running on aaaaaaaa',
      awaiting: true,
    });
  });

  test('a pass without writes only says it would run a moved failure again', () => {
    switchOn();
    world.pulls = [pull()];
    world.baseUnlisted = true;
    world.testCode = 1;
    pass();
    world.projectAt = MOVED;
    world.calls = [];
    const { lines } = pass(false);
    expect(lines).toEqual([
      `contract-runs: pr:7 at aaaaaaaa: Contract: project 1 would run again, it failed on the project's default branch at dddddddd, which is now at eeeeeeee (project rerun 1 of ${PROJECT_RERUNS})`,
    ]);
    expect(testRuns()).toEqual([]);
    expect(statuses()).toEqual([]);
  });

  test(`runs a failed head again for a moved branch ${PROJECT_RERUNS} times at most, then leaves the failure and reads the branch no more for it`, () => {
    switchOn();
    world.pulls = [pull()];
    world.baseUnlisted = true;
    world.testCode = 1;
    pass();
    for (let rerun = 1; rerun <= PROJECT_RERUNS; rerun += 1) {
      world.projectAt = sha(String(rerun));
      world.calls = [];
      const { lines } = pass();
      expect(testRuns()).toHaveLength(1);
      expect(lines.at(0)).toMatch(
        new RegExp(`\\(project rerun ${rerun} of ${PROJECT_RERUNS}\\)$`),
      );
      expect(result(HEAD)).toMatchObject({
        state: 'failed',
        project: sha(String(rerun)),
      });
    }
    world.projectAt = MOVED;
    world.calls = [];
    const { lines } = pass();
    expect(testRuns()).toEqual([]);
    expect(statuses()).toEqual([]);
    expect(symrefReads()).toEqual([]);
    expect(lines).toEqual([]);
    expect(contractProblem(readContractState(root), HEAD)).toEqual({
      problem: 'Contract: project 1 failed on aaaaaaaa',
      awaiting: false,
    });
  });

  test("a pass that cannot read the project's branch keeps the failure as it is", () => {
    switchOn();
    // The pull request and the base branch.
    world.pulls = [pull()];
    world.testCode = 1;
    pass(true, targets, () => true);
    expect(testRuns()).toHaveLength(2);
    world.projectUnreadable = true;
    world.calls = [];
    const { lines } = pass(true, targets, () => true);
    expect(testRuns()).toEqual([]);
    expect(statuses()).toEqual([]);
    // Read once for the pass, however many heads failed.
    expect(symrefReads()).toHaveLength(1);
    expect(lines).toEqual([
      "contract-runs: Contract: project 1: cannot read the project's default branch, so no suite that failed against it runs again this pass",
    ]);
    expect(contractProblem(readContractState(root), HEAD)).toEqual({
      problem: 'Contract: project 1 failed on aaaaaaaa',
      awaiting: false,
    });
  });

  test('a suite paired with a project pull request does not run again when the branch moves', () => {
    switchOn();
    world.pulls = [pull({ body: 'Contract pair: project-1#12' })];
    world.baseUnlisted = true;
    world.testCode = 1;
    pass();
    expect(result(HEAD)).toMatchObject({ state: 'failed' });
    world.projectAt = MOVED;
    world.calls = [];
    pass();
    expect(testRuns()).toEqual([]);
    expect(symrefReads()).toEqual([]);
  });

  test('a failed queue draft, which has left the queue, does not run again when the branch moves', () => {
    switchOn();
    world.pulls = [
      pull({
        number: 12,
        headRefOid: sha('2'),
        headRefName: 'mergify/merge-queue/a',
        isDraft: true,
        author: BOT,
        title: DRAFT_TITLE(7),
      }),
      pull(),
    ];
    world.headOf = () => sha('2');
    world.testCode = 1;
    pass(true, targets, undefined, 'queue');
    expect(result(sha('2'), 'queue')).toMatchObject({
      state: 'failed',
      project: PROJECT,
    });
    world.projectAt = MOVED;
    world.calls = [];
    pass(true, targets, undefined, 'queue');
    expect(testRuns()).toEqual([]);
    expect(symrefReads()).toEqual([]);
  });
});

describe('projectRerun', () => {
  const failed = {
    state: 'failed' as const,
    at: '2026-12-23T10:00:00Z',
    project: PROJECT,
  };
  test('names the moved commit only for an unpaired failure with a recorded project commit', () => {
    let reads = 0;
    const at = (head: string | null) => () => {
      reads += 1;
      return head;
    };
    expect(projectRerun(failed, '', at(sha('e')))).toBe(sha('e'));
    expect(projectRerun(failed, '', at(PROJECT))).toBeNull();
    expect(projectRerun(failed, '', at(null))).toBeNull();
    expect(projectRerun(failed, '', at('not a sha'))).toBeNull();
    expect(projectRerun(failed, '', at(sha('e')), { to: sha('e') })).toBeNull();
    expect(reads).toBe(5);
    expect(
      projectRerun(failed, '', at(sha('e')), {
        to: sha('5'),
        count: PROJECT_RERUNS - 1,
      }),
    ).toBe(sha('e'));
    expect(reads).toBe(6);
    expect(
      projectRerun(failed, '', at(sha('e')), {
        to: sha('5'),
        count: PROJECT_RERUNS,
      }),
    ).toBeNull();
    expect(projectRerun(failed, 'refs/pull/12/merge', at(sha('e')))).toBeNull();
    expect(
      projectRerun({ ...failed, state: 'passed' }, '', at(sha('e'))),
    ).toBeNull();
    expect(projectRerun(undefined, '', at(sha('e')))).toBeNull();
    expect(
      projectRerun({ ...failed, project: undefined }, '', at(sha('e'))),
    ).toBeNull();
    // None of those needed the branch.
    expect(reads).toBe(6);
  });
});

test('the status line is empty while no fork waits, and counts one held fork alone', () => {
  const dir = testTempDir('contract-forks-');
  expect(contractForksLine(dir)).toBeNull();
  writeFileSync(
    join(dir, stateFile('pulls')),
    JSON.stringify({
      version: 1,
      heads: {},
      forks: {
        9: { head: HEAD, updatedAt: 'u', hold: 'held' },
        10: { head: HEAD, updatedAt: 'u', hold: null },
      },
    }),
  );
  expect(contractForksLine(dir)).toBe(
    "Contract runs: 1 fork pull request held for G6 and the lead's release",
  );
});

test("GitHub's list is read to its last page, a repeat dropped: a head whose repository is gone is a fork's, and the queue bot is named as gh names it", () => {
  const calls: string[][] = [];
  const draft = {
    number: 5,
    draft: true,
    title: 'merge queue: embarking #3',
    body: '',
    updated_at: 'u5',
    created_at: 'c5',
    user: { login: 'mergify[bot]', type: 'Bot' },
    head: {
      sha: HEAD,
      ref: 'mergify/merge-queue/x',
      repo: { full_name: 'Owner/Factory' },
    },
  };
  const listed = listOpenPulls((command, args) => {
    calls.push([command, ...args]);
    return {
      code: 0,
      stdout: JSON.stringify([
        [draft],
        [
          {
            number: 6,
            draft: false,
            title: 'A change',
            body: null,
            updated_at: 'u6',
            created_at: 'c6',
            user: { login: 'someone', type: 'User' },
            head: { sha: OLD_HEAD, ref: 'x', repo: null },
          },
          // Opened between two page reads, so #5 moved onto this page too.
          { ...draft, title: 'a later copy' },
        ],
      ]),
      stderr: '',
    };
  }, REPO);
  expect(calls).toEqual([
    [
      'gh',
      'api',
      '--paginate',
      '--slurp',
      `repos/${REPO}/pulls?state=open&sort=created&direction=desc&per_page=100`,
    ],
  ]);
  expect(listed).toEqual([
    {
      number: 5,
      headRefOid: HEAD,
      headRefName: 'mergify/merge-queue/x',
      isDraft: true,
      isCrossRepository: false,
      body: '',
      updatedAt: 'u5',
      createdAt: 'c5',
      title: 'merge queue: embarking #3',
      author: BOT,
    },
    {
      number: 6,
      headRefOid: OLD_HEAD,
      headRefName: 'x',
      isDraft: false,
      isCrossRepository: true,
      body: '',
      updatedAt: 'u6',
      createdAt: 'c6',
      title: 'A change',
      author: { login: 'someone', is_bot: false },
    },
  ]);
  expect(isQueueDraft(listed[0]!)).toBe(true);
  // A draft-like branch whose head is not in this repository is no draft.
  expect(isQueueDraft({ ...listed[0]!, isCrossRepository: true })).toBe(false);
  expect(() =>
    listOpenPulls(
      () => ({ code: 0, stdout: '[{"number": 1}]', stderr: '' }),
      REPO,
    ),
  ).toThrow('not a list of pages');
  expect(() =>
    listOpenPulls(() => ({ code: 0, stdout: '[][]', stderr: '' }), REPO),
  ).toThrow('the pull request list is not JSON');
});

test(`the queue lane keeps a queued fork past the ${FORK_TRACK_LIMIT} newest, and reads no other fork`, () => {
  switchOn();
  const queued = pull({
    number: 900,
    headRefOid: sha('9'),
    isCrossRepository: true,
    createdAt: '2026-12-01T00:00:00Z',
  });
  const newer = Array.from({ length: FORK_TRACK_LIMIT + 5 }, (_, i) =>
    pull({
      number: 1000 + i,
      headRefOid: sha('f'),
      isCrossRepository: true,
      createdAt: `2026-12-23T00:${String(i).padStart(2, '0')}:00Z`,
    }),
  );
  const draft = pull({
    number: 12,
    headRefOid: HEAD,
    headRefName: 'mergify/merge-queue/a',
    isDraft: true,
    author: BOT,
    title: DRAFT_TITLE(900),
  });
  world.pulls = [draft, ...newer, queued];
  const { lines } = pass(true, targets, undefined, 'queue');
  const read = world.calls
    .flatMap((call) => call.args)
    .map((arg) => /issues\/(\d+)\/comments/.exec(arg)?.[1])
    .filter(Boolean)
    .map(Number);
  expect(read).toEqual([900]);
  expect(lines.join('\n')).not.toContain('is not in the open list');
  expect(lines.join('\n')).toContain('queue:12 at aaaaaaaa: held');
});

test('the queue lane lists nothing while no merge-queue branch exists', () => {
  switchOn();
  world.pulls = [pull()];
  const lister = (call: { command: string; args: string[] }) =>
    call.command === 'gh' &&
    call.args.some((arg) => arg.includes('pulls?state=open'));
  world.noQueueBranches = true;
  expect(pass(true, targets, undefined, 'queue').ok).toBe(true);
  expect(world.calls.some(lister)).toBe(false);
  // With one, it lists as before.
  world.noQueueBranches = false;
  world.calls = [];
  pass(true, targets, undefined, 'queue');
  expect(world.calls.some(lister)).toBe(true);
  // A failed look, even with an empty answer, lists as before too.
  world.noQueueBranches = true;
  world.queueBranchesFail = true;
  world.calls = [];
  pass(true, targets, undefined, 'queue');
  expect(
    world.calls.some(
      (call) =>
        call.command === 'git' &&
        call.args.includes('refs/heads/mergify/merge-queue/*'),
    ),
  ).toBe(true);
  expect(world.calls.some(lister)).toBe(true);
});

test(`the ${FORK_TRACK_LIMIT} newest forks are tracked, by creation, whatever their update time`, () => {
  const forks = Array.from({ length: FORK_TRACK_LIMIT + 1 }, (_, i) =>
    pull({
      number: 100 + i,
      isCrossRepository: true,
      createdAt: `2026-12-${String(1 + i).padStart(2, '0')}T00:00:00Z`,
      // The oldest was updated last: that does not keep it tracked.
      updatedAt: i === 0 ? '2026-12-31T00:00:00Z' : '2026-12-23T00:00:00Z',
    }),
  );
  const tracked = trackedForks([...forks, pull({ number: 1 })]);
  expect(tracked.size).toBe(FORK_TRACK_LIMIT);
  expect(tracked.has(100)).toBe(false);
  expect(tracked.has(1)).toBe(false);
  expect(tracked.has(120)).toBe(true);
});

test("the merge job condition names a waiting head's place in the last order, counting only heads that still owe runs (issue 316)", () => {
  const record = (results: HeadRecord['results'], posted?: string) => ({
    subject: 'pr:7',
    pairs: '{}',
    contexts: ['Contract: project 1'],
    results,
    ...(posted ? { posted: { 'Contract: project 1': posted } } : {}),
    at: '',
  });
  const passed = {
    'Contract: project 1': { state: 'passed' as const, at: '' },
  };
  const state: ContractState = {
    version: 1,
    heads: {
      [sha('1')]: record(passed),
      [sha('2')]: record({}, 'running'),
    },
    order: [sha('1'), sha('2'), sha('3'), HEAD],
  };
  // One done ahead counts for nothing; one running and one not run yet do.
  expect(contractProblem(state, HEAD)?.problem).toBe(
    'the contract runs are queued on aaaaaaaa, 2 heads ahead',
  );
  expect(contractProblem(state, sha('3'))?.problem).toBe(
    'the contract runs are queued on 33333333, 1 head ahead',
  );
  // First of those owing and started: running, whatever its place.
  expect(contractProblem(state, sha('2'))).toEqual({
    problem: 'the contract runs are still running on 22222222',
    awaiting: true,
  });
  // A head that started and has heads ahead again waits for them.
  state.order = [sha('3'), sha('2')];
  expect(contractProblem(state, sha('2'))?.problem).toBe(
    'the contract runs are queued on 22222222, 1 head ahead',
  );
  // A state from before the order was kept, or a malformed one, names none.
  delete state.order;
  expect(contractProblem(state, sha('3'))?.problem).toBe(
    'the contract runs have not run on 33333333',
  );
  // A malformed record ahead owes runs, and reading it throws nothing.
  state.order = [sha('4'), sha('3')];
  (state.heads as Record<string, unknown>)[sha('4')] = { contexts: 'x' };
  expect(contractProblem(state, sha('3'))?.problem).toBe(
    'the contract runs are queued on 33333333, 1 head ahead',
  );
  (state as { order?: unknown }).order = 'x';
  expect(contractProblem(state, sha('3'))?.problem).toBe(
    'the contract runs have not run on 33333333',
  );
});

test('the merge job condition: nothing run yet waits, no targets pass', () => {
  expect(contractProblem(emptyContractState(), HEAD)).toEqual({
    problem: 'the contract runs have not run on aaaaaaaa',
    awaiting: true,
  });
  expect(
    contractProblem(
      {
        version: 1,
        heads: {
          [HEAD]: {
            subject: 'pr:7',
            pairs: '{}',
            contexts: [],
            results: {},
            at: '',
          },
        },
      },
      HEAD,
    ),
  ).toBeNull();
});

describe('one contract run at a time, a queue draft first', () => {
  const contractModule = fileURLToPath(
    new URL('../contract-runs.ts', import.meta.url),
  );
  /**
   * Another process takes a turn as `lane` and keeps it for `ms`, as the
   * other lane's run does, and writes when it lets go, just before it does.
   */
  async function holdTurn(lane: Lane, ms: number) {
    const held = join(root, 'turn-held');
    const released = join(root, 'turn-released');
    const holder = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `import { takeTurn } from ${JSON.stringify(contractModule)};
import { writeFileSync } from 'node:fs';
const release = takeTurn(${JSON.stringify(root)}, ${JSON.stringify(lane)});
if (!release) process.exit(3);
writeFileSync(${JSON.stringify(held)}, '');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});
writeFileSync(${JSON.stringify(released)}, String(Date.now()));
release();`,
      ],
      { stdio: 'ignore', env: process.env },
    );
    const done = new Promise<number | null>((resolve) =>
      holder.on('exit', (code) => resolve(code)),
    );
    const deadline = Date.now() + 15_000;
    while (!existsSync(held) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    expect(existsSync(held)).toBe(true);
    return {
      done,
      releasedAt: () => Number(readFileSync(released, 'utf8')),
    };
  }
  /** A lock another live process holds, without a process of its own. */
  const holdOther = (name: string) =>
    takeLock(join(root, name), { self: { pid: process.pid, start: '' } });
  const queueDraft = () =>
    pull({
      number: 30,
      headRefOid: HEAD,
      headRefName: 'mergify/merge-queue/abc',
      isDraft: true,
      author: BOT,
      title: DRAFT_TITLE(7),
    });
  const running = () =>
    statuses().filter(
      (call) =>
        call.args.includes('context=Contract: project 1') &&
        call.args.includes('description=running'),
    );

  test('the queue run of an overlapping pair waits for the pulls run in flight to end, then runs', async () => {
    switchOn();
    world.pulls = [queueDraft(), pull({ number: 7, headRefOid: sha('7') })];
    const holder = await holdTurn('pulls', 1500);
    const { ok, lines } = pass(true, targets, undefined, 'queue');
    expect(ok).toBe(true);
    expect(await holder.done).toBe(0);
    expect(world.testedAt).toHaveLength(1);
    expect(world.testedAt![0]).toBeGreaterThanOrEqual(holder.releasedAt());
    expect(lines).toContain(
      `contract-runs: queue:30 at ${HEAD.slice(0, 8)}: Contract: project 1 passed`,
    );
    // The turn is free again for the next run.
    takeTurn(root, 'pulls')!();
  }, 30_000);

  test('a pulls run does not start while a queue run has the turn, and a later pass runs it', async () => {
    switchOn();
    world.pulls = [pull()];
    const holder = await holdTurn('queue', 3000);
    const first = pass();
    expect(testRuns()).toHaveLength(0);
    expect(running()).toHaveLength(0);
    expect(first.ok).toBe(true);
    expect(first.lines).toContain(
      'contract-runs: a queue draft has the next turn; the next pass goes on',
    );
    expect(await holder.done).toBe(0);
    world.calls = [];
    pass();
    // The base branch and the pull request.
    expect(testRuns()).toHaveLength(2);
  }, 30_000);

  test('a pulls run does not start while a queue run waits for its turn', () => {
    switchOn();
    world.pulls = [pull()];
    const release = holdOther(QUEUE_NEXT_LOCK);
    const { lines } = pass();
    expect(testRuns()).toHaveLength(0);
    expect(running()).toHaveLength(0);
    expect(lines).toContain(
      'contract-runs: a queue draft has the next turn; the next pass goes on',
    );
    release();
    world.calls = [];
    pass();
    expect(testRuns()).toHaveLength(2);
  });

  test('a queue draft reserves capacity while still waiting for the active suite', () => {
    switchOn();
    markScratch();
    world.pulls = [queueDraft(), pull({ number: 7, headRefOid: sha('7') })];
    const release = holdOther(TURN_LOCK);
    let seen = false;
    // Give the first holder check the full turn window, even on a busy host.
    const timeoutMs = 50;
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const pause = vi.spyOn(Atomics, 'wait').mockImplementation(() => {
      now += timeoutMs + 1;
      if (
        existsSync(join(root, QUEUE_NEXT_LOCK)) &&
        existsSync(join(root, TURN_LOCK))
      )
        seen = contractDue(scratch);
      return 'timed-out';
    });
    try {
      pass(true, targets, undefined, 'queue', timeoutMs);
      expect(seen).toBe(true);
      expect(testRuns()).toHaveLength(0);
    } finally {
      pause.mockRestore();
      clock.mockRestore();
      release();
    }
    expect(contractDue(scratch)).toBe(false);
  });

  test('a waiting queue draft reports its age and clears the wait when the draft disappears', () => {
    switchOn();
    world.pulls = [queueDraft(), pull({ number: 7, headRefOid: sha('7') })];
    const release = holdOther(TURN_LOCK);
    try {
      pass(true, targets, undefined, 'queue', 1);
      expect(
        contractWaitLine(root, new Date('2026-12-23T11:12:00Z')),
      ).toContain('queue:30 for 12 min');
    } finally {
      release();
    }
    expect(contractDue(scratch)).toBe(false);
    world.noQueueBranches = true;
    pass(true, targets, undefined, 'queue');
    expect(contractWaitLine(root, new Date())).toBeNull();
  });

  test('a queue run that waited its time for the turn runs nothing and ends its pass for a later tick', () => {
    switchOn();
    world.pulls = [
      queueDraft(),
      pull({
        number: 31,
        headRefOid: sha('3'),
        headRefName: 'mergify/merge-queue/def',
        isDraft: true,
        author: BOT,
        title: DRAFT_TITLE(8),
      }),
      pull({ number: 7, headRefOid: sha('7') }),
      pull({ number: 8, headRefOid: sha('8') }),
    ];
    const release = holdOther(TURN_LOCK);
    const { lines } = pass(true, targets, undefined, 'queue', 50);
    expect(testRuns()).toHaveLength(0);
    expect(running()).toHaveLength(0);
    // One wait: the later draft does not wait again, nor run before this one.
    expect(lines.filter((line) => line.includes('has the turn'))).toEqual([
      `contract-runs: queue:30 at ${HEAD.slice(0, 8)}: Contract: project 1 waits, another contract run still has the turn`,
    ]);
    // It let go of its claim: a queue run no longer waiting holds off no
    // pulls run.
    takeLock(join(root, QUEUE_NEXT_LOCK), { timeoutMs: 1 })();
    release();
    world.calls = [];
    pass(true, targets, undefined, 'queue');
    expect(testRuns()).toHaveLength(1);
  });

  test('a queue run waiting for the turn keeps its claim on it, so no pulls run gets in first', async () => {
    const release = holdOther(TURN_LOCK);
    const got = join(root, 'queue-got-turn');
    const waiter = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `import { takeTurn } from ${JSON.stringify(contractModule)};
import { writeFileSync } from 'node:fs';
const release = takeTurn(${JSON.stringify(root)}, 'queue', { waitMs: 20000 });
if (!release) process.exit(3);
writeFileSync(${JSON.stringify(got)}, '');
release();`,
      ],
      { stdio: 'ignore', env: process.env },
    );
    const done = new Promise<number | null>((resolve) =>
      waiter.on('exit', (code) => resolve(code)),
    );
    const claim = join(root, QUEUE_NEXT_LOCK, 'owner');
    const claimant = () => {
      try {
        return (JSON.parse(readFileSync(claim, 'utf8')) as { pid: number }).pid;
      } catch {
        return undefined;
      }
    };
    const deadline = Date.now() + 15_000;
    while (claimant() !== waiter.pid && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    // The claim names the waiting queue run, and a pulls run is refused.
    expect(claimant()).toBe(waiter.pid);
    expect(existsSync(got)).toBe(false);
    expect(takeTurn(root, 'pulls')).toBeNull();
    release();
    expect(await done).toBe(0);
    expect(existsSync(got)).toBe(true);
    takeTurn(root, 'pulls')!();
  }, 30_000);

  test('a pulls run never waits for the turn, and a queue run takes it once free', () => {
    const release = holdOther(TURN_LOCK);
    const started = Date.now();
    expect(takeTurn(root, 'pulls')).toBeNull();
    expect(takeTurn(root, 'queue', { waitMs: 50 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
    release();
    const queue = takeTurn(root, 'queue');
    expect(queue).not.toBeNull();
    expect(takeTurn(root, 'pulls')).toBeNull();
    queue!();
    takeTurn(root, 'pulls')!();
  });
});
