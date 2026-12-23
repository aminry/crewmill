// Which landing broke which test. A failing
// test that the previous full run also reported is already known. Each new one
// is replayed between the most recent earlier full run that did not report it
// and the red commit, so attribution needs no fully green run. A landing is
// named only after it failed twice and its parent passed twice: one lucky run
// of a flaky test must not blame anybody.
import {
  isRunLevel,
  type Commit,
  type Outcome,
  type Run,
  type SafetyGitHub,
  type Spec,
} from './main-safety-github.ts';

// A baseline that fails on replay gives way to the next earlier full run.
const CANDIDATES = 3;

export interface Investigation {
  run: Run;
  /** Already failing in the previous full run, `since` being that run. */
  known: { spec: Spec; since: number }[];
  /** New failures whose baseline has not passed a replay yet. */
  unconfirmed: {
    spec: Spec;
    candidates: string[];
    failedAtBaseline?: boolean;
    /** Earliest baseline candidate where this spec failed on replay. */
    failedHigh?: string;
  }[];
  /** Tests that failed when replayed at every baseline candidate (already known). */
  baselineFailed?: Spec[];
  /** New failures with a passing baseline, not yet reproduced at the red SHA. */
  confirmed: { spec: Spec; low: string }[];
  segments: { low: string; high: string; specs: Spec[] }[];
  /** Bisected landings waiting for the second replay of parent and landing. */
  checks: (Culprit & { parentHeld?: boolean })[];
  culprits: Culprit[];
  unexplained: { spec: Spec; reason: string }[];
  pending?: {
    sha: string;
    at: number;
    firstAt?: number;
    runId?: number;
    attempts?: number;
  };
  /** Replay workflow run IDs already consumed by this investigation. */
  usedReplays?: number[];
  /** Consecutive replay workflow failures, including unreadable results. */
  replayFailures?: number;
  /** When each landing was first verified, even if notices were undelivered. */
  attributedAt?: Record<string, number>;
  /** Notices and records already made, so a retried report repeats none. */
  told: string[];
  attempts?: Record<string, number>;
  /** Red issues whose comment was given up, for the lead's summary. */
  uncommented?: number[];
  /** The red issues read for each culprit, so a retry comments without searching. */
  issues?: Record<string, { found: [number, Spec[]][]; unread: boolean }>;
  /** Open flaky issues read for already-known / baseline-failing tests. */
  knownIssues?: { found: [number, Spec[]][]; unread: boolean };
}

export interface Culprit {
  sha: string;
  parent: string;
  specs: Spec[];
  /** Tests that did not exist, or were skipped, before the landing. */
  added: Spec[];
  /** Base SHA where replay passed when attributed by single touching landing. */
  specChangeBase?: string;
  /** True when at least one spec for this culprit passed twice-each replay checks. */
  replayConfirmed?: boolean;
}

export interface ReplayContext {
  history?: Commit[];
  touchingLandings?: (
    base: string,
    head: string,
    file: string,
  ) => string[] | null;
}

export function between(history: Commit[], base: string, head?: string) {
  const start = history.findIndex(({ sha }) => sha === base);
  const end =
    head === undefined
      ? history.length - 1
      : history.findIndex(({ sha }) => sha === head);
  return start >= 0 && end >= start ? history.slice(start, end + 1) : null;
}

/** An entry without a test name stands for every test in its file. */
export const sameTest = (a: Spec, b: Spec) =>
  a.suite === b.suite &&
  a.file === b.file &&
  a.project === b.project &&
  (a.test === undefined || b.test === undefined || a.test === b.test);

export const reports = (failures: Spec[], spec: Spec) =>
  failures.some((failure) => sameTest(failure, spec));

/**
 * What a full run reported as failing, or null when it says nothing about the
 * tests: cancelled, unfinished, or red with no failed test in its report. A
 * run-level failure names no test, so a run red with only those is no baseline.
 */
export function evidence(github: SafetyGitHub, run: Run): Spec[] | null {
  if (run.status !== 'completed' || run.conclusion === 'cancelled') return null;
  if (run.conclusion === 'success') return [];
  const failures = github.failures(run.id)?.filter((spec) => !isRunLevel(spec));
  return failures?.length ? failures : null;
}

/** Why a run-level failure is never attributed to a landing. */
export const RUN_LEVEL_REASON =
  'The run failed without a failing test (unhandled errors, a web server, a global setup or a time limit), so there is no test to replay: read its log.';

/** Sorts a red run's failures into known and new ones, or says why it cannot. */
export function openInvestigation(
  github: SafetyGitHub,
  red: Run,
  runs: Run[],
  history: Commit[],
): Investigation | string {
  const failures = github.failures(red.id);
  if (!failures?.length)
    return 'The failed jobs did not supply replayable spec evidence.';
  const position = new Map(history.map(({ sha }, index) => [sha, index]));
  const head = position.get(red.head_sha);
  if (head === undefined)
    return 'The commits under investigation are outside available first-parent history.';
  const earlier = runs
    .filter(
      (run) =>
        run.id < red.id && (position.get(run.head_sha) ?? Infinity) <= head,
    )
    .sort((a, b) => b.id - a.id);
  const read = new Map<number, Spec[] | null>();
  const failuresOf = (run: Run) => {
    if (!read.has(run.id)) read.set(run.id, evidence(github, run));
    return read.get(run.id)!;
  };
  const work: Investigation = {
    run: red,
    known: [],
    unconfirmed: [],
    confirmed: [],
    segments: [],
    checks: [],
    culprits: [],
    unexplained: [],
    told: [],
  };
  const previous = earlier.find((run) => failuresOf(run) !== null);
  for (const spec of failures) {
    if (isRunLevel(spec)) {
      work.unexplained.push({ spec, reason: RUN_LEVEL_REASON });
      continue;
    }
    if (!previous) {
      work.unexplained.push({
        spec,
        reason: 'No earlier full run on this history published its results.',
      });
      continue;
    }
    if (reports(failuresOf(previous)!, spec)) {
      work.known.push({ spec, since: previous.id });
      continue;
    }
    const candidates: string[] = [];
    for (const run of earlier) {
      const failed = failuresOf(run);
      if (!failed || reports(failed, spec) || candidates.includes(run.head_sha))
        continue;
      candidates.push(run.head_sha);
      if (candidates.length === CANDIDATES) break;
    }
    if (candidates[0] === red.head_sha)
      work.unexplained.push({
        spec,
        reason: 'It passed in an earlier full run of the same commit.',
      });
    else
      work.unconfirmed.push({
        spec,
        candidates: candidates.filter((sha) => sha !== red.head_sha),
      });
  }
  return work;
}

function unexplained(work: Investigation, specs: Spec[], reason: string) {
  for (const spec of specs) work.unexplained.push({ spec, reason });
}

/** The next commit to replay and its tests; null when every test is settled. */
export function nextReplay(
  work: Investigation,
  history: Commit[],
): { sha: string; specs: Spec[] } | null {
  const sha = work.unconfirmed[0]?.candidates[0];
  if (sha)
    return {
      sha,
      specs: work.unconfirmed
        .filter(({ candidates }) => candidates[0] === sha)
        .map(({ spec }) => spec),
    };
  if (work.confirmed.length)
    return {
      sha: work.run.head_sha,
      specs: work.confirmed.map(({ spec }) => spec),
    };
  for (;;) {
    const check = work.checks[0];
    if (check)
      return {
        sha: check.parentHeld ? check.sha : check.parent,
        specs: check.specs,
      };
    const segment = work.segments[0];
    if (!segment) return null;
    const { low, high, specs } = segment;
    const commits = between(history, low, high);
    if (commits && commits.length > 2)
      return {
        sha: commits[Math.floor((commits.length - 1) / 2)]!.sha,
        specs,
      };
    work.segments.shift();
    if (commits) work.checks.push({ sha: high, parent: low, specs, added: [] });
    else
      unexplained(
        work,
        specs,
        'The commits under investigation are outside available first-parent history.',
      );
  }
}

/**
 * Why one replayed result settles a test without a culprit, or null when it can
 * go on. `failing` says which result the bisection expects at this commit.
 */
function unusable(outcome: Outcome, failing: boolean, sha: string) {
  if (outcome === 'unrun')
    return `It did not run at ${sha}: an earlier failure or hook stopped it.`;
  if (failing) {
    if (outcome === 'absent')
      return `The replay did not find it by name at ${sha}.`;
    if (outcome === 'passed')
      return `It failed and passed at ${sha}, so it is flaky.`;
  } else if (outcome === 'failed')
    return `It passed and failed at ${sha}, so it is flaky.`;
  return null;
}

function recordCulprit(
  work: Investigation,
  culprit: {
    sha: string;
    parent: string;
    specs: Spec[];
    added: Spec[];
    specChangeBase?: string;
    replayConfirmed?: boolean;
  },
) {
  const found = work.culprits.find((item) => item.sha === culprit.sha);
  if (found) {
    found.specs.push(...culprit.specs);
    found.added.push(...culprit.added);
    if (culprit.specChangeBase) found.specChangeBase ??= culprit.specChangeBase;
    if (culprit.replayConfirmed) found.replayConfirmed = true;
  } else {
    work.culprits.push({
      sha: culprit.sha,
      parent: culprit.parent,
      specs: [...culprit.specs],
      added: [...culprit.added],
      ...(culprit.specChangeBase
        ? { specChangeBase: culprit.specChangeBase }
        : {}),
      ...(culprit.replayConfirmed ? { replayConfirmed: true } : {}),
    });
  }
}

/** Takes the replay `nextReplay` asked for. A null outcome is inconclusive. */
export function applyReplay(
  work: Investigation,
  replay: { sha: string; specs: Spec[] },
  outcomes: Outcome[] | null,
  context?: ReplayContext,
): void {
  const { sha, specs } = replay;
  const inconclusive = `The targeted replay was inconclusive at ${sha}.`;
  const of = (spec: Spec) => outcomes?.[specs.indexOf(spec)];
  if (work.unconfirmed.length) {
    const touchCache = new Map<string, string[] | null>();
    const touching = (base: string, head: string, file: string) => {
      const key = `${base}..${head}\0${file}`;
      if (!touchCache.has(key))
        touchCache.set(
          key,
          context?.touchingLandings?.(base, head, file) ?? null,
        );
      return touchCache.get(key)!;
    };
    work.unconfirmed = work.unconfirmed.filter((entry) => {
      if (!specs.includes(entry.spec)) return true;
      const outcome = of(entry.spec);
      if (!outcome) unexplained(work, [entry.spec], inconclusive);
      else if (outcome === 'passed' || outcome === 'absent') {
        const upper = entry.failedHigh ?? work.run.head_sha;
        const range = context?.history && between(context.history, sha, upper);
        const touched = range ? touching(sha, upper, entry.spec.file) : null;
        const single = touched?.length === 1 ? touched[0] : undefined;
        const index =
          single && range
            ? range.findIndex((commit) => commit.sha === single)
            : -1;
        const landing = index >= 1 ? range![index] : undefined;
        if (landing && landing.pull !== undefined) {
          recordCulprit(work, {
            sha: landing.sha,
            parent: range![index - 1]!.sha,
            specs: [entry.spec],
            added: outcome === 'absent' ? [entry.spec] : [],
            specChangeBase: sha,
          });
        } else {
          work.confirmed.push({ spec: entry.spec, low: sha });
        }
      } else {
        if (outcome === 'failed') {
          entry.failedAtBaseline = true;
          entry.failedHigh = sha;
        }
        entry.candidates.shift();
        if (entry.candidates.length) return true;
        if (entry.failedAtBaseline)
          (work.baselineFailed ??= []).push(entry.spec);
        unexplained(
          work,
          [entry.spec],
          'It did not pass when replayed at the earlier full runs that had not reported it.',
        );
      }
      return false;
    });
    return;
  }
  if (work.confirmed.length) {
    for (const { spec, low } of work.confirmed) {
      const outcome = of(spec);
      if (outcome === 'failed') {
        const segment = work.segments.find((item) => item.low === low);
        if (segment) segment.specs.push(spec);
        else
          work.segments.push({ low, high: work.run.head_sha, specs: [spec] });
      } else
        unexplained(
          work,
          [spec],
          !outcome
            ? inconclusive
            : outcome === 'passed'
              ? 'It did not reproduce at the red SHA.'
              : unusable(outcome, true, sha)!,
        );
    }
    work.confirmed = [];
    return;
  }
  // A check or a bisection step: both drop what the replay cannot speak for.
  const check = work.checks[0];
  const usable = (failing?: boolean) =>
    specs.filter((spec) => {
      const outcome = of(spec);
      const reason = !outcome
        ? inconclusive
        : failing === undefined
          ? outcome === 'unrun'
            ? unusable(outcome, false, sha)
            : null
          : unusable(outcome, failing, sha);
      if (reason) unexplained(work, [spec], reason);
      return !reason;
    });
  if (!check) {
    const { low, high } = work.segments.shift()!;
    const kept = usable();
    // Tests that broke at different landings part ways here. A test that is
    // not there yet has not broken yet.
    const failed = kept.filter((spec) => of(spec) === 'failed');
    const passed = kept.filter((spec) => of(spec) !== 'failed');
    if (passed.length) work.segments.unshift({ low: sha, high, specs: passed });
    if (failed.length) work.segments.unshift({ low, high: sha, specs: failed });
  } else if (!check.parentHeld) {
    check.specs = usable(false);
    check.added = check.specs.filter((spec) => of(spec) === 'absent');
    check.parentHeld = true;
    if (!check.specs.length) work.checks.shift();
  } else {
    work.checks.shift();
    const failed = usable(true);
    if (!failed.length) return;
    const added = failed.filter((spec) =>
      check.added.some((item) => sameTest(item, spec)),
    );
    recordCulprit(work, {
      sha: check.sha,
      parent: check.parent,
      specs: failed,
      added,
      replayConfirmed: true,
    });
  }
}
