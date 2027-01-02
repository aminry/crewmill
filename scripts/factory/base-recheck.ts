// A pull request's requested checks (`checks.request`) ran on GitHub's test
// merge with the base of their day. A later landing that deletes or renames
// a source file the pull request imports leaves it green and approved, and
// its queue draft fails on the moved import, taking the drafts batched with
// it. So after such a landing the factory asks the checks again on each
// approved head they last passed on before it, and holds that head out of
// the queue until they pass on the new base. A pull request already in the
// queue stays there. What counts as a source file is the project's
// `checks.request.sourcePaths`, with `kind: label` only, since a dispatch run
// tests the branch head and not its merge with the base; a project without
// it is unchanged. The landings are read from GitHub, not from a checkout,
// which moves only when it is fetched.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedOutMerge } from './checkout-merge.ts';
import { askChecks } from './check-request.ts';
import { withLock } from './lock.ts';
import type { PreQueueChecks } from './pr-check-notices.ts';
import type { CheckRequestSettings } from './project-types.ts';
import { PRODUCT } from './project.ts';
import { json, type Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';

export const RECHECK_FILE = 'base-recheck.json';
const LOCK = 'base-recheck.lock';
/** Delay the first label request only. Run creation cannot prove a checkout. */
export const MERGE_SETTLE_MS = 2 * 60_000;
/** Escalate a prolonged hold and space out subsequent attempts. */
const NOTICE_MS = 30 * 60_000;
const RETRY_MS = 15 * 60_000;
/**
 * Landings read in one base move, one commit read each; past it, or when the
 * old base is not among the newest 100 commits, the move counts as moving
 * files when it was seen.
 */
const MAX_COMMITS = 30;
/** GitHub lists at most this many files of a commit in one read. */
const PAGE_SIZE = 100;
const MAX_FILES = 3000;
/** Moved files named in the log line. */
const MAX_NAMED = 3;
const SHA = /^[0-9a-f]{40}$/;

/** The newest landing that deleted or renamed a source file. */
export interface MovedSources {
  commit: string;
  /** Earliest time to ask for another run (epoch ms). */
  at: number;
  /** Some of the files it deleted or renamed away. */
  paths: string[];
  reason?: string;
}

/** A head whose checks the factory asked again. */
interface Asked {
  head: string;
  /** The moving landing it was asked for. */
  commit: string;
  /** When it was asked (epoch ms). */
  at: number;
  /** Its owner, or the lead, was told the checks failed again. */
  told?: true;
  /** Time of the first ask, retained across retries on this landing. */
  started?: number;
  /** Run visible before the label request. The run id changes on each label event. */
  run?: number;
  attempt?: number;
  /** Stale result that requested a guarded reopen, until a label starts the deciding run. */
  staleRun?: number;
  refresh?: number;
  /** Set on the first label request after the reopen. */
  reopened?: number;
  ready?: boolean;
  conflict?: true;
  warned?: true;
  overdue?: true;
  /** Merge that last prompted a guarded reopen. */
  stale?: string;
}

export interface RecheckState {
  /** The base commit last read. */
  base?: string;
  moved?: MovedSources;
  pulls: Record<string, Asked>;
  /** A label failure holds a head even before the first successful ask. */
  failures?: Record<
    string,
    { head: string; commit: string; since: number; overdue?: true }
  >;
  /** Immutable checkout proofs, scoped to this landing, head and Actions attempt. */
  passed?: Record<
    string,
    { head: string; commit: string; run: number; attempt: number }
  >;
}

export function readRecheckState(root: string): RecheckState {
  const file = join(root, RECHECK_FILE);
  if (!existsSync(file)) return { pulls: {} };
  const state = JSON.parse(readFileSync(file, 'utf8')) as RecheckState;
  if (
    !state ||
    typeof state !== 'object' ||
    !state.pulls ||
    typeof state.pulls !== 'object'
  )
    throw new Error('invalid base recheck state');
  return state;
}

/**
 * One change at a time: the automatic pass and `crewmill queue` share the
 * state, and an ask is made under the lock (two GitHub writes of up to 15 s
 * each), so two callers never ask for the same head.
 */
function update<T>(root: string, change: (state: RecheckState) => T): T {
  return withLock(
    join(root, LOCK),
    () => {
      const state = readRecheckState(root);
      const result = change(state);
      writePrivate(join(root, RECHECK_FILE), JSON.stringify(state));
      return result;
    },
    { timeoutMs: 60_000 },
  );
}

const sourceMatcher = (settings: CheckRequestSettings) => {
  const patterns = (settings.sourcePaths ?? []).map(
    ({ source, flags }) => new RegExp(source, flags),
  );
  return (path: string) => patterns.some((pattern) => pattern.test(path));
};

interface ListedCommit {
  sha?: unknown;
  parents?: { sha?: unknown }[];
  commit?: { committer?: { date?: unknown } };
}

interface CommitFiles extends ListedCommit {
  files?: {
    filename?: unknown;
    status?: unknown;
    previous_filename?: unknown;
  }[];
}

const repoPath = (path: string) => `repos/${PRODUCT.repo}/${path}`;

/** The base branch's head commit on GitHub. */
function baseHead(run: Runner): string {
  const ref = json<{ object?: { sha?: unknown } }>(run, 'gh', [
    'api',
    repoPath(
      `git/ref/heads/${PRODUCT.base.split('/').map(encodeURIComponent).join('/')}`,
    ),
  ]).object?.sha;
  if (typeof ref !== 'string' || !SHA.test(ref))
    throw new Error('unreadable base head');
  return ref;
}

/**
 * The newest first-parent landing in `before..after` that deleted a source
 * file or renamed one away (a rename is a delete of its old name), or null.
 * A range it cannot follow (the old base is not among the newest 100
 * commits, as after a forced push, or more than MAX_COMMITS landings), or a
 * landing whose files cannot be read whole, counts as moving files, since a
 * missed move costs queue drafts and an extra one costs one run. A failed
 * read of the commit list throws.
 */
export function movedSources(
  run: Runner,
  before: string,
  after: string,
  isSource: (path: string) => boolean,
  seen: number,
): MovedSources | null {
  const listed = json<ListedCommit[]>(run, 'gh', [
    'api',
    repoPath(`commits?sha=${after}&per_page=100`),
  ]);
  if (!Array.isArray(listed)) throw new Error('unreadable base commits');
  const bySha = new Map(listed.map((commit) => [commit.sha, commit]));
  const moving = (commit: string, date: unknown, paths: string[]) => {
    const landed = typeof date === 'string' ? Date.parse(date) : Number.NaN;
    return {
      commit,
      at:
        (Number.isFinite(landed) ? Math.min(landed, seen) : seen) +
        MERGE_SETTLE_MS,
      paths,
    };
  };
  const chain: ListedCommit[] = [];
  for (let cursor: unknown = after; cursor !== before;) {
    const commit = bySha.get(cursor);
    if (!commit || chain.length >= MAX_COMMITS)
      return moving(after, undefined, []);
    chain.push(commit);
    cursor = commit.parents?.[0]?.sha;
  }
  for (const commit of chain) {
    const sha = commit.sha as string;
    const date = commit.commit?.committer?.date;
    const names = new Set<unknown>();
    const files: NonNullable<CommitFiles['files']> = [];
    for (let page = 1; files.length < MAX_FILES; page++) {
      try {
        const result = json<CommitFiles>(run, 'gh', [
          'api',
          repoPath(`commits/${sha}?per_page=${PAGE_SIZE}&page=${page}`),
        ]);
        if (
          result.sha !== sha ||
          !Array.isArray(result.files) ||
          result.files.length > PAGE_SIZE ||
          result.files.some(
            (file) =>
              typeof file.filename !== 'string' ||
              !file.filename ||
              typeof file.status !== 'string' ||
              ![
                'added',
                'modified',
                'removed',
                'renamed',
                'copied',
                'changed',
                'unchanged',
              ].includes(file.status) ||
              (file.status === 'renamed' &&
                typeof file.previous_filename !== 'string'),
          )
        )
          throw new Error('invalid file list');
        for (const { filename } of result.files) {
          if (names.has(filename)) throw new Error('duplicate path');
          names.add(filename);
        }
        files.push(...result.files);
        if (result.files.length < PAGE_SIZE) break;
      } catch {
        return {
          ...moving(sha, date, []),
          reason: `could not read file page ${page}`,
        };
      }
    }
    if (files.length >= MAX_FILES)
      return {
        ...moving(sha, date, []),
        reason: 'incomplete file list at 3000 files',
      };
    const gone = files
      .flatMap(({ filename, status, previous_filename: previous }) =>
        status === 'removed'
          ? [filename]
          : status === 'renamed'
            ? [previous]
            : [],
      )
      .filter(
        (path): path is string => typeof path === 'string' && isSource(path),
      );
    if (gone.length) return moving(sha, date, gone.slice(0, MAX_NAMED));
  }
  return null;
}

/** Whether a project's requested checks are asked again after such a landing. */
export const rechecks = (
  settings: CheckRequestSettings | null | undefined,
): settings is CheckRequestSettings =>
  settings?.kind === 'label' && Boolean(settings.sourcePaths?.length);

/**
 * Read the base's landings on GitHub since the last pass and keep the newest
 * that moved a source file. The first pass records the base only. A failed
 * read throws and records nothing, so callers hold what it would decide.
 */
export function observeLandings(options: {
  root: string;
  run: Runner;
  settings: CheckRequestSettings;
  now: Date;
  out: (line: string) => void;
}): void {
  const { root, run, settings, now, out } = options;
  const head = baseHead(run);
  if (readRecheckState(root).base === head) return;
  // Under the lock, so the automatic pass and `crewmill queue` read one move once.
  update(root, (state) => {
    if (state.base === head) return;
    const before = state.base;
    if (!before) {
      state.base = head;
      return;
    }
    const moved = movedSources(
      run,
      before,
      head,
      sourceMatcher(settings),
      now.getTime(),
    );
    state.base = head;
    // The first-parent walk establishes order even with a backdated commit.
    if (!moved) return;
    state.moved = moved;
    delete state.passed;
    delete state.failures;
    out(
      `base-recheck: ${moved.commit.slice(0, 8)} ${moved.reason ?? 'deleted or renamed source files'}${moved.paths.length ? ` (${moved.paths.join(', ')})` : ''}: approved heads checked before it are checked again before they queue`,
    );
  });
}

/** Forget the heads of pull requests no longer open at them. */
export function pruneRechecks(
  root: string,
  open: ReadonlyMap<number, string>,
): void {
  const state = readRecheckState(root);
  if (
    Object.entries(state.failures ?? {}).every(
      ([key, failure]) => open.get(Number(key)) === failure.head,
    ) &&
    Object.entries(state.passed ?? {}).every(
      ([key, pass]) => open.get(Number(key)) === pass.head,
    ) &&
    Object.entries(state.pulls).every(
      ([number, asked]) => open.get(Number(number)) === asked.head,
    )
  )
    return;
  update(root, (fresh) => {
    for (const [key, failure] of Object.entries(fresh.failures ?? {}))
      if (open.get(Number(key)) !== failure.head && fresh.failures)
        delete fresh.failures[key];
    for (const [key, pass] of Object.entries(fresh.passed ?? {}))
      if (open.get(Number(key)) !== pass.head) delete fresh.passed![key];
    for (const [number, asked] of Object.entries(fresh.pulls))
      if (open.get(Number(number)) !== asked.head) delete fresh.pulls[number];
  });
}

export interface RecheckPull {
  number: number;
  head: string;
  branch: string;
  base: string;
  labels: readonly { name: string }[] | undefined;
}

export interface RecheckDeps {
  root: string;
  run: Parameters<typeof askChecks>[0];
  settings: CheckRequestSettings | null;
  now: Date;
  write: boolean;
  out: (line: string) => void;
  /** A pre-admission read can send notices but may never start checks. */
  observeOnly?: boolean;
  lead?: (message: string) => boolean;
  /**
   * Tells the pull request's owner, or the lead, that its checks failed
   * again; false when it was not delivered, so a later pass tells again.
   */
  tell?: (message: string) => boolean;
}

interface MergeCommit {
  sha: string;
  parents: { sha: string }[];
}

/** Whether `commit` descends from `ancestor` on GitHub (`compare/ancestor...commit`). */
function containsCommit(run: Runner, commit: string, ancestor: string) {
  if (!SHA.test(commit) || !SHA.test(ancestor)) return null;
  if (commit === ancestor) return true;
  try {
    const comparison = json<{
      merge_base_commit?: { sha: string };
    }>(run, 'gh', [
      'api',
      repoPath(`compare/${ancestor}...${commit}?per_page=1`),
    ]);
    if (
      !comparison.merge_base_commit ||
      !SHA.test(comparison.merge_base_commit.sha)
    )
      return null;
    return comparison.merge_base_commit.sha === ancestor;
  } catch {
    return null;
  }
}

/** An Actions head SHA identifies the branch, so verify both checkout parents. */
export function includesLanding(
  run: Runner,
  merge: string,
  head: string,
  landing: string,
) {
  if (![merge, head, landing].every((value) => SHA.test(value))) return null;
  try {
    const commit = json<MergeCommit>(run, 'gh', [
      'api',
      repoPath(`git/commits/${merge}`),
    ]);
    const base = commit.parents[0]?.sha;
    if (
      commit.sha !== merge ||
      commit.parents.length !== 2 ||
      commit.parents[1]?.sha !== head ||
      !base ||
      !SHA.test(base)
    )
      return null;
    return containsCommit(run, base, landing);
  } catch {
    return null;
  }
}

function evidence(
  run: Runner,
  pull: RecheckPull,
  checks: Pick<PreQueueChecks, 'jobs'>,
  landing: string,
) {
  let merge: string | null;
  try {
    merge = checkedOutMerge(run, pull.number, checks.jobs);
  } catch {
    return { reason: 'unreadable checkout receipt' };
  }
  if (!merge) return { reason: 'missing checkout receipt' };
  const current = includesLanding(run, merge, pull.head, landing);
  if (current === null) return { reason: 'could not verify test merge' };
  if (!current) return { reason: 'stale test merge', stale: merge };
  return { reason: null };
}

// The first response after a write can still list the run from before it.
// Keep the highest run and attempt seen across both the reopen and the label.
function labelCutoff(previous: Asked | undefined, checks: PreQueueChecks) {
  const latestRun = checks.latestRunId ?? checks.runId;
  const latestAttempt =
    checks.latestRunId !== undefined
      ? (checks.latestAttempt ?? 1)
      : checks.attempt;
  const run = Math.max(
    previous?.run ?? 0,
    previous?.staleRun ?? 0,
    checks.runId,
    latestRun,
  );
  const attempt = Math.max(
    run === previous?.run ? (previous.attempt ?? 1) : 1,
    run === checks.runId ? checks.attempt : 1,
    run === latestRun ? latestAttempt : 1,
  );
  return { run, attempt };
}

const isNewerRun = (
  asked: Asked,
  checks: Pick<PreQueueChecks, 'runId' | 'attempt'>,
) =>
  checks.runId > (asked.run ?? 0) ||
  (checks.runId === asked.run && checks.attempt > (asked.attempt ?? 1));

export function recheckHold(
  deps: RecheckDeps,
  pull: RecheckPull,
  checks: PreQueueChecks | null,
): string | null {
  const { settings, now } = deps;
  if (!rechecks(settings) || pull.base !== PRODUCT.base) return null;
  const state = readRecheckState(deps.root);
  const moved = state.moved;
  if (!moved) return null;
  if (
    !SHA.test(pull.head) ||
    !SHA.test(moved.commit) ||
    !Number.isSafeInteger(pull.number) ||
    pull.number <= 0
  )
    return 'invalid recheck identity';
  const subject = `#${pull.number} at ${pull.head}`;
  const landing = `${moved.commit.slice(0, 8)} ${moved.reason ?? 'deleted or renamed source files'}`;
  const why = `its checks last passed before ${landing}`;
  const at = now.getTime();
  const previous = state.pulls[pull.number];
  const asked =
    previous?.head === pull.head && previous.commit === moved.commit
      ? previous
      : undefined;
  // The jobs are read on each pass. A rerun gets its own attempt and must
  // present a new checkout receipt, even after another attempt succeeded.
  const verified = state.passed?.[pull.number];
  const hasReceipt = (candidate: Pick<PreQueueChecks, 'runId' | 'attempt'>) =>
    verified?.head === pull.head &&
    verified.commit === moved.commit &&
    verified.run === candidate.runId &&
    verified.attempt === candidate.attempt;
  const cached = checks && hasReceipt(checks);
  const latestRun = checks?.latestRunId ?? checks?.runId ?? 0;
  const newerThanAsk = Boolean(checks && asked && isNewerRun(asked, checks));
  // An active ask already rejected runs up to asked.run. While a newer run on
  // the head is incomplete, only a newer complete run (or a head that itself
  // descends from the moving landing) can satisfy the hold.
  const supersededByAsk =
    Boolean(asked) &&
    Boolean(checks) &&
    checks!.runId !== latestRun &&
    !newerThanAsk;
  let proof =
    !checks || checks.running
      ? { reason: 'waiting for required jobs' }
      : !asked && checks.result === 'red'
        ? { reason: 'waiting for required jobs' }
        : !checks.completeRun
          ? checks.result === 'green' &&
            containsCommit(deps.run, pull.head, moved.commit) === true
            ? { reason: null }
            : { reason: 'waiting for required jobs' }
          : cached && !supersededByAsk
            ? { reason: null }
            : containsCommit(deps.run, pull.head, moved.commit) === true
              ? { reason: null }
              : supersededByAsk
                ? { reason: 'waiting for required jobs' }
                : evidence(deps.run, pull, checks, moved.commit);
  // Only a complete green on this head can supply skipped jobs. Verify
  // the refresh's own checkout and bind the receipt to its run and attempt.
  if (
    proof.reason &&
    checks?.refresh &&
    checks.completeRun &&
    checks.result === 'green' &&
    !checks.running &&
    (!asked || isNewerRun(asked, checks.refresh))
  ) {
    checks = { ...checks, ...checks.refresh };
    proof = hasReceipt(checks)
      ? { reason: null }
      : evidence(deps.run, pull, checks, moved.commit);
  }
  // A newer passing Pre-queue run that cannot prove admission on its own can
  // still prove a stale test merge so the guarded reopen runs instead of holding.
  if (
    proof.reason &&
    !proof.stale &&
    checks?.staleProbe &&
    !checks.running &&
    asked &&
    !asked.refresh &&
    isNewerRun(asked, checks.staleProbe)
  ) {
    const probed = evidence(deps.run, pull, checks.staleProbe, moved.commit);
    if (probed.stale) {
      checks = { ...checks, ...checks.staleProbe };
      proof = probed;
    }
  }
  if (checks && !proof.reason && checks.result === 'green' && !asked?.refresh) {
    if (
      !deps.write ||
      (hasReceipt(checks) && !asked && !state.failures?.[pull.number])
    )
      return null;
    return update(deps.root, (fresh) => {
      if (fresh.moved?.commit !== moved.commit)
        return 'base changed during verification';
      const entry = fresh.pulls[pull.number];
      if (entry?.head === pull.head && entry.commit === moved.commit) {
        if (entry.refresh) return 'waiting for test merge refresh';
        delete fresh.pulls[pull.number];
      }
      if (fresh.failures) delete fresh.failures[pull.number];
      (fresh.passed ??= {})[pull.number] = {
        head: pull.head,
        commit: moved.commit,
        run: checks.runId,
        attempt: checks.attempt,
      };
      return null;
    });
  }
  if (
    !asked &&
    (!checks || checks.result === 'red' || deps.observeOnly || checks.running)
  )
    return 'waiting for required jobs';
  if (!asked && at < moved.at)
    return `${why}; asked again once GitHub's test merge has the landing`;
  if (!deps.write)
    return asked ? (proof.reason ?? why) : `${why}; would ask again`;
  return update(deps.root, (fresh) => {
    if (fresh.moved?.commit !== moved.commit)
      return 'base changed during verification';
    const entry = fresh.pulls[pull.number];
    if (
      entry?.head === pull.head &&
      entry.commit === moved.commit &&
      entry.at !== asked?.at
    )
      return `${why}; asked again`;
    const active =
      entry?.head === pull.head && entry.commit === moved.commit
        ? entry
        : undefined;
    if (active) {
      const message = `${PRODUCT.repo}${subject} held after landing ${moved.commit}`;
      const newer = Boolean(checks && isNewerRun(active, checks));
      const holdReason = active.conflict
        ? 'test merge conflicts with the base'
        : active.refresh
          ? 'waiting for test merge refresh'
          : (proof.reason ?? 'checks failed');
      if (
        !active.overdue &&
        at - (active.started ?? active.at) >= NOTICE_MS &&
        deps.lead?.(`${message} for 30 minutes: ${holdReason}.`)
      )
        active.overdue = true;
      if (
        newer &&
        !proof.reason &&
        checks?.result === 'red' &&
        !active.refresh
      ) {
        const reason = `its checks failed when asked again after ${landing}`;
        if (
          !active.told &&
          deps.tell?.(
            `${PRODUCT.repo}${subject} is not queued: ${reason} on ${PRODUCT.base}, so its queue draft would fail too. Merge ${PRODUCT.base}, fix what moved, and push. ${checks.link}`,
          )
        )
          active.told = true;
        return reason;
      }
      if (deps.observeOnly || !checks || checks.running) return holdReason;
      if (active.conflict)
        return 'test merge conflicts with the base; waiting for a push';
      if (active.refresh && !active.ready)
        return 'waiting for test merge refresh';
      if (
        newer &&
        proof.stale &&
        !active.reopened &&
        !active.ready &&
        (!active.stale || at - active.at >= RETRY_MS)
      ) {
        active.stale = proof.stale;
        active.staleRun = checks.runId;
        active.refresh = at;
        return 'stale test merge; refresh requested';
      }
      if (
        active.reopened &&
        newer &&
        proof.stale &&
        !active.warned &&
        deps.lead?.(
          `${message}: test merge ${proof.stale} still lacks the landing after refresh. Will retry.`,
        )
      )
        active.warned = true;
      // Do not cancel a running job with a premature label event.
      if (!active.ready && at - active.at < RETRY_MS)
        return `${why}; asked again`;
    }
    if (deps.observeOnly || !checks || checks.running)
      return 'waiting for checks';
    if (pull.labels === undefined) return 'waiting for current labels';

    const prior = fresh.failures?.[pull.number];
    const blocked =
      prior?.head === pull.head && prior.commit === moved.commit
        ? prior
        : undefined;
    const reason = askChecks(deps.run, settings, pull);
    if (reason) {
      if (!active) {
        const failure = blocked ?? {
          head: pull.head,
          commit: moved.commit,
          since: at,
        };
        (fresh.failures ??= {})[pull.number] = failure;
        if (
          !failure.overdue &&
          at - failure.since >= NOTICE_MS &&
          deps.lead?.(
            `${PRODUCT.repo}${subject} held after landing ${moved.commit} for 30 minutes: could not request checks.`,
          )
        )
          failure.overdue = true;
      }
      deps.out(`base-recheck: ${subject}: ${reason}; will retry`);
      return `${why}; could not ask again`;
    }
    if (fresh.failures) delete fresh.failures[pull.number];
    fresh.pulls[pull.number] = {
      ...active,
      head: pull.head,
      commit: moved.commit,
      at,
      started: active?.started ?? blocked?.since ?? at,
      overdue: active?.overdue ?? blocked?.overdue,
      ...labelCutoff(active, checks),
      staleRun: undefined,
      refresh: undefined,
      ready: undefined,
      reopened: active?.ready ? at : active?.reopened,
    };
    deps.out(
      `base-recheck: ${subject}: asked its checks again after ${landing}`,
    );
    return `${why}; asked again`;
  });
}

/** Only the refresh worker may complete a request, after its guarded reopen. */
export function finishSourceRefresh(
  root: string,
  number: number,
  head: string,
  requested: number,
  outcome: 'ready' | 'conflicts' = 'ready',
) {
  update(root, (state) => {
    const entry = state.pulls[number];
    if (entry?.head !== head || entry.refresh !== requested) return;
    if (outcome === 'conflicts') entry.conflict = true;
    else entry.ready = true;
  });
}
