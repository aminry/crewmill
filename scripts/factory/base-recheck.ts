// A pull request's requested checks (`checks.request`) ran on GitHub's test
// merge with the base of their day. A later landing that deletes or renames
// a source file the pull request imports leaves it green and approved, and
// its queue draft fails on the moved import, taking the drafts batched with
// it. So after such a landing the factory asks the checks again on each
// approved head they last passed on before it, and holds that head out of
// the queue until they pass on the new base. A pull request already in the
// queue stays there. What counts as a source file is the project's
// `checks.request.sourcePaths`; a project without it is unchanged.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { askChecks } from './check-request.ts';
import { withLock } from './lock.ts';
import type { PreQueueChecks } from './pr-check-notices.ts';
import { checkoutGit } from './project-bootstrap.ts';
import type { CheckRequestSettings } from './project-types.ts';
import { PRODUCT } from './project.ts';
import { writePrivate } from './seat-state.ts';

export const RECHECK_FILE = 'base-recheck.json';
const LOCK = 'base-recheck.lock';
/**
 * GitHub builds a pull request's test merge on the new base shortly after a
 * landing: a run created sooner may still test the old one. A run counts as
 * on the new base only from this long after the landing, and the factory
 * asks no earlier.
 */
export const MERGE_SETTLE_MS = 2 * 60_000;
/** GitHub's clock may run behind ours by this much. */
const CLOCK_SLACK_MS = 60_000;
/** Landings read in one base move; past it the newest counts as moving files. */
const MAX_COMMITS = 200;
/** Moved files named in the log line. */
const MAX_NAMED = 3;
const SHA = /^[0-9a-f]{40}$/;

/** The newest landing that deleted or renamed a source file. */
export interface MovedSources {
  commit: string;
  /** Its commit time (epoch ms): GitHub's merge time for a squash. */
  at: number;
  /** Some of the files it deleted or renamed away. */
  paths: string[];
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
}

export interface RecheckState {
  /** The base commit last read. */
  base?: string;
  moved?: MovedSources;
  pulls: Record<string, Asked>;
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

/**
 * The newest first-parent landing in `before..after` that deleted a source
 * file or renamed one away (a rename is a delete of its old name), or null.
 * A range that cannot be read, or one longer than MAX_COMMITS, counts as
 * moving files at `after`, since a missed move costs queue drafts and an
 * extra one costs one run.
 */
export function movedSources(
  checkout: string,
  before: string,
  after: string,
  isSource: (path: string) => boolean,
): MovedSources | null {
  const at = (commit: string) =>
    Number(checkoutGit(checkout, 'show', '-s', '--format=%ct', commit).trim()) *
    1000;
  let commits: string[] | null;
  try {
    commits = checkoutGit(
      checkout,
      'rev-list',
      '--first-parent',
      `--max-count=${MAX_COMMITS + 1}`,
      `${before}..${after}`,
    )
      .split('\n')
      .filter(Boolean);
  } catch {
    // The old base is gone from the checkout, as after a forced push.
    commits = null;
  }
  if (!commits || commits.length > MAX_COMMITS)
    return { commit: after, at: at(after), paths: [] };
  for (const commit of commits) {
    const parent = checkoutGit(
      checkout,
      'rev-list',
      '--parents',
      '-n',
      '1',
      commit,
    )
      .trim()
      .split(' ')[1];
    if (!parent) continue;
    const gone = checkoutGit(
      checkout,
      'diff-tree',
      '-r',
      '-z',
      '--no-renames',
      '--diff-filter=D',
      '--name-only',
      parent,
      commit,
    )
      .split('\0')
      .filter((path) => path && isSource(path));
    if (gone.length)
      return { commit, at: at(commit), paths: gone.slice(0, MAX_NAMED) };
  }
  return null;
}

/**
 * Read the base's landings since the last pass and keep the newest that
 * moved a source file. The first pass records the base only.
 */
export function observeLandings(options: {
  root: string;
  checkout: string;
  base: string;
  settings: CheckRequestSettings;
  out: (line: string) => void;
}): void {
  const { root, checkout, base, settings, out } = options;
  if (!SHA.test(base)) throw new Error('invalid base commit');
  update(root, (state) => {
    if (state.base === base) return;
    const before = state.base;
    state.base = base;
    if (!before) return;
    const moved = movedSources(checkout, before, base, sourceMatcher(settings));
    if (!moved || (state.moved && state.moved.at > moved.at)) return;
    state.moved = moved;
    out(
      `base-recheck: ${moved.commit.slice(0, 8)} deleted or renamed source files${moved.paths.length ? ` (${moved.paths.join(', ')})` : ''}: approved heads checked before it are checked again before they queue`,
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
    Object.entries(state.pulls).every(
      ([number, asked]) => open.get(Number(number)) === asked.head,
    )
  )
    return;
  update(root, (fresh) => {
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
  /**
   * Tells the pull request's owner, or the lead, that its checks failed
   * again; false when it was not delivered, so a later pass tells again.
   */
  tell?: (message: string) => boolean;
}

/**
 * Why an approved head is held out of the queue for its checks on the new
 * base, or null when it is not: no landing moved source files since they
 * last passed on it, or they passed again since. A head they passed on
 * before such a landing has them asked again, once per head and landing,
 * and is held until they pass; one they then fail on is held, and its owner
 * is told once. `checks` is the head's Pre-queue checks result
 * (`preQueueChecks`), null while none decides it.
 */
export function recheckHold(
  deps: RecheckDeps,
  pull: RecheckPull,
  checks: PreQueueChecks | null,
): string | null {
  const { settings, now } = deps;
  if (!settings?.sourcePaths?.length || pull.base !== PRODUCT.base) return null;
  const state = readRecheckState(deps.root);
  const moved = state.moved;
  if (!moved) return null;
  const subject = `#${pull.number} at ${pull.head}`;
  const asked =
    state.pulls[pull.number]?.head === pull.head
      ? state.pulls[pull.number]
      : undefined;
  const landing = `${moved.commit.slice(0, 8)} deleted or renamed source files`;
  if (!checks)
    return asked ? `its checks are asked again since ${landing}` : null;
  // The run asked for: created since the ask, and on the new base.
  if (
    asked &&
    checks.decidedAt >=
      Math.max(asked.at - CLOCK_SLACK_MS, moved.at + MERGE_SETTLE_MS)
  ) {
    if (checks.result === 'green') {
      if (deps.write)
        update(deps.root, (fresh) => {
          if (fresh.pulls[pull.number]?.head === pull.head)
            delete fresh.pulls[pull.number];
        });
      return null;
    }
    const reason = `its checks failed when asked again after ${landing}`;
    if (deps.write && !asked.told && deps.tell) {
      const told = deps.tell(
        `${PRODUCT.repo}#${pull.number} at ${pull.head} is not queued: ${reason} on ${PRODUCT.base}, so its queue draft would fail too. Merge ${PRODUCT.base}, fix what moved, and push. ${checks.link}`,
      );
      if (told)
        update(deps.root, (fresh) => {
          const entry = fresh.pulls[pull.number];
          if (entry?.head === pull.head) entry.told = true;
        });
    }
    return reason;
  }
  // Passed, or failed, on the new base already: nothing to ask.
  if (checks.decidedAt >= moved.at + MERGE_SETTLE_MS) return null;
  // A red on an older base keeps the head out of the queue by itself, and
  // only a push can change it.
  if (checks.result !== 'green') return null;
  const why = `its checks last passed before ${landing}`;
  if (asked?.commit === moved.commit) return `${why}; asked again`;
  if (now.getTime() < moved.at + MERGE_SETTLE_MS)
    return `${why}; asked again once GitHub's test merge has the landing`;
  if (!deps.write) return `${why}; would ask again`;
  // Asked meanwhile by another caller: true; refused: GitHub's reason.
  const refused = update(deps.root, (fresh) => {
    const entry = fresh.pulls[pull.number];
    if (entry?.head === pull.head && entry.commit === moved.commit) return true;
    const reason = askChecks(deps.run, settings, {
      number: pull.number,
      head: pull.head,
      branch: pull.branch,
      labels: pull.labels,
    });
    if (reason) return reason;
    fresh.pulls[pull.number] = {
      head: pull.head,
      commit: moved.commit,
      at: now.getTime(),
    };
    return null;
  });
  if (refused === true) return `${why}; asked again`;
  if (refused) {
    deps.out(`base-recheck: ${subject}: ${refused}; will retry`);
    return `${why}; could not ask again`;
  }
  deps.out(`base-recheck: ${subject}: asked its checks again after ${landing}`);
  return `${why}; asked again`;
}
