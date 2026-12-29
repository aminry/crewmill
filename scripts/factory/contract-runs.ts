// `crewmill contract-runs [--write]`: the installation, not public CI, runs
// each project's contract suite against the factory's own pull requests
// (README, "Working on the factory").
//
// A public factory repository cannot give its CI a project's deploy key, and
// its logs would show a private project's tests to anyone. So the factory's
// own project on an installation runs them here instead, from clean scratch
// clones, as `stage-contract.sh` and `pnpm test:contract` describe:
//
//   - for each open pull request of the factory from a branch of its own
//     repository (never a fork's: its code would run as the owner) and for the
//     factory's base branch, at most once per head, closest to landing
//     first (workItems);
//   - against each other enabled project of the installation, in the
//     registry's order, numbered `Contract: project <n>`, at the project's
//     default branch or the merge ref a `Contract pair:` line names;
//   - a head that changes only documentation or GitHub settings is "not
//     affected" and runs nothing;
//   - a suite that fails while the host starved it (host-pace.ts) is not
//     judged: it runs again, up to STARVED_RERUNS times; a queue draft's at
//     once and only while the rerun fits before the merge queue's check
//     timeout (rerunSlack), else it is judged on its starved run;
//   - a suite that failed on a pull request or the base branch against the
//     project's default branch runs again once that branch has moved, at most
//     once per project commit and PROJECT_RERUNS times (projectRerun): the
//     project may have landed the change its contract test needed.
//
// It posts a commit status per project with only the context and one word
// (running, passed, failed, not affected), never log text, the project's name
// or a link, and keeps the full output in `contract-runs/` in the factory
// home, readable only by the owner. The merge job requires every project to
// have passed, or been not affected, on the exact head while
// `contract-runs.on` is in the factory home (contractProblem); the same file
// lets this job run at all. Dry otherwise: it prints what it would run.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { memoryHold } from './host-pressure.ts';
import { hostReadings } from './host-readings.ts';
import { reserveContract, suiteGate } from './contract-priority.ts';
import { createHash } from 'node:crypto';
import {
  memoryStarvation,
  hostEvidence,
  paceSummary,
  startPace,
  starved,
  worstTestStretch,
  type StartPace,
} from './host-pace.ts';
import type { Runner, RunResult } from './runner.ts';
import { LockBusyError, takeLock, type LockOptions } from './lock.ts';
import { forkHold, readComments } from './fork-release.ts';
import type { Project } from './project-types.ts';
import { FACTORY, G6_NAME } from './project.ts';
import { contractPairs } from '../ci/contract-projects.ts';
import { queueDraftMembers } from '../ci/queue-draft.ts';
import {
  CONTRACT_TEST_FILE,
  parseTestTimes,
  recordTestTimes,
  TEST_NAME_MAX,
  TEST_TIME_PREFIX,
} from './contract-times.ts';

export const CONTRACT_RUNS_STATE = 'contract-runs.json';
export const CONTRACT_QUEUE_STATE = 'contract-runs-queue.json';

/**
 * The two lanes, each a process with a lock and a state file of its own:
 * `queue` runs only the merge queue's drafts and starts on every tick one is
 * waiting, so a draft never waits behind pull requests; `pulls` runs pull
 * requests and the base branch, at most PULL_HEADS_PER_PASS heads a pass.
 * Their runs take turns (takeTurn): one suite at a time, a draft first.
 */
export type Lane = 'queue' | 'pulls';
export const laneLock = (lane: Lane) =>
  lane === 'queue' ? 'contract-runs-queue.lock' : 'contract-runs.lock';
/** Heads a `pulls` pass starts runs for; the rest wait for the next pass. */
export const PULL_HEADS_PER_PASS = 3;
export const CONTRACT_RUNS_SWITCH = 'contract-runs.on';
export const CONTRACT_RUNS_LOGS = 'contract-runs';
/**
 * The one status over every project that the merge queue requires
 * (.mergify.yml): passed when each passed or was not affected, failed when
 * one failed, running until then.
 */
export const CONTRACT_RUNS_CONTEXT = 'Contract runs';
/** Logs kept, newest first. */
export const LOGS_KEPT = 200;
/** Heads kept in the state besides the ones still open. */
const HEADS_KEPT = 200;
/** No new run starts once a pass has taken this long. */
export const PASS_BUDGET_MS = 20 * 60_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const TEST_TIMEOUT_MS = 20 * 60_000;
/**
 * How many more times a head's suite runs after it failed while the host
 * starved it. A failure a quiet host shows is judged at once; one the host
 * keeps starving is judged on its last run, with the starving in its reason.
 */
export const STARVED_RERUNS = 2;
/**
 * The merge queue's `checks_timeout` (.mergify.yml, every queue rule): Mergify
 * takes a draft whose checks are still pending this long after it opened out
 * of the queue, without a reason anyone can act on.
 */
export const QUEUE_CHECKS_TIMEOUT_MS = 60 * 60_000;
/**
 * Kept free before a draft's check timeout beyond its runs' own length: the
 * status reaching Mergify, and a run somewhat slower than the last.
 */
export const QUEUE_TIMEOUT_MARGIN_MS = 5 * 60_000;
const TYPECHECK_TIMEOUT_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 5 * 60_000;

const SHA = /^[0-9a-f]{40}$/;
/** A wait as the pulls lane writes it (`toISOString`). */
const WAIT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A project whose suite runs: its place gives the status its name. */
export interface ContractTarget {
  /** `Contract: project <n>`, the only name anything public shows. */
  context: string;
  /** `owner/name`, for `Contract pair:` lines; never posted. */
  repo: string;
  /** Where its checkout fetches from (the project checkout's origin). */
  url: string;
}

export type ResultState = 'passed' | 'failed' | 'skipped';

export interface ContractResult {
  state: ResultState;
  at: string;
  /** Why, in words that name no project: for the log and the merge job. */
  reason?: string;
  /** The factory merge tree and the project commit it ran on. */
  factory?: string;
  project?: string;
  log?: string;
  /**
   * The first test the suite reported failing, as `<file> > <name>`, checked
   * by firstFailingTest: the contract notices (contract-notices.ts) name it.
   */
  test?: string;
}

export interface HeadRecord {
  /** `pr:<n>` or the base branch. */
  subject: string;
  /** The `Contract pair:` refs it was run with, so a body change runs it again. */
  pairs: string;
  /** Every target's context when it was planned. */
  contexts: string[];
  results: Record<string, ContractResult>;
  /** Statuses already posted, by context, so a pass posts each once. */
  posted?: Record<string, string>;
  /** When the lead was told of a red run on the base branch. */
  incident?: string;
  /** Why this head is held and ran nothing (a fork's, fork-release.ts). */
  held?: string;
  /** By context: the runs that failed while the host starved them. */
  starved?: Record<string, number>;
  /**
   * By context: the last run the host starved, until the context has a
   * result: its result, judged as it is when no rerun fits before a queue
   * draft's check timeout, and how long it took.
   */
  lastStarved?: Record<string, { result: ContractResult; ms: number }>;
  /**
   * By context: the last time a failed suite was run again because the
   * project's default branch moved (projectRerun), from the project commit it
   * failed on to the one the branch was at, so it runs again at most once per
   * project commit, and how many times it has, at most PROJECT_RERUNS.
   */
  projectReruns?: Record<
    string,
    { from: string; to: string; at: string; count?: number; log?: string }
  >;
  at: string;
}

/** A fork's hold as last read, kept until its head or its update time moves. */
export interface ForkHoldRecord {
  head: string;
  updatedAt: string;
  /** Why it is held, or null once cleared (fork-release.ts). */
  hold: string | null;
}

interface ContractAttempt {
  head: string;
  context: string;
  log: string;
  start: string;
  end: string;
  /** One-minute load at test start, or at staging if setup failed. */
  load1: number;
  /** Wall time divided by CPU time over the slowest measured stretch. */
  slowest: number | null;
  host?: ReturnType<typeof hostEvidence>;
  update?: 'recent' | 'during' | 'none';
  /** A slow stretch counts even when the tests passed. */
  starved: boolean;
  state: 'failed' | 'passed';
  rerunOf?: string;
  rerunKind?: 'starved' | 'project';
}

export interface ContractState {
  /** Last 250 suites on this lane, including attempts before a final result. */
  runs?: ContractAttempt[];
  /** Approved heads and queue drafts seen on the last successful list. */
  landings?: Record<string, { subject: string; since: string }>;
  version: 1;
  heads: Record<string, HeadRecord>;
  /**
   * By pull request number. A verdict or a release is a new comment, which
   * moves the pull request's update time, so an unchanged one needs no read.
   */
  forks?: Record<string, ForkHoldRecord>;
  /** Open fork pull requests past FORK_TRACK_LIMIT at the last pass, for `crewmill status`. */
  untrackedForks?: number;
  /**
   * The pulls lane's open pull request heads, each with when a pass first
   * listed it: within a class the longest wait runs first (workItems).
   */
  waiting?: Record<string, string>;
  /**
   * The `pulls` lane's heads in the order its last pass took them (the base
   * branch and pull requests, held ones left out), so contractProblem can say
   * how many heads still owe runs ahead of one that waits its turn.
   */
  order?: string[];
}

/**
 * Comment reads of forks a pass makes at most: anyone can open fork pull
 * requests, and every session shares one API budget (AGENTS.md). A fork not
 * read stays held.
 */
export const FORK_READS_PER_PASS = 10;

export const emptyContractState = (): ContractState => ({
  version: 1,
  heads: {},
});

/** Each lane keeps its own state, so the two never overwrite each other. */
export const stateFile = (lane: Lane) =>
  lane === 'queue' ? CONTRACT_QUEUE_STATE : CONTRACT_RUNS_STATE;

export function readContractState(
  root: string,
  lane: Lane = 'pulls',
): ContractState {
  try {
    const value = JSON.parse(
      readFileSync(join(root, stateFile(lane)), 'utf8'),
    ) as ContractState;
    if (
      value?.version === 1 &&
      value.heads &&
      typeof value.heads === 'object' &&
      !Array.isArray(value.heads)
    )
      return value;
  } catch {
    // Missing or unreadable: nothing has run.
  }
  return emptyContractState();
}

function writeContractState(root: string, state: ContractState, lane: Lane) {
  const file = join(root, stateFile(lane));
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}

/** Whether a record has a final result for every target it planned. */
export const recordComplete = (record: HeadRecord) =>
  record.contexts.every((context) => record.results[context]);

/** What a head's runs are planned for: the targets and the body's pair lines. */
export interface ContractPlan {
  contexts: string[];
  /** The pair refs as JSON, or `error:<why>` for a malformed pair line. */
  pairs: string;
}

export function contractPlan(
  body: string,
  targets: readonly ContractTarget[],
): ContractPlan {
  let pairs: string;
  try {
    pairs = JSON.stringify(pairRefs(body, targets));
  } catch (error) {
    pairs = `error:${error instanceof Error ? error.message : String(error)}`;
  }
  return { contexts: targets.map((target) => target.context), pairs };
}

/**
 * A queue draft's plan: the pair lines of every pull request it holds, since
 * it holds their code. A draft holding a fork's open pull request that is not
 * released at its current head (fork-release.ts) fails with FORK_BATCH and
 * runs nothing; contractRuns holds such a draft first, so this is the second
 * guard. A member that merged meanwhile is on the base branch,
 * and its project side is meant to land right after it, so it pairs nothing.
 * A member that cannot be read, none at all, or two members pairing one
 * project differently fail the plan. With `keepMerged`, a merged member's
 * pair lines count as when it was open.
 */
export function batchPlan(
  members: readonly BatchMember[],
  targets: readonly ContractTarget[],
  { keepMerged = false }: { keepMerged?: boolean } = {},
): ContractPlan {
  const contexts = targets.map((target) => target.context);
  const fail = (why: string): ContractPlan => ({
    contexts,
    pairs: `error:${why}`,
  });
  if (!members.length) return fail('the queue draft names no pull request');
  // Before any pair line: a fork's code never runs here, whatever it pairs.
  if (
    members.some(
      (member) =>
        !member.merged &&
        member.body !== null &&
        member.isCrossRepository !== false &&
        !member.released,
    )
  )
    return fail(FORK_BATCH);
  const merged: Record<string, string> = Object.fromEntries(
    contexts.map((context) => [context, '']),
  );
  for (const member of members) {
    if (member.merged && !keepMerged) continue;
    const { number, body } = member;
    if (body === null) return fail(`#${number} of the batch is not open`);
    let refs: Record<string, string>;
    try {
      refs = pairRefs(body, targets);
    } catch (error) {
      return fail(
        `#${number}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const [context, ref] of Object.entries(refs)) {
      if (!ref) continue;
      if (merged[context] && merged[context] !== ref)
        return fail(
          `the batch pairs ${context} with ${merged[context]} and, in #${number}, with ${ref}`,
        );
      merged[context] = ref;
    }
  }
  return { contexts, pairs: JSON.stringify(merged) };
}

const samePlan = (record: HeadRecord, plan: ContractPlan) =>
  record.pairs === plan.pairs &&
  record.contexts.join('\n') === plan.contexts.join('\n');

/**
 * Why the contract runs do not pass `head`, or null; `awaiting` when they may
 * still: the merge job's condition while `contract-runs.on` is there. With
 * `plan`, a record run for other targets or other pair lines does not count.
 */
export function contractProblem(
  state: ContractState,
  head: string,
  plan?: ContractPlan,
): { problem: string; awaiting: boolean } | null {
  const short = head.slice(0, 8);
  const record = state.heads[head];
  const ahead = headsAhead(state, head);
  const queued = (count: number) =>
    `the contract runs are queued on ${short}, ${count ? `${count} head${count === 1 ? '' : 's'} ahead` : 'next in line'}`;
  if (!record)
    return {
      problem:
        ahead === null
          ? `the contract runs have not run on ${short}`
          : queued(ahead),
      awaiting: true,
    };
  if (record.held)
    return {
      problem: `the contract runs hold ${short}: ${record.held}`,
      awaiting: true,
    };
  if (plan && !samePlan(record, plan))
    return {
      problem: `the contract runs have not run on ${short} with the current projects and pair lines`,
      awaiting: true,
    };
  for (const context of record.contexts) {
    const result = record.results[context];
    if (result && result.state === 'failed')
      return { problem: `${context} failed on ${short}`, awaiting: false };
  }
  if (!recordComplete(record)) {
    // A pass that ran out of heads or time plans the next head it reaches
    // without starting a suite for it: that one still waits its turn.
    const started = record.contexts.some(
      (context) =>
        record.results[context] || record.posted?.[context] === 'running',
    );
    return {
      problem:
        ahead !== null && (ahead > 0 || !started)
          ? queued(ahead)
          : `the contract runs are still running on ${short}`,
      awaiting: true,
    };
  }
  return null;
}

/**
 * How many heads ahead of `head` in the `pulls` lane's last order still owe
 * runs (no record, or one without a result for every target), or null when
 * the last pass did not take it up.
 */
function headsAhead(state: ContractState, head: string): number | null {
  const order = Array.isArray(state.order) ? state.order : [];
  const at = order.indexOf(head);
  if (at < 0) return null;
  return order.slice(0, at).filter((other) => {
    const record = Object.hasOwn(state.heads, other)
      ? (state.heads[other] as HeadRecord | null)
      : undefined;
    // One the file holds malformed owes runs: it never throws here.
    return (
      !record ||
      typeof record !== 'object' ||
      !Array.isArray(record.contexts) ||
      !record.results ||
      typeof record.results !== 'object' ||
      !recordComplete(record)
    );
  }).length;
}

/** A queue draft as rerunSlack sees it. */
export interface DraftDue {
  /** When its check timeout takes it out of the queue (ms). */
  deadline: number;
  /** The runs it still owes before every target has a result. */
  runsOwed: number;
}

/**
 * How much time a rerun of a queue draft's starved suite leaves over, in ms,
 * with each run taking `runMs`, as long as the starved run took. `drafts`
 * holds, in the order they run, the draft itself, whose `runsOwed` counts the
 * rerun, then the drafts behind it. The draft's own runs must end
 * QUEUE_TIMEOUT_MARGIN_MS before its check timeout, and so must the runs of
 * each draft behind it that owes runs which would end in time without it: a
 * rerun never pushes another draft past its timeout. A rerun starts only
 * while this is above zero, and waits for its turn no longer than this;
 * otherwise the suite is judged on its starved run, before Mergify's timeout
 * would take a draft out with nothing to say why.
 */
export function rerunSlack(
  now: number,
  runMs: number,
  drafts: readonly DraftDue[],
): number {
  let end = now;
  let slack = Infinity;
  drafts.forEach(({ deadline, runsOwed }, index) => {
    end += runsOwed * runMs;
    const left = deadline - QUEUE_TIMEOUT_MARGIN_MS - end;
    // One behind that owes no run, or misses its timeout even without the
    // rerun, loses nothing to it.
    if (index === 0 || (runsOwed > 0 && left + runMs >= 0))
      slack = Math.min(slack, left);
  });
  return slack;
}

/**
 * How many times one head's suite for one project runs again because the
 * project's default branch moved (projectRerun): a head that fails for its
 * own reasons would otherwise run again on every commit a busy project lands,
 * each run holding the contract turn and a head slot of its pass. A project
 * that lands the change a head needs does so in one or two commits.
 */
export const PROJECT_RERUNS = 3;

/**
 * The commit a project's default branch is at now, as its `HEAD` names it,
 * or null when it cannot be read.
 */
export function projectBranchHead(run: Runner, url: string): string | null {
  const remote = run('git', ['ls-remote', '--symref', '--', url, 'HEAD'], {
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  if (remote.code || !/^ref: refs\/heads\/\S+\tHEAD$/m.test(remote.stdout))
    return null;
  return /^([0-9a-f]{40})\tHEAD$/m.exec(remote.stdout)?.[1] ?? null;
}

/**
 * The project commit a failed suite runs again for, or null (issue 265). A
 * project may land the change its contract test needed for a factory head on
 * its default branch rather than in a paired pull request, so a suite that
 * failed against that branch runs again once the branch is at another commit
 * than the one the run recorded, and once only for each such commit
 * (`last`, the previous rerun's), PROJECT_RERUNS times at most. A pass that cannot read the branch
 * (`branchHead` gives null) runs nothing again; `branchHead` is read only for
 * a failure it could rerun.
 */
export function projectRerun(
  result: ContractResult | undefined,
  pair: string,
  branchHead: () => string | null,
  last?: { to: string; count?: number },
): string | null {
  if (
    (last && (last.count ?? 1) >= PROJECT_RERUNS) ||
    result?.state !== 'failed' ||
    pair ||
    typeof result.project !== 'string' ||
    !SHA.test(result.project)
  )
    return null;
  const now = branchHead();
  return now && SHA.test(now) && now !== result.project && now !== last?.to
    ? now
    : null;
}

/** Markdown the factory's own scripts read (review.scriptReadMarkdown, the command reference). */
const SCRIPT_READ_MARKDOWN =
  /^(?:AGENTS\.md|CLAUDE\.md|README\.md|scripts\/.*\.md)$/;

/** Paths a contract suite never reads: a head that changes only these runs nothing. */
export function unaffecting(path: string) {
  return (
    (/\.md$/i.test(path) && !SCRIPT_READ_MARKDOWN.test(path)) ||
    path.startsWith('docs/') ||
    path.startsWith('.github/') ||
    path === 'LICENSE' ||
    path === 'NOTICE' ||
    path === '.mergify.yml'
  );
}

export interface OpenPull {
  number: number;
  headRefOid: string;
  headRefName: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  body: string;
  updatedAt: string;
  title?: string;
  author?: { login?: string; is_bot?: boolean };
  createdAt?: string;
}

/**
 * Open fork pull requests a pass tracks at most, the newest by creation (lead
 * ruling on #579's G6 finding 4): anyone can open any number, and each tracked
 * one costs a comment read whenever it moves. The rest run nothing, are not
 * read and get no status; `crewmill status` shows how many wait.
 */
export const FORK_TRACK_LIMIT = 20;

interface RestPull {
  number?: unknown;
  draft?: unknown;
  title?: unknown;
  body?: unknown;
  updated_at?: unknown;
  created_at?: unknown;
  user?: { login?: unknown; type?: unknown } | null;
  head?: {
    sha?: unknown;
    ref?: unknown;
    repo?: { full_name?: unknown } | null;
  } | null;
}

/**
 * Every open pull request of the repository, page by page to the end, so no
 * number of fork pull requests pushes the factory's own out of the list. A
 * head whose repository GitHub no longer has is a fork's.
 */
export function listOpenPulls(run: Runner, repo: string): OpenPull[] {
  const listed = run('gh', [
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/pulls?state=open&sort=created&direction=desc&per_page=100`,
  ]);
  if (listed.code !== 0)
    throw new Error(
      `cannot list the pull requests: ${firstLine(listed.stderr)}`,
    );
  let pages: unknown;
  try {
    pages = JSON.parse(listed.stdout);
  } catch {
    throw new Error('the pull request list is not JSON');
  }
  if (!Array.isArray(pages) || !pages.every(Array.isArray))
    throw new Error('the pull request list is not a list of pages');
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  // Offset pages can repeat a pull request opened between two page reads.
  const seen = new Set<number>();
  const unique = (pages.flat() as RestPull[]).filter((one) => {
    const number = Number(one?.number);
    if (seen.has(number)) return false;
    seen.add(number);
    return true;
  });
  return unique.map((one) => {
    const head = one.head?.repo?.full_name;
    const bot = one.user?.type === 'Bot';
    const login = text(one.user?.login);
    return {
      number: Number(one.number),
      headRefOid: text(one.head?.sha),
      headRefName: text(one.head?.ref),
      isDraft: one.draft === true,
      isCrossRepository:
        typeof head !== 'string' || head.toLowerCase() !== repo.toLowerCase(),
      body: text(one.body),
      updatedAt: text(one.updated_at),
      createdAt: text(one.created_at),
      title: text(one.title),
      // As `gh pr list` names an app's bot (QUEUE_AUTHOR): `app/mergify`
      // for GitHub's `mergify[bot]`.
      author: {
        login: bot ? `app/${login.replace(/\[bot\]$/, '')}` : login,
        is_bot: bot,
      },
    };
  });
}

/**
 * The status line for fork pull requests the contract runs hold, or null when
 * none waits: those tracked and held for G6 and the lead's release, and those
 * past FORK_TRACK_LIMIT, which no pass reads.
 */
export function contractForksLine(root: string): string | null {
  const state = readContractState(root, 'pulls');
  const held = Object.values(state.forks ?? {}).filter(
    ({ hold }) => hold !== null,
  ).length;
  const untracked = state.untrackedForks ?? 0;
  if (!held && !untracked) return null;
  return `Contract runs: ${held} fork pull request${held === 1 ? '' : 's'} held for G6 and the lead's release${untracked ? `; ${untracked} more past the ${FORK_TRACK_LIMIT} newest wait untracked` : ''}`;
}

/** The last listing of heads close to landing and the two lanes' recent suites. */
export function contractWaitLine(root: string, now: Date): string | null {
  if (!existsSync(join(root, CONTRACT_RUNS_SWITCH))) return null;
  const lanes = [readContractState(root), readContractState(root, 'queue')];
  const waits = lanes
    .flatMap((state) =>
      Object.entries(state.landings ?? {}).flatMap(([head, landing]) => {
        const record = state.heads[head];
        if (record?.held) return [];
        if (record && Array.isArray(record.contexts) && record.results) {
          const failed = record.contexts.some(
            (context) => record.results[context]?.state === 'failed',
          );
          if (failed || recordComplete(record)) return [];
        }
        if (!landing || !/^(pr|queue):[1-9]\d*$/.test(landing.subject))
          return [];
        const since = Date.parse(landing.since);
        return Number.isFinite(since)
          ? [{ subject: landing.subject, since }]
          : [];
      }),
    )
    .sort((a, b) => a.since - b.since);
  const runs = lanes.flatMap((state) =>
    Array.isArray(state.runs)
      ? state.runs.filter((run) => run && typeof run.start === 'string')
      : [],
  );
  if (!waits.length && !runs.length) return null;
  const first = waits[0];
  const wait = first
    ? `${waits.length} waiting, longest ${first.subject} for ${Math.max(0, Math.floor((now.getTime() - first.since) / 60000))} min`
    : 'none waiting';
  const measured = runs
    .sort((a, b) => Date.parse(b.start) - Date.parse(a.start))
    .filter(
      (run) =>
        Number.isFinite(run.load1) &&
        typeof run.starved === 'boolean' &&
        Number.isFinite(run.slowest),
    )
    .slice(0, 20);
  const retries = runs.filter((run) => run.rerunKind === 'starved').length;
  return `Contract runs: ${wait}; ${retries} starvation rerun${retries === 1 ? '' : 's'} in ${runs.length} retained runs; ${measured.filter((run) => run.starved).length} of ${measured.length} starved at any load`;
}

/** The fork pull requests a pass tracks: the FORK_TRACK_LIMIT newest by creation. */
export function trackedForks(pulls: readonly OpenPull[]): Set<number> {
  return new Set(
    pulls
      .filter(({ isCrossRepository }) => isCrossRepository !== false)
      .sort(
        (a, b) =>
          (b.createdAt ?? '').localeCompare(a.createdAt ?? '') ||
          b.number - a.number,
      )
      .slice(0, FORK_TRACK_LIMIT)
      .map(({ number }) => number),
  );
}

interface WorkItem {
  subject: string;
  head: string;
  /** The ref the factory merge tree is fetched from. */
  ref: string;
  /** For a pull request, its number; the base branch has none. */
  number?: number;
  body: string;
  /**
   * `pull`: a pull request, tested at its merge ref. `queue`: a merge-queue
   * draft, already on top of the base and its batch, tested at its head.
   * `base`: the base branch.
   */
  kind: 'pull' | 'queue' | 'base';
  /**
   * For a queue draft, when it opened (ms), from which its check timeout
   * runs; missing when GitHub did not say.
   */
  opened?: number;
  /**
   * For a queue draft, the pull requests it holds, whose pair lines it runs
   * with: a member's body, `null` when it cannot be read or closed without
   * merging, and `merged` once it is on the base branch.
   */
  members?: BatchMember[];
  /**
   * Why this head may not run yet: a fork's head G6 has not approved or the
   * lead has not released (fork-release.ts), or a queue draft holding one.
   * Its status stays pending; nothing of it runs.
   */
  held?: string;
}

export interface BatchMember {
  number: number;
  body: string | null;
  merged?: boolean;
  /** A fork's pull request, or one GitHub did not say is not (missing is a fork). */
  isCrossRepository?: boolean;
  /**
   * A fork's member G6 approved and the lead released at its current head
   * (fork-release.ts): its code may run here.
   */
  released?: boolean;
  /** The head that was released: the draft's merge of it must be this commit. */
  releasedHead?: string;
}

/**
 * The fixed reason a queue draft holding a fork's pull request fails with: the
 * draft holds that fork's code, and nothing of it runs on the installation.
 */
export const FORK_BATCH = "the batch holds a fork's pull request";

/** The merge queue's own draft pull requests (Mergify's queue branches). */
export const QUEUE_BRANCH = /^mergify\/merge-queue\//;
/**
 * The bot that opens them, as `gh pr list` names it (GitHub's `mergify[bot]`,
 * which listOpenPulls names the same way);
 * a look-alike branch from anyone else is a pull request like any other.
 */
export const QUEUE_AUTHOR = 'app/mergify';

/** Require the queue bot, its branch and a draft in the same repository. */
export const isQueueDraft = (pull: OpenPull) =>
  pull.isCrossRepository === false &&
  QUEUE_BRANCH.test(pull.headRefName) &&
  pull.isDraft &&
  pull.author?.login === QUEUE_AUTHOR &&
  pull.author.is_bot === true;

/**
 * How close a head is to landing, from 0 (closest): a merge-queue draft, which
 * holds the queue, the base branch, a ready pull request whose required gates
 * approved its head, a ready one awaiting review, then a draft.
 */
export type WorkClass = 0 | 1 | 2 | 3 | 4;

/** What orders the pull requests within workItems beyond GitHub's list. */
export interface WorkOrder {
  /**
   * Whether every review gate the pull request needs approved this exact
   * head, by the collector's state; none is approved without it.
   */
  approved?: (number: number, head: string) => boolean;
  /**
   * When the head started waiting (ms), the lane's `waiting` record; a head
   * it does not know waits from now, behind every known one.
   */
  waitingSince?: (head: string) => number | undefined;
}

/**
 * The heads to run, closest to landing first (WorkClass): the merge queue's
 * drafts in queue order, the base branch, ready pull requests whose required
 * gates approved the head, ready ones awaiting review, then draft pull
 * requests, each of the last three longest wait first, then lowest number.
 * Each pass runs only a few heads and every run takes minutes, so with many
 * open pull requests this order decides what lands first. Mergify opens a
 * draft for each place in the queue in turn, so the lowest number is the
 * front one: its check timeout comes first, the drafts behind it hold its pull
 * requests, and they cannot land before it. The base branch comes before any
 * pull request, so steady pushes cannot hold off a red base's incident, and
 * once it has a result it runs nothing. A fork's pull request, and a
 * queue draft holding one, is held unless `forkHolds` clears its head (null):
 * G6 approved it and the lead released it (fork-release.ts). Mergify's other
 * branches are left out.
 */
export function workItems(
  pulls: readonly OpenPull[],
  base: string,
  baseHead: string | null,
  forkHolds: ReadonlyMap<number, string | null> = new Map(),
  order: WorkOrder = {},
): WorkItem[] {
  const forkHold = (pull: OpenPull) =>
    pull.isCrossRepository !== false
      ? forkHolds.has(pull.number)
        ? (forkHolds.get(pull.number) ?? undefined)
        : `fork #${pull.number}: its release could not be read`
      : undefined;
  const own = pulls.filter(
    (pull) =>
      SHA.test(pull.headRefOid) &&
      (!pull.headRefName.startsWith('mergify/') ||
        QUEUE_BRANCH.test(pull.headRefName)),
  );
  const queued = isQueueDraft;
  const classOf = new Map<OpenPull, WorkClass>(
    own.map((pull) => [
      pull,
      queued(pull)
        ? 0
        : pull.isDraft
          ? 4
          : order.approved?.(pull.number, pull.headRefOid)
            ? 2
            : 3,
    ]),
  );
  const since = (pull: OpenPull) =>
    queued(pull)
      ? 0
      : (order.waitingSince?.(pull.headRefOid) ?? Number.MAX_SAFE_INTEGER);
  own.sort(
    (a, b) =>
      classOf.get(a)! - classOf.get(b)! ||
      since(a) - since(b) ||
      a.number - b.number,
  );
  const items: WorkItem[] = own.map((pull) =>
    queued(pull)
      ? {
          subject: `queue:${pull.number}`,
          head: pull.headRefOid,
          ref: `refs/pull/${pull.number}/head`,
          number: pull.number,
          // Its own body lists the batch; its members' bodies pair it.
          body: '',
          kind: 'queue' as const,
          ...(Number.isFinite(Date.parse(pull.createdAt ?? ''))
            ? { opened: Date.parse(pull.createdAt!) }
            : {}),
          members: queueDraftMembers(pull.title ?? '', pull.body ?? '').map(
            (number) => {
              const member = pulls.find((other) => other.number === number);
              return member
                ? {
                    number,
                    body: member.body ?? null,
                    isCrossRepository: member.isCrossRepository,
                  }
                : { number, body: null };
            },
          ),
          // A draft holds its members' commits: a fork's runs here only
          // released.
          held: queueDraftMembers(pull.title ?? '', pull.body ?? '')
            .map((number) => {
              const member = pulls.find((other) => other.number === number);
              // One outside the list is read later (memberOutsideList).
              return member ? forkHold(member) : undefined;
            })
            .find((reason) => reason !== undefined),
        }
      : {
          subject: `pr:${pull.number}`,
          head: pull.headRefOid,
          ref: `refs/pull/${pull.number}/merge`,
          number: pull.number,
          body: pull.body ?? '',
          kind: 'pull' as const,
          held: forkHold(pull),
        },
  );
  if (baseHead && SHA.test(baseHead))
    items.splice(items.filter((item) => item.kind === 'queue').length, 0, {
      subject: base,
      head: baseHead,
      ref: `refs/heads/${base}`,
      body: '',
      kind: 'base',
    });
  return items;
}

/**
 * Each target's project ref for a body: the paired pull request's merge ref,
 * or '' for the default branch. A `Contract pair:` line may name a project by
 * its repository or, so a public body need not, as `project-<n>`.
 */
export function pairRefs(
  body: string,
  targets: readonly ContractTarget[],
): Record<string, string> {
  const aliased = body.replace(
    /^(Contract pair:[ \t]*)project-([1-9]\d*)#/gm,
    (line, prefix: string, n: string) => {
      const target = targets[Number(n) - 1];
      if (!target)
        throw new Error(
          `"${line.trim()}" names no project of this installation.`,
        );
      return `${prefix}${target.repo}#`;
    },
  );
  const pairs = contractPairs(aliased, targets);
  return Object.fromEntries(
    targets.map(({ context, repo }) => {
      const number = pairs.get(repo);
      return [context, number ? `refs/pull/${number}/merge` : ''];
    }),
  );
}

export interface ContractRunDeps {
  run: Runner;
  /** The factory home: state, switch and logs. */
  root: string;
  /** Where the installation publishes its app when project homes differ. */
  installation?: string;
  /** The scratch root the clones go in. */
  scratch: string;
  /** The factory's `owner/name`, its base branch and where to fetch it. */
  repo: string;
  base: string;
  url: string;
  targets: readonly ContractTarget[];
  /** Runs and posts only with this and `contract-runs.on`. */
  write: boolean;
  now: () => Date;
  out: (line: string) => void;
  /** The environment the build and test steps get; the clones use the job's own. */
  buildEnv: (dir: string) => NodeJS.ProcessEnv;
  /** Tells the lead of a red run on the base branch; true once sent. */
  notifyLead?: (message: string) => boolean;
  /** Which heads this pass runs; `pulls` by default. */
  lane?: Lane;
  /** The project whose G6 verdicts and releases clear a fork head; the factory's by default. */
  factory?: Pick<Project, 'reviewerLogin' | 'reviewers'>;
  /** G6's reviewer name in `factory.reviewers`. */
  g6?: string;
  /** How long a queue run waits for its turn; QUEUE_TURN_WAIT_MS by default. */
  turnWaitMs?: number;
  /** Synchronous pressure polling delay, replaced by the queue's clock in tests. */
  sleep?: (ms: number) => void;
  /** Measures the host's pace while the tests run; startPace by default. */
  pace?: StartPace;
  /**
   * Whether every review gate a pull request needs approved this exact head,
   * by the collector's state, so an approved, ready one runs before those
   * awaiting review (workItems); none is approved without it.
   */
  approved?: (number: number, head: string) => boolean;
}

/** One pass; false when something could not be read, a queue draft's member included. */
export function contractRuns(deps: ContractRunDeps): boolean {
  const { run, root, repo, out } = deps;
  const started = deps.now().getTime();
  const writes = deps.write && existsSync(join(root, CONTRACT_RUNS_SWITCH));
  const lane = deps.lane ?? 'pulls';
  // The queue lane runs every minute: with no merge-queue branch there is no
  // draft to run, so it lists nothing. A failed look lists as usual.
  if (lane === 'queue') {
    const branches = run(
      'git',
      [
        'ls-remote',
        '--heads',
        '--',
        deps.url,
        'refs/heads/mergify/merge-queue/*',
      ],
      { timeoutMs: FETCH_TIMEOUT_MS },
    );
    if (branches.code === 0 && !branches.stdout.trim()) {
      if (writes) {
        const queue = readContractState(root, lane);
        if (queue.landings && Object.keys(queue.landings).length) {
          delete queue.landings;
          writeContractState(root, queue, lane);
        }
      }
      return true;
    }
  }
  let listedPulls: OpenPull[];
  try {
    listedPulls = listOpenPulls(run, repo);
  } catch (error) {
    out(`contract-runs: ${(error as Error).message}`);
    return false;
  }
  // Past the cap a fork is not listed at all: no read, no run, no status. The
  // queue lane keeps the forks a listed draft holds, which are already in
  // the queue, and reads no other fork.
  const tracked =
    lane === 'queue'
      ? new Set(
          listedPulls
            .filter(isQueueDraft)
            .flatMap((draft) =>
              queueDraftMembers(draft.title ?? '', draft.body ?? ''),
            ),
        )
      : trackedForks(listedPulls);
  const pulls = listedPulls.filter(
    (pull) => pull.isCrossRepository === false || tracked.has(pull.number),
  );
  const untracked = lane === 'pulls' ? listedPulls.length - pulls.length : 0;
  if (untracked)
    out(
      `contract-runs: ${untracked} more fork pull requests than the ${FORK_TRACK_LIMIT} newest wait untracked`,
    );
  let baseHead: string | null = null;
  if (lane === 'pulls') {
    const remote = run(
      'git',
      ['ls-remote', '--', deps.url, `refs/heads/${deps.base}`],
      { timeoutMs: FETCH_TIMEOUT_MS },
    );
    baseHead =
      remote.code === 0 ? (remote.stdout.split(/\s/)[0] ?? null) : null;
  }
  const state = readContractState(root, lane);
  if (!Array.isArray(state.runs)) delete state.runs;
  // A fork's head runs only once G6 approved it and the lead released it.
  // The queue lane needs only the forks a listed draft holds.
  const wanted = new Set(
    lane === 'queue'
      ? pulls
          .filter(isQueueDraft)
          .flatMap((draft) =>
            queueDraftMembers(draft.title ?? '', draft.body ?? ''),
          )
      : pulls.map(({ number }) => number),
  );
  const forkHolds = new Map<number, string | null>();
  const known = state.forks ?? {};
  const forks: Record<string, ForkHoldRecord> = {};
  let reads = 0;
  let forksUnread = 0;
  for (const pull of pulls) {
    if (
      pull.isCrossRepository === false ||
      !SHA.test(pull.headRefOid) ||
      !wanted.has(pull.number)
    )
      continue;
    const cached = known[pull.number];
    if (
      cached &&
      cached.head === pull.headRefOid &&
      cached.updatedAt === pull.updatedAt
    ) {
      forkHolds.set(pull.number, cached.hold);
      forks[pull.number] = cached;
      continue;
    }
    if (reads >= FORK_READS_PER_PASS) {
      forksUnread += 1;
      continue;
    }
    reads += 1;
    try {
      const hold = forkHold(
        deps.factory ?? FACTORY,
        deps.g6 ?? G6_NAME,
        pull.number,
        pull.headRefOid,
        readComments(run, repo, pull.number),
      );
      forkHolds.set(pull.number, hold);
      forks[pull.number] = {
        head: pull.headRefOid,
        updatedAt: pull.updatedAt,
        hold,
      };
    } catch {
      out(
        `contract-runs: fork #${pull.number}: cannot read its comments, so it stays held`,
      );
    }
  }
  if (forksUnread)
    out(
      `contract-runs: ${FORK_READS_PER_PASS} fork reads this pass; ${forksUnread} more stay held until a later one`,
    );
  state.forks = forks;
  if (lane === 'pulls') {
    state.untrackedForks = untracked;
    // Each open head waits from when a pass first listed it; a closed one,
    // or an older head of a pull request, is dropped.
    const listed = new Date(started).toISOString();
    const since = state.waiting ?? {};
    state.waiting = Object.fromEntries(
      pulls
        .filter((pull) => SHA.test(pull.headRefOid) && !isQueueDraft(pull))
        .map(({ headRefOid }) => {
          // Only a time this lane wrote; anything else waits from now.
          const kept = since[headRefOid];
          return [
            headRefOid,
            typeof kept === 'string' && WAIT_TIME.test(kept) ? kept : listed,
          ];
        }),
    );
  }
  const waiting = state.waiting ?? {};
  const approvedHeads = new Set<string>();
  const items = workItems(pulls, deps.base, baseHead, forkHolds, {
    // The queue lane runs only queue drafts, which need no approval read.
    approved: (number, head) => {
      if (lane !== 'pulls' || !deps.approved?.(number, head)) return false;
      approvedHeads.add(head);
      return true;
    },
    waitingSince: (head) => {
      const at = Date.parse(waiting[head] ?? '');
      return Number.isFinite(at) ? at : undefined;
    },
  }).filter((item) => (item.kind === 'queue') === (lane === 'queue'));
  // Drafts GitHub could not tell all members of this pass: no status, no run.
  const unread = new Set<string>();
  for (const item of items)
    if (item.members) {
      const members: BatchMember[] = [];
      for (const member of item.members) {
        const read =
          member.body === null
            ? memberOutsideList(deps, member.number)
            : member;
        if (read === 'unavailable') {
          out(
            `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: cannot read #${member.number} of the batch now; a later pass tries again`,
          );
          unread.add(item.head);
          break;
        }
        members.push(read);
      }
      item.members = members.map((member) =>
        member.isCrossRepository !== false &&
        forkHolds.get(member.number) === null
          ? {
              ...member,
              released: true,
              releasedHead: pulls.find((pull) => pull.number === member.number)
                ?.headRefOid,
            }
          : member,
      );
      // Open, outside the list, and a fork's or maybe one: its release was
      // not read, so the draft is held.
      item.held ??= item.members
        .filter(
          (member) =>
            !member.merged &&
            member.body !== null &&
            member.isCrossRepository !== false &&
            !member.released,
        )
        .map(
          (member) =>
            `member #${member.number} is not in the open list and is a fork's or may be`,
        )[0];
    }
  // The order this pass takes the heads in, which the merge job names a
  // waiting head's place by.
  if (lane === 'pulls')
    state.order = items
      .filter((item) => !item.held && !unread.has(item.head))
      .map((item) => item.head);
  const landings: ContractState['landings'] = {};
  for (const item of items) {
    if (item.held || unread.has(item.head)) continue;
    if (item.kind !== 'queue' && !approvedHeads.has(item.head)) continue;
    landings[item.head] = {
      subject: item.subject,
      since: state.landings?.[item.head]?.since ?? deps.now().toISOString(),
    };
  }
  state.landings = landings;
  const save = () => {
    if (writes) writeContractState(root, state, lane);
  };
  // Publish the wait before a queue lane can block on a local suite.
  if (Object.keys(landings).length) save();
  // The heads this pass started runs for.
  const startedHeads = new Set<string>();
  /** Each project's default branch, read at most once a pass (projectRerun). */
  const branchHeads = new Map<string, string | null>();
  const branchHeadOf = (target: ContractTarget) => {
    if (!branchHeads.has(target.context)) {
      const head = projectBranchHead(run, target.url);
      if (!head)
        out(
          `contract-runs: ${target.context}: cannot read the project's default branch, so no suite that failed against it runs again this pass`,
        );
      branchHeads.set(target.context, head);
    }
    return branchHeads.get(target.context) ?? null;
  };
  /**
   * When a queue draft's check timeout takes it out: from when it opened, or
   * when this lane first planned its head, or now.
   */
  const deadlineOf = (item: WorkItem) => {
    const planned = Date.parse(state.heads[item.head]?.at ?? '');
    return (
      (item.opened ??
        (Number.isFinite(planned) ? planned : deps.now().getTime())) +
      QUEUE_CHECKS_TIMEOUT_MS
    );
  };

  const postStatus = (
    item: WorkItem,
    record: HeadRecord,
    context: string,
    status: string,
    reason?: string,
  ) => {
    if (!writes || record.posted?.[context] === status) return;
    const githubState =
      status === 'passed' || status === 'skipped'
        ? 'success'
        : status === 'failed'
          ? 'failure'
          : 'pending';
    const description =
      status === 'skipped'
        ? 'not affected'
        : status === 'failed' && reason === FORK_BATCH
          ? `failed: ${FORK_BATCH}`
          : status === 'failed' && reason?.startsWith('pair:')
            ? 'failed: Contract pair line'
            : status === 'held'
              ? "held: a fork head waits for G6 and the lead's release"
              : status;
    const posted = run('gh', [
      'api',
      '-X',
      'POST',
      `repos/${repo}/statuses/${item.head}`,
      '-f',
      `state=${githubState}`,
      '-f',
      `context=${context}`,
      '-f',
      `description=${description}`,
    ]);
    if (posted.code === 0) (record.posted ??= {})[context] = status;
    else
      out(
        `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: cannot post ${context}: ${firstLine(posted.stderr)}`,
      );
  };
  /** The status the merge queue requires, and an incident for a red base branch. */
  const settle = (item: WorkItem, record: HeadRecord) => {
    const failed = record.contexts.filter(
      (context) => record.results[context]?.state === 'failed',
    );
    const status = failed.length
      ? 'failed'
      : recordComplete(record)
        ? 'passed'
        : 'running';
    postStatus(
      item,
      record,
      CONTRACT_RUNS_CONTEXT,
      status,
      failed.some((context) => record.results[context]?.reason === FORK_BATCH)
        ? FORK_BATCH
        : undefined,
    );
    if (item.kind !== 'base' || !failed.length || record.incident) return;
    const detail = failed
      .map((context) => {
        const result = record.results[context];
        return `${context}: ${result?.reason ?? 'failed'}${result?.log ? ` (${result.log})` : ''}`;
      })
      .join('; ');
    const message = `INCIDENT contract-red: the contract suites fail on ${deps.base} at ${item.head.slice(0, 8)}; ${detail}; logs in ${CONTRACT_RUNS_LOGS}/ in the factory home`;
    if (deps.notifyLead?.(message)) {
      record.incident = deps.now().toISOString();
      save();
    } else
      out(
        `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: the lead could not be told of the red run`,
      );
  };
  let stopped = false;
  const handle = (item: WorkItem): HeadRecord => {
    let plan =
      item.kind === 'queue'
        ? batchPlan(item.members ?? [], deps.targets)
        : contractPlan(item.body, deps.targets);
    // A member that merged after this head's runs were planned leaves its
    // code on the draft and its project side still to land: the plan made
    // while it was open stands, so a finished draft is not run again.
    const planned = state.heads[item.head];
    if (item.kind === 'queue' && planned && !samePlan(planned, plan)) {
      const kept = batchPlan(item.members ?? [], deps.targets, {
        keepMerged: true,
      });
      if (samePlan(planned, kept)) plan = kept;
    }
    const pairs: Record<string, string> | null = plan.pairs.startsWith('error:')
      ? null
      : (JSON.parse(plan.pairs) as Record<string, string>);
    const pairError = plan.pairs.slice('error:'.length);
    const signature = plan.pairs;
    const contexts = plan.contexts;
    let record = state.heads[item.head];
    if (!record || !samePlan(record, plan)) {
      record = {
        subject: item.subject,
        pairs: signature,
        contexts,
        results: {},
        at: deps.now().toISOString(),
      };
      state.heads[item.head] = record;
    }
    delete record.held;
    const at = () => deps.now().toISOString();
    const finish = (context: string, result: ContractResult) => {
      record.results[context] = result;
      delete record.lastStarved?.[context];
      post(context, result.state, result.reason);
      save();
    };
    const post = (context: string, status: string, reason?: string) =>
      postStatus(item, record, context, status, reason);

    // A suite that failed against the project's default branch runs again
    // once that branch has moved (projectRerun). A queue draft with a failed
    // suite has left the queue, so only pull requests and the base branch.
    let cleared = false;
    if (pairs && item.kind !== 'queue')
      for (const target of deps.targets) {
        const { context } = target;
        const result = record.results[context];
        const last = record.projectReruns?.[context];
        const to = projectRerun(
          result,
          pairs[context] ?? '',
          () => branchHeadOf(target),
          last,
        );
        if (!to || !result?.project) continue;
        const count = (last?.count ?? 0) + 1;
        const why = `it failed on the project's default branch at ${result.project.slice(0, 8)}, which is now at ${to.slice(0, 8)} (project rerun ${count} of ${PROJECT_RERUNS})`;
        const where = `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: ${context}`;
        if (!writes) {
          out(`${where} would run again, ${why}`);
          continue;
        }
        (record.projectReruns ??= {})[context] = {
          from: result.project,
          to,
          at: at(),
          count,
          ...(result.log ? { log: result.log } : {}),
        };
        delete record.results[context];
        // A new judgement: the starved reruns count again from none.
        delete record.starved?.[context];
        delete record.lastStarved?.[context];
        out(`${where} runs again, ${why}`);
        post(context, 'running');
        cleared = true;
      }
    // The aggregate status follows at once, not only once the rerun ends.
    if (cleared) {
      settle(item, record);
      save();
    }

    if (recordComplete(record)) {
      // A status GitHub refused earlier is posted again; nothing runs again.
      let reposted = false;
      for (const context of contexts) {
        const result = record.results[context]!;
        if (record.posted?.[context] === result.state) continue;
        post(context, result.state, result.reason);
        reposted = true;
      }
      if (reposted) save();
      return record;
    }
    if (!pairs) {
      for (const context of contexts)
        if (!record.results[context])
          finish(context, {
            state: 'failed',
            at: at(),
            reason:
              pairError === FORK_BATCH ? FORK_BATCH : `pair: ${pairError}`,
          });
      out(
        `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: failed, ${pairError}`,
      );
      return record;
    }
    if (item.number !== undefined && !Object.keys(record.results).length) {
      const files = run('gh', [
        'api',
        '--paginate',
        `repos/${repo}/pulls/${item.number}/files?per_page=100`,
        '--jq',
        '.[].filename',
      ]);
      if (files.code === 0) {
        const paths = files.stdout.split('\n').filter(Boolean);
        // GitHub lists at most 3000 files: a longer list may hide code.
        if (paths.length && paths.length < 3000 && paths.every(unaffecting)) {
          if (!writes) {
            out(
              `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: would mark not affected`,
            );
            return record;
          }
          for (const context of contexts)
            finish(context, {
              state: 'skipped',
              at: at(),
              reason: 'changes only documentation or GitHub settings',
            });
          out(
            `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: not affected`,
          );
          return record;
        }
      }
    }
    // A queue draft's check timeout (.mergify.yml): a rerun of its starved
    // suite runs only while it fits before it, and before those of the drafts
    // behind it (rerunSlack).
    const deadline = item.kind === 'queue' ? deadlineOf(item) : undefined;
    const slackOf = (context: string, firstRunMs?: number) => {
      const last = record.lastStarved?.[context];
      // A length the state does not hold as a number gates nothing, so the
      // turn's wait never becomes NaN, which would wait forever.
      const duration = last && Number.isFinite(last.ms) ? last.ms : firstRunMs;
      if (deadline === undefined || duration === undefined) return Infinity;
      const behind = items
        .slice(items.indexOf(item) + 1)
        .filter((other) => !other.held && !unread.has(other.head))
        .map((other) => {
          // A record of another plan (one `hold` left, other pair lines) is
          // planned again when its draft runs, which then owes every run.
          const stored = state.heads[other.head];
          const members = other.members ?? [];
          const planned =
            stored &&
            (samePlan(stored, batchPlan(members, deps.targets)) ||
              samePlan(
                stored,
                batchPlan(members, deps.targets, { keepMerged: true }),
              ))
              ? stored
              : undefined;
          return {
            deadline: deadlineOf(other),
            // One with a failed suite runs nothing more.
            runsOwed: !planned
              ? deps.targets.length
              : planned.contexts.some(
                    (one) => planned.results[one]?.state === 'failed',
                  )
                ? 0
                : planned.contexts.filter((one) => !planned.results[one])
                    .length,
          };
        });
      return rerunSlack(deps.now().getTime(), duration, [
        {
          deadline,
          runsOwed: contexts.filter((one) => !record.results[one]).length,
        },
        ...behind,
      ]);
    };
    /** Judged on its last starved run: no rerun is left, or none fits. */
    const judgeStarved = (context: string) => {
      const count = record.starved?.[context] ?? 0;
      const { result } = record.lastStarved![context]!;
      const failure =
        result.reason ??
        'the contract tests failed while the host starved them';
      const reason = `${failure}, in ${count} run${count === 1 ? '' : 's'}${count > STARVED_RERUNS ? '' : ", with no time left for another before the merge queue's check timeout"}`;
      finish(context, { ...result, reason, at: at() });
      out(
        `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: ${context} failed, ${reason}`,
      );
    };
    /**
     * Whether GitHub says the queue draft is no longer open at this head (the
     * list is up to a pass old). Not knowing counts as still open.
     */
    const draftGone = () => {
      const now = run('gh', [
        'api',
        `repos/${repo}/pulls/${item.number}`,
        '--jq',
        '.state + " " + .head.sha',
      ]);
      const seen = now.stdout.trim();
      return (
        now.code === 0 &&
        /^[a-z]+ [0-9a-f]{40}$/.test(seen) &&
        seen !== `open ${item.head}`
      );
    };
    // Until the target has a result: a queue draft's starved suite runs again
    // here, at once.
    targets: for (const target of deps.targets) {
      // A queue draft with a failed suite cannot land: its other suites would
      // only hold back its `Contract runs` failure, maybe past its check
      // timeout, and take the turn from the drafts behind it.
      if (
        item.kind === 'queue' &&
        contexts.some((one) => record.results[one]?.state === 'failed')
      )
        break;
      // An at-once rerun, which the pass budget does not stop: the slack
      // bounds it, and the turn stays taken from a pulls run.
      let again = false;
      while (!record.results[target.context]) {
        if (!writes) {
          out(
            `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: would run ${target.context}`,
          );
          break;
        }
        if (
          lane === 'pulls' &&
          !startedHeads.has(item.head) &&
          startedHeads.size >= PULL_HEADS_PER_PASS
        ) {
          out(
            `contract-runs: ${PULL_HEADS_PER_PASS} heads this pass; the next one goes on`,
          );
          save();
          stopped = true;
          return record;
        }
        if (!again && deps.now().getTime() - started > PASS_BUDGET_MS) {
          out('contract-runs: the pass is out of time; the next one goes on');
          save();
          stopped = true;
          return record;
        }
        const slack = slackOf(target.context);
        if (slack <= 0) {
          judgeStarved(target.context);
          break;
        }
        const turnWait = deps.turnWaitMs ?? QUEUE_TURN_WAIT_MS;
        const release = installationTurn(
          deps,
          lane,
          Math.min(turnWait, slack),
          out,
        );
        if (release === 'builders') {
          save();
          stopped = true;
          return record;
        }
        if (!release && lane === 'pulls') {
          out(
            'contract-runs: a queue draft has the next turn; the next pass goes on',
          );
          save();
          stopped = true;
          return record;
        }
        if (!release && slack < turnWait) {
          // It waited for all the time a rerun had left.
          judgeStarved(target.context);
          break;
        }
        if (!release) {
          // The pass ends: a later draft waiting again would run before this
          // one, from a list read long before.
          out(
            `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: ${target.context} waits, another contract run still has the turn`,
          );
          save();
          stopped = true;
          return record;
        }
        let outcome: Outcome;
        const runFrom = deps.now().getTime();
        let gone = false;
        try {
          startedHeads.add(item.head);
          post(target.context, 'running');
          save();
          const starvedLog = record.lastStarved?.[target.context]?.result.log;
          const previous =
            starvedLog ?? record.projectReruns?.[target.context]?.log;
          outcome = runOne(
            () => slackOf(target.context, 5 * 60_000),
            deps,
            item,
            target,
            pairs[target.context] ?? '',
            record.projectReruns?.[target.context],
            (attempt) => {
              if (previous) {
                attempt.rerunOf = previous;
                attempt.rerunKind = starvedLog ? 'starved' : 'project';
              }
              state.runs = [...(state.runs ?? []).slice(-249), attempt];
            },
          );
          // Asked while the turn is held, so no pulls run gets in before an
          // at-once rerun while GitHub answers.
          if (
            deadline !== undefined &&
            outcome.state !== 'waiting' &&
            outcome.starved &&
            (record.starved?.[target.context] ?? 0) < STARVED_RERUNS
          )
            gone = draftGone();
        } finally {
          release();
        }
        if (outcome.state === 'waiting') {
          out(
            `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: ${target.context} waits, ${outcome.reason}`,
          );
          save();
          break targets;
        }
        const { starved: starvedPace, ...result } = outcome;
        if (starvedPace) {
          const runs = (record.starved ??= {});
          const count = (runs[target.context] ?? 0) + 1;
          runs[target.context] = count;
          (record.lastStarved ??= {})[target.context] = {
            result: { ...result, at: at() },
            ms: deps.now().getTime() - runFrom,
          };
          if (count <= STARVED_RERUNS && slackOf(target.context) > 0) {
            // Not judged: it runs again, as a waiting head.
            out(
              `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: ${target.context} runs again, its tests failed while the host starved them (${starvedPace}; ${result.log})`,
            );
            save();
            // A pull request's in a later pass. A queue draft's at once: before
            // the drafts behind it, which hold its pull requests and cannot
            // land before it, and before a pulls run can take the turn between
            // two ticks; unless Mergify closed or rebuilt it meanwhile.
            if (deadline === undefined) break targets;
            if (gone) {
              out(
                `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: no longer open at this head, so ${target.context} does not run again`,
              );
              break targets;
            }
            again = true;
            continue;
          }
          judgeStarved(target.context);
          break;
        }
        finish(target.context, { ...result, at: at() });
        out(
          `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: ${target.context} ${result.state}${result.reason ? `, ${result.reason}` : ''}`,
        );
      }
    }
    return record;
  };
  /** A held head: pending, nothing of it runs (fork-release.ts). */
  const hold = (item: WorkItem) => {
    const record = (state.heads[item.head] ??= {
      subject: item.subject,
      pairs: 'held',
      contexts: [],
      results: {},
      at: deps.now().toISOString(),
    });
    // Also a head that ran once and is held again (a later CHANGES).
    record.held = item.held;
    if (!writes) {
      out(
        `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: would hold, ${item.held}`,
      );
      return;
    }
    if (record.posted?.[CONTRACT_RUNS_CONTEXT] !== 'held')
      out(
        `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: held, ${item.held}`,
      );
    postStatus(item, record, CONTRACT_RUNS_CONTEXT, 'held');
    save();
  };
  for (const item of items) {
    if (unread.has(item.head)) continue;
    if (item.held) {
      hold(item);
      continue;
    }
    const record = handle(item);
    if (writes) settle(item, record);
    if (stopped) break;
  }

  // Keep the open heads and the most recent others.
  const open = new Set(items.map((item) => item.head));
  const others = Object.entries(state.heads)
    .filter(([head]) => !open.has(head))
    .sort(([, a], [, b]) => Date.parse(b.at) - Date.parse(a.at));
  for (const [head] of others.slice(HEADS_KEPT)) delete state.heads[head];
  save();
  if (writes) pruneLogs(join(root, CONTRACT_RUNS_LOGS));
  // Like a failed list, a draft left unread fails the job, so a lasting read
  // failure shows; the other heads ran all the same.
  return unread.size === 0;
}

/** GitHub's answer for a pull request number it does not have. */
const NO_SUCH_PULL = /Could not resolve to a PullRequest/;

/**
 * A queue draft's member that is not in the open list: merged, closed or
 * beyond the list's limit. One `gh pr view` tells which. A merged member keeps
 * its body, for a plan made while it was open (batchPlan's `keepMerged`).
 * `unavailable` when GitHub could not answer now (a rate limit, the network):
 * the draft then waits for a later pass, as a failed list does.
 */
function memberOutsideList(
  deps: ContractRunDeps,
  number: number,
): BatchMember | 'unavailable' {
  const viewed = deps.run('gh', [
    'pr',
    'view',
    String(number),
    '-R',
    deps.repo,
    '--json',
    'state,body,isCrossRepository',
  ]);
  if (viewed.code !== 0)
    return NO_SUCH_PULL.test(viewed.stderr)
      ? { number, body: null }
      : 'unavailable';
  let viewedPull: {
    state?: string;
    body?: string;
    isCrossRepository?: boolean;
  } | null;
  try {
    viewedPull = JSON.parse(viewed.stdout) as typeof viewedPull;
  } catch {
    return 'unavailable';
  }
  if (typeof viewedPull !== 'object' || !viewedPull) return 'unavailable';
  if (viewedPull.state === 'MERGED')
    return { number, body: viewedPull.body ?? '', merged: true };
  if (viewedPull.state === 'OPEN')
    return {
      number,
      body: viewedPull.body ?? '',
      // Missing counts as a fork's.
      isCrossRepository: viewedPull.isCrossRepository !== false,
    };
  return { number, body: null };
}

type Outcome =
  | {
      state: ResultState;
      reason?: string;
      factory?: string;
      project?: string;
      log?: string;
      /** The tests failed while the host starved them: its pace line. */
      starved?: string;
    }
  | { state: 'waiting'; reason: string };

/**
 * Why a queue draft's commits are not the fork heads the lead released, or
 * null. Mergify builds a draft as a first-parent chain of `Merge of PR <N>`
 * commits on the base; each fork member's must have the released head as its
 * second parent. Ancestry is not enough: a commit built on the released head
 * is not the released head. A commit that cannot be read, or a fork member
 * the chain does not merge, fails closed.
 */
export function draftProvenance(
  readCommit: (sha: string) => { code: number; stdout: string },
  tip: string,
  forks: readonly BatchMember[],
  limit: number,
): string | null {
  const merged = new Map<number, string[]>();
  let at: string | undefined = tip;
  for (let step = 0; at && step < limit; step += 1) {
    const read = readCommit(at);
    if (read.code !== 0) break;
    const [header = '', message = ''] = read.stdout.split(/\n\n/, 2);
    const parents = [...header.matchAll(/^parent ([0-9a-f]{40})$/gm)].map(
      (match) => match[1]!,
    );
    const pr = /^Merge of PR (\d+)$/.exec(message.split('\n', 1)[0] ?? '');
    if (!pr || parents.length !== 2) break;
    const list = merged.get(Number(pr[1])) ?? [];
    list.push(parents[1]!);
    merged.set(Number(pr[1]), list);
    at = parents[0];
  }
  for (const fork of forks) {
    const seconds = merged.get(fork.number);
    if (!fork.released || !fork.releasedHead)
      return `fork #${fork.number} is not released`;
    if (!seconds?.length)
      return `the draft's merge of fork #${fork.number} cannot be read`;
    if (seconds.some((second) => second !== fork.releasedHead))
      return `the draft merged fork #${fork.number} at another head than the one released`;
  }
  return null;
}

// The updater publishes a prepared app by replacing its link atomically.
function installationUpdate(root: string, start: number) {
  try {
    const published = lstatSync(join(root, 'app')).ctimeMs;
    if (published >= start) return 'during';
    return start - published <= 10 * 60_000 ? 'recent' : 'none';
  } catch {
    return undefined;
  }
}

function testWindows(output: string) {
  const windows: { start: number; ms: number; failed: boolean }[] = [];
  for (const line of output.split('\n')) {
    if (!line.startsWith(TEST_TIME_PREFIX)) continue;
    try {
      const { start, ms, state } = JSON.parse(
        line.slice(TEST_TIME_PREFIX.length),
      );
      if (Number.isFinite(start) && Number.isFinite(ms) && ms >= 0)
        windows.push({ start, ms, failed: state === 'failed' });
    } catch {
      // The test process may have stopped mid-line.
    }
  }
  return windows;
}

// Share a single wait budget across checkout and test startup. Reserve the
// last measured duration for a rerun and five minutes per unmeasured suite.
export function pressureWait(
  root: string,
  log: (reason: string) => void,
  slack: () => number = () => Infinity,
  now = () => performance.now(),
) {
  let remaining = 120_000;
  let logged = false;
  return function* (): Generator<number, string | null> {
    for (;;) {
      const start = now();
      const reason = memoryHold(hostReadings(root).pressure);
      if (!reason) return null;
      if (!logged) {
        log(reason);
        logged = true;
      }
      const probe = now() - start;
      const left = Math.min(remaining - probe, slack());
      if (!(left > 0)) return 'the suite could not start under ' + reason;
      const delay = Math.min(5000, left);
      yield delay;
      remaining -= Math.max(probe + delay, now() - start);
    }
  };
}

/** Runs one project's suite on one head in a scratch folder of its own. */
function runOne(
  slack: () => number,
  deps: ContractRunDeps,
  item: WorkItem,
  target: ContractTarget,
  pair: string,
  /** The project move this suite runs again for (projectRerun), if any. */
  rerun: { from: string; to: string } | undefined,
  measured: (attempt: ContractAttempt) => void,
): Outcome {
  const { run } = deps;
  mkdirSync(deps.scratch, { recursive: true });
  const dir = mkdtempSync(join(deps.scratch, 'contract-'));
  const logs = join(deps.root, CONTRACT_RUNS_LOGS);
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const number = target.context.replace(/\D+/g, '');
  const logName = `${item.head.slice(0, 12)}-p${number}-${createHash('sha256')
    .update(dir)
    .digest('hex')
    .slice(0, 6)}.log`;
  const lines: string[] = [];
  const note = (line: string) => lines.push(line);
  if (rerun)
    note(
      `runs again: it failed on the project's default branch at ${rerun.from}, which moved to ${rerun.to}`,
    );
  let lostRelease = false;
  const step: SuiteStep = (name, command, args, options) => {
    note(`$ ${name}`);
    // Each step in a process group of its own, killed whole when it ends.
    const result = run(command, args, { ...options, group: true });
    if (result.code && !existsSync(join(import.meta.dirname, 'run-group.ts')))
      lostRelease = true;
    if (result.stdout) note(result.stdout.trimEnd());
    if (result.stderr) note(result.stderr.trimEnd());
    note(`(exit ${result.code}${result.signal ? `, ${result.signal}` : ''})`);
    return result;
  };
  const git = (args: string[]) =>
    step(`git ${args.join(' ')}`, 'git', args, { timeoutMs: FETCH_TIMEOUT_MS });
  const forkMembers =
    item.kind === 'queue'
      ? (item.members ?? []).filter(
          (member) => !member.merged && member.isCrossRepository !== false,
        )
      : [];
  try {
    const poll = pressureWait(
      deps.root,
      (reason) =>
        deps.out(
          'contract-runs: waiting up to two minutes for ' +
            reason +
            ' to clear',
        ),
      slack,
      () => deps.now().getTime(),
    );
    const wait = () => {
      const steps = poll();
      let tick = steps.next();
      while (!tick.done) {
        if (deps.sleep) deps.sleep(tick.value);
        else
          Atomics.wait(
            new Int32Array(new SharedArrayBuffer(4)),
            0,
            0,
            tick.value,
          );
        tick = steps.next();
      }
      return tick.value;
    };
    const held = (reason: string): Outcome =>
      finishLog({
        state: item.kind === 'queue' ? 'failed' : 'waiting',
        reason,
      });
    const blocked = wait();
    if (blocked) return held(blocked);
    const factory = join(dir, 'factory');
    const product = join(dir, 'product');
    // The factory merge tree: the pull request's head merged into the base.
    if (
      git(['init', '--quiet', '--initial-branch=unborn', factory]).code ||
      git([
        '-C',
        factory,
        'fetch',
        '--quiet',
        '--no-tags',
        // A draft holding a released fork: deep enough to read each of its
        // `Merge of PR <N>` commits (draftProvenance).
        `--depth=${item.kind === 'pull' ? 2 : forkMembers.length ? (item.members ?? []).length + 1 : 1}`,
        deps.url,
        item.ref,
      ]).code
    )
      return finishLog({
        state: 'waiting',
        reason: 'the factory tree cannot be fetched',
      });
    const merge = git(['-C', factory, 'rev-parse', 'FETCH_HEAD']).stdout.trim();
    const tested =
      item.kind !== 'pull'
        ? merge
        : git(['-C', factory, 'rev-parse', 'FETCH_HEAD^2']).stdout.trim();
    if (tested !== item.head)
      return finishLog({
        state: 'waiting',
        reason: 'GitHub has not merged this head with the base yet',
      });
    // What the draft merged of each fork is the head the lead released, not
    // only what the list shows now: a fork can push between the two.
    const provenance = forkMembers.length
      ? draftProvenance(
          (sha) => git(['-C', factory, 'cat-file', 'commit', sha]),
          merge,
          forkMembers,
          (item.members ?? []).length,
        )
      : null;
    if (provenance) return finishLog({ state: 'waiting', reason: provenance });
    if (
      git(['-C', factory, 'checkout', '--quiet', '--detach', 'FETCH_HEAD']).code
    )
      return finishLog({
        state: 'failed',
        reason: 'the factory tree cannot be checked out',
      });

    // The project at its default branch, or at the paired pull request's merge.
    if (
      git(['init', '--quiet', '--initial-branch=unborn', product]).code ||
      git(['-C', product, 'remote', 'add', 'origin', target.url]).code
    )
      return finishLog({
        state: 'failed',
        reason: 'the project checkout cannot be made',
      });
    const symref = git([
      '-C',
      product,
      'ls-remote',
      '--symref',
      'origin',
      'HEAD',
    ]);
    const projectBase = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(
      symref.stdout,
    )?.[1];
    if (symref.code || !projectBase)
      return finishLog({
        state: 'waiting',
        reason: 'the project cannot be read',
      });
    const tracking = `refs/remotes/origin/${projectBase}`;
    // A paired pull request's code runs here too: never a fork's, and only
    // the head GitHub reports, as the factory side pins its own.
    let pairedHead = '';
    if (pair) {
      const number = /^refs\/pull\/([1-9]\d*)\/merge$/.exec(pair)?.[1];
      const viewed = step(
        `gh pr view ${number}`,
        'gh',
        [
          'pr',
          'view',
          String(number),
          '-R',
          target.repo,
          '--json',
          'isCrossRepository,headRefOid,state',
        ],
        { timeoutMs: FETCH_TIMEOUT_MS },
      );
      let paired: {
        isCrossRepository?: unknown;
        headRefOid?: unknown;
        state?: unknown;
      } = {};
      try {
        paired = JSON.parse(viewed.stdout) as typeof paired;
      } catch {
        // Unreadable: refused below.
      }
      if (viewed.code || !number)
        return finishLog({
          state: 'waiting',
          reason: 'the paired pull request cannot be read',
        });
      if (paired.isCrossRepository !== false)
        return finishLog({
          state: 'failed',
          reason:
            "pair: the paired pull request is a fork's, whose code would run as the owner",
        });
      if (
        paired.state !== 'OPEN' ||
        typeof paired.headRefOid !== 'string' ||
        !SHA.test(paired.headRefOid)
      )
        return finishLog({
          state: 'failed',
          reason: `pair: the paired pull request has no ${pair}; it must be open`,
        });
      pairedHead = paired.headRefOid;
    }
    if (
      git([
        '-C',
        product,
        'fetch',
        '--quiet',
        '--no-tags',
        `--depth=${pair ? 2 : 1}`,
        'origin',
        `+${pair || `refs/heads/${projectBase}`}:${tracking}`,
      ]).code
    )
      return finishLog(
        pair
          ? {
              state: 'failed',
              reason: `pair: the paired pull request has no ${pair}; it must be open`,
            }
          : { state: 'waiting', reason: 'the project cannot be fetched' },
      );
    if (
      pairedHead &&
      git(['-C', product, 'rev-parse', `${tracking}^2`]).stdout.trim() !==
        pairedHead
    )
      return finishLog({
        state: 'waiting',
        reason: 'GitHub has not merged the paired head with its base yet',
      });
    if (
      git(['-C', product, 'remote', 'set-head', 'origin', projectBase]).code ||
      git(['-C', product, 'checkout', '--quiet', '--detach', tracking]).code
    )
      return finishLog({
        state: 'failed',
        reason: 'the project cannot be checked out',
      });
    const projectSha = git(['-C', product, 'rev-parse', 'HEAD']).stdout.trim();
    note(
      `project: ${pair ? `${pair} merged into ${projectBase}` : projectBase} at ${projectSha}`,
    );
    const ran = { factory: merge, project: projectSha };

    // Build and test with nothing of the job's own environment.
    const start = deps.now().toISOString();
    let load1 = loadavg()[0]!;
    let slowest: number | null = null;
    let hostStarved = false;
    let host: ContractAttempt['host'];
    const suite = runSuite(step, {
      wait,
      dir,
      factory,
      product,
      env: deps.buildEnv(dir),
      note,
      keepTestTimes,
      pace: deps.pace,
      observed: (load, stretch, evidence, deprived) => {
        host = evidence;
        hostStarved = deprived;
        load1 = load;
        slowest = stretch?.slowdown ?? null;
      },
    });
    if (suite.state === 'blocked') return held(suite.reason);
    measured({
      head: item.head,
      context: target.context,
      log: logName,
      start,
      end: deps.now().toISOString(),
      load1,
      slowest,
      host,
      update: installationUpdate(
        deps.installation ?? deps.root,
        Date.parse(start),
      ),
      starved: hostStarved,
      state: suite.state,
    });
    return finishLog({ ...suite, ...ran });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  /**
   * Each test's duration and limit, kept for `crewmill status` and the watch
   * (contract-times.ts), whether the tests passed or not; a log they cannot
   * be read from is skipped with one line. The turn is held, so no other run
   * writes the file meanwhile.
   */
  function keepTestTimes(output: string) {
    const times = parseTestTimes(output);
    const where = `contract-runs: ${item.subject} at ${item.head.slice(0, 8)}: ${target.context}`;
    if (!times) {
      note('test times: none can be read');
      deps.out(
        `${where}: no test times can be read from ${logName}, so none are kept`,
      );
      return;
    }
    note(`test times: ${times.size} test${times.size === 1 ? '' : 's'} kept`);
    try {
      recordTestTimes(
        deps.root,
        { repo: target.repo, context: target.context },
        { at: deps.now().toISOString(), head: item.head, log: logName },
        times,
        deps.targets.map(({ repo }) => repo),
      );
    } catch (error) {
      deps.out(
        `${where}: the test times cannot be kept: ${firstLine(String(error))}`,
      );
    }
  }

  function finishLog(outcome: Outcome): Outcome {
    // Any grouped command can lose its launcher, including a later checkout
    // or test step. Leave the head eligible for another pass in that case.
    if (lostRelease) {
      outcome = {
        state: 'waiting',
        reason: 'the running job is missing its app release (run-group.ts)',
      };
    }
    const file = join(logs, logName);
    note(
      `result: ${outcome.state}${outcome.reason ? `, ${outcome.reason}` : ''}`,
    );
    writeFileSync(
      file,
      `${target.context} (${target.repo}) on ${item.subject} at ${item.head}\n${lines.join('\n')}\n`,
      { mode: 0o600 },
    );
    chmodSync(file, 0o600);
    return outcome.state === 'waiting' ? outcome : { ...outcome, log: logName };
  }
}

/**
 * Runs one command of a contract run and notes it in the run's log: the
 * command's name, its output and its exit.
 */
export type SuiteStep = (
  name: string,
  command: string,
  args: string[],
  options: {
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
    /** The folder it runs in: a pnpm step's own, for Corepack (runSuite). */
    cwd?: string;
  },
) => RunResult;

/** What a suite's run came to, apart from the trees it ran on. */
export type SuiteOutcome =
  | { state: 'passed' }
  | {
      state: 'failed';
      reason: string;
      /** The first failing test, as firstFailingTest names it. */
      test?: string;
      /** The tests failed while the host starved them: its pace line. */
      starved?: string;
    };

/**
 * Stages a project's suite into a factory checkout and runs it: the staging,
 * both installs, `pnpm test:contract` under the host pace sampler and
 * `pnpm typecheck:contract`. `factory` and `product` are checkouts in `dir`,
 * which gets the `home` and `tmp` folders `env` names (contractBuildEnv).
 * Both `crewmill contract-runs` (runOne) and `crewmill contract local`
 * (contract-local.ts) run a suite this way, so a builder's run is the
 * installation's.
 */
// Both drivers use the same steps. The local driver yields to pending
// signal handlers before it starts another child.
export function runSuite(
  step: SuiteStep,
  run: Parameters<typeof suiteSteps>[0] & { wait: () => string | null },
): SuiteOutcome | { state: 'blocked'; reason: string } {
  const steps = suiteSteps(run);
  let next = steps.next();
  while (!next.done) {
    if (next.value === 'pressure') {
      const blocked = run.wait();
      if (blocked) return { state: 'blocked', reason: blocked };
      next = steps.next({ code: 0, stdout: '', stderr: '' });
    } else next = steps.next(step(...next.value));
  }
  return next.value;
}

export function* suiteSteps(run: {
  dir: string;
  factory: string;
  product: string;
  env: NodeJS.ProcessEnv;
  /** Adds a line to the run's log. */
  note: (line: string) => void;
  /**
   * Keeps each test's time from the tests' output, for a run the host did
   * not starve (the installation's runs: contract-times.ts).
   */
  keepTestTimes?: (output: string) => void;
  pace?: StartPace;
  observed?: (
    load: number,
    stretch: ReturnType<typeof worstTestStretch>,
    evidence: ReturnType<typeof hostEvidence>,
    hostStarved: boolean,
  ) => void;
}): Generator<Parameters<SuiteStep> | 'pressure', SuiteOutcome, RunResult> {
  const { dir, factory, product, env } = run;
  for (const folder of ['home', 'tmp'])
    mkdirSync(join(dir, folder), { recursive: true });
  const failed = (reason: string): SuiteOutcome => ({
    state: 'failed',
    reason,
  });
  if (
    (yield [
      'stage the contract suite',
      'bash',
      [
        '-c',
        'cd "$1" && ln -s ../product product && bash scripts/ci/stage-contract.sh product',
        'stage',
        factory,
      ],
      { timeoutMs: FETCH_TIMEOUT_MS, env },
    ]).code
  )
    return failed('the contract suite cannot be staged');
  // Each pnpm step runs inside its checkout, not with --dir from the job's
  // folder: Corepack runs the pnpm that its working folder's package.json
  // pins, and anywhere else its latest, which refuses the checkout's pin.
  for (const folder of [factory, product])
    if (
      (yield [
        `pnpm install in ${folder === factory ? 'factory' : 'product'}`,
        'pnpm',
        ['install', '--frozen-lockfile'],
        { timeoutMs: INSTALL_TIMEOUT_MS, env, cwd: folder },
      ]).code
    )
      return failed('the dependencies cannot be installed');
  // Both drivers check again here, after the installs and before the sampler.
  yield 'pressure';
  // The tests bound chains of real processes by the clock: what the host
  // gave them decides whether a failure is the change's.
  const load = loadavg()[0]!;
  const stopPace = (run.pace ?? startPace)(
    join(dir, 'host-pace'),
    TEST_TIMEOUT_MS + 60_000,
  );
  let tests: RunResult;
  let samples: ReturnType<typeof stopPace>;
  try {
    tests = yield [
      'pnpm test:contract',
      'pnpm',
      ['test:contract'],
      {
        timeoutMs: TEST_TIMEOUT_MS,
        env,
        cwd: factory,
      },
    ];
  } finally {
    samples = stopPace();
  }
  const stretch = worstTestStretch(
    samples,
    testWindows(tests.stdout),
    !!tests.code,
  );
  const evidence = hostEvidence(samples, stretch);
  run.note('host readings: ' + JSON.stringify(evidence));
  const footprints = samples.find((sample) => sample.footprints)?.footprints;
  if (footprints)
    run.note(
      'top memory including compressed or swapped pages: ' +
        JSON.stringify(footprints),
    );
  const residents = samples.find((sample) => sample.residents)?.residents;
  if (residents) run.note('top resident memory: ' + JSON.stringify(residents));
  const memory = memoryStarvation(evidence);
  const hostStarved = starved(stretch) || !!memory;
  run.observed?.(load, stretch, evidence, hostStarved);
  const pace = paceSummary(stretch);
  run.note(pace);
  if (memory) run.note('host memory: ' + memory);
  if (run.keepTestTimes) {
    // A starved run measures the host, not its tests, and runs again.
    if (hostStarved) run.note('test times: not kept, the host starved the run');
    else run.keepTestTimes(tests.stdout);
  }
  const types = yield [
    'pnpm typecheck:contract',
    'pnpm',
    ['typecheck:contract'],
    { timeoutMs: TYPECHECK_TIMEOUT_MS, env, cwd: factory },
  ];
  const test = tests.code
    ? firstFailingTest(`${tests.stdout}\n${tests.stderr}`)
    : undefined;
  const failedTest = test ? { test } : {};
  // A suite that does not typecheck fails wherever it runs.
  if (tests.code && hostStarved && !types.code)
    return {
      state: 'failed',
      reason: memory
        ? 'the contract tests failed under critical memory pressure'
        : 'the contract tests failed while the host starved them',
      starved: memory ?? pace,
      ...failedTest,
    };
  if (tests.code)
    return {
      state: 'failed',
      reason: 'the contract tests failed',
      ...failedTest,
    };
  if (types.code) return failed('the contract suite does not typecheck');
  return { state: 'passed' };
}

/**
 * The first test a Vitest run reported failing, from its `FAIL` lines
 * (` FAIL  |contract| <file> > <describe> > <test>`, or in colour, as with
 * `CI` set, the project as a badge: ` FAIL   contract  <file> > ...` once the
 * colour codes go), as `<file> > <name>`,
 * or the file alone for a file that failed to load; undefined when none is
 * found. The text reaches a builder session, which acts with the owner's
 * login, and a test's name is code of the head under test, so only a
 * contract test file and a name of printable characters pass, the name cut
 * to TEST_NAME_MAX (docs/notes/messaging.md).
 */
export function firstFailingTest(output: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const plain = output.replace(/\x1b\[[0-9;]*m/g, '');
  for (const line of plain.split('\n')) {
    const match =
      /^ FAIL {2}(?:\|[A-Za-z0-9_-]+\| | [A-Za-z0-9_-]+ {2})?(\S+)(?: > (.*)| \[ .* \])?$/.exec(
        line.trimEnd(),
      );
    if (!match) continue;
    const [, file = '', name] = match;
    if (!CONTRACT_TEST_FILE.test(file) || file.split('/').includes('..'))
      continue;
    const shown = name?.replace(/\s+/g, ' ').trim();
    if (!shown || !/^[\x20-\x7e]+$/.test(shown)) return file;
    return `${file} > ${
      shown.length > TEST_NAME_MAX
        ? `${shown.slice(0, TEST_NAME_MAX - 3)}...`
        : shown
    }`;
  }
  return undefined;
}

function pruneLogs(folder: string) {
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => name.endsWith('.log'));
  } catch {
    return;
  }
  // Both lanes prune this folder, so a log may go between the list and here.
  const dated = names
    .flatMap((name) => {
      try {
        return [{ name, at: statSync(join(folder, name)).mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.at - a.at);
  for (const { name } of dated.slice(LOGS_KEPT))
    rmSync(join(folder, name), { force: true });
}

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

/**
 * What the build and test steps run with: PATH and the locale only, a home
 * and temp folder of their own and the shared package store, so they do not
 * use the owner's login, tokens or the live installation by accident. It is
 * no sandbox: the steps run as the owner's user and can read whatever the
 * owner can by absolute path (keys, `gh`'s login, every factory home). The
 * trust boundary is who can push a branch to the factory repository, or to a
 * project whose open pull request a pair line names.
 */
export function contractBuildEnv(
  dir: string,
  scratch: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    PATH: base.PATH ?? '/usr/bin:/bin',
    LANG: base.LANG ?? 'en_US.UTF-8',
    HOME: join(dir, 'home'),
    TMPDIR: join(dir, 'tmp'),
    CI: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    // Each test's duration and limit in the log (contract-times.ts).
    FACTORY_TEST_TIMES: '1',
    npm_config_store_dir: join(scratch, 'contract-pnpm-store'),
  };
}

/**
 * Runs a pass under its lane's lock. A pass that finds an earlier one of its
 * lane still running its suites has nothing to do: one line, success.
 */
export function lockedPass(
  root: string,
  pass: () => boolean,
  out: (line: string) => void,
  options: LockOptions = {},
  lane: Lane = 'pulls',
): boolean {
  let release: () => void;
  try {
    release = takeLock(join(root, laneLock(lane)), options);
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    out(`contract-runs: an earlier ${lane} pass is still running`);
    return true;
  }
  try {
    return pass();
  } finally {
    release();
  }
}

/**
 * One contract run at a time on the installation. Two suites at once on a
 * loaded host took a test past its time limit, and a failed run on a queue
 * draft takes it out of the merge queue.
 *
 * - TURN_LOCK is held for the whole of one run (runOne).
 * - A queue run claims the next turn first (QUEUE_NEXT_LOCK) and keeps the
 *   claim while it waits for a run in flight to end, up to
 *   QUEUE_TURN_WAIT_MS; then its pass ends and a later tick tries again.
 * - A pulls run starts only when it can take both at once, never waiting:
 *   while a queue run waits or runs, the pulls pass stops and the next pass
 *   goes on. So a queue draft waits for at most the one run in flight.
 *
 * Both locks live in the factory home, so a scratch installation with a home
 * of its own takes turns only with itself.
 */
export const TURN_LOCK = 'contract-runs-turn.lock';
export const QUEUE_NEXT_LOCK = 'contract-runs-queue-next.lock';
export const QUEUE_TURN_WAIT_MS = 30 * 60_000;
/** A queue run's wait for the claim, which a pulls run holds only for an instant. */
const NEXT_WAIT_MS = 10_000;

function installationTurn(
  deps: ContractRunDeps,
  lane: Lane,
  waitMs: number,
  out: (line: string) => void,
) {
  // A sibling installation may already own the advisory scratch signal.
  // Both lanes still check the builder handoff after taking the turn.
  let unreserve: (() => void) | undefined;
  try {
    unreserve = reserveContract(deps.scratch, lane);
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    out(
      `contract-runs: ${lane} priority lock is busy or unreadable, using the installation turn alone`,
    );
  }
  let release: (() => void) | null = null;
  let finish: (() => void) | null = null;
  const unlock = () => {
    try {
      release?.();
    } finally {
      unreserve?.();
    }
  };
  try {
    release = takeTurn(deps.root, lane, { waitMs });
    if (!release) return null;
    finish = suiteGate(deps.installation ?? deps.root, deps.now, out);
    if (!finish) {
      out('contract-runs: yielding this turn to builder starts');
      return 'builders' as const;
    }
    const end = finish;
    return () => {
      try {
        end();
      } finally {
        unlock();
      }
    };
  } finally {
    if (!finish) unlock();
  }
}

/** The release of a turn for one run, or null when the lane does not get one now. */
export function takeTurn(
  root: string,
  lane: Lane,
  options: { waitMs?: number; lock?: LockOptions } = {},
): (() => void) | null {
  const queue = lane === 'queue';
  const lock = options.lock ?? {};
  const busy = (error: unknown) => {
    if (!(error instanceof LockBusyError)) throw error;
    return null;
  };
  let releaseNext: () => void;
  try {
    releaseNext = takeLock(join(root, QUEUE_NEXT_LOCK), {
      ...lock,
      timeoutMs: queue ? NEXT_WAIT_MS : 1,
    });
  } catch (error) {
    return busy(error);
  }
  try {
    return takeLock(join(root, TURN_LOCK), {
      ...lock,
      timeoutMs: queue ? (options.waitMs ?? QUEUE_TURN_WAIT_MS) : 1,
    });
  } catch (error) {
    return busy(error);
  } finally {
    releaseNext();
  }
}

/** How often the tick starts a `pulls` pass when none is running. */
export const PULLS_EVERY_MS = 5 * 60_000;
export const PULLS_STARTED = 'contract-runs-pulls.started';

/**
 * Whether the tick should start a `pulls` pass now: none started within
 * PULLS_EVERY_MS. A started pass that finds its lock held ends at once.
 */
export function pullsDue(root: string, now: Date): boolean {
  try {
    const at = Date.parse(readFileSync(join(root, PULLS_STARTED), 'utf8'));
    return !(now.getTime() - at < PULLS_EVERY_MS);
  } catch {
    return true;
  }
}

export function notePullsStarted(root: string, now: Date) {
  writeFileSync(join(root, PULLS_STARTED), now.toISOString(), { mode: 0o600 });
}

/**
 * One tick of the job: a `pulls` pass is started apart (its own process, so
 * the tick never waits for it) when one is due, then the `queue` lane runs
 * here. So a queue draft starts at the next tick, whatever pull requests run.
 */
export function contractTick(deps: {
  root: string;
  now: Date;
  /** `--write` and `contract-runs.on`. */
  writes: boolean;
  startPulls: () => boolean;
  queuePass: () => boolean;
  out: (line: string) => void;
}): boolean {
  if (deps.writes && pullsDue(deps.root, deps.now)) {
    if (deps.startPulls()) notePullsStarted(deps.root, deps.now);
    else deps.out('contract-runs: the pulls pass could not be started');
  }
  return deps.queuePass();
}
