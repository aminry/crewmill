// Stop the line when CI on main stays red.
// Every full run on main (nightly, safety net, release) feeds one state,
// `main-health.json`: green, red or unknown. A project can add main push runs
// and merge queue drafts as sources that name a failing test (issue 19). A
// severe red pauses affected product task starts for at most two hours
// (task-runner.ts), one standing issue records the streak, and the watch tells
// the lead. A project opts in with `mainHealth` in its `.factory/project.yml`.
import type { QuarantineOptions } from './project-types.ts';
import { createHash } from 'node:crypto';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  stateFile,
  offFile,
  byStart,
  readHealth,
  signalFloor,
  SIGNAL_COUNT_MS,
} from './main-health-state.ts';
export { readHealth, SIGNAL_COUNT_MS } from './main-health-state.ts';
import { withLock } from './lock.ts';
import { appendLines, ensureRoot, type Paths } from './log.ts';
import { eventProblem, stamp, textProblem } from './schema.ts';
import {
  pauseScope,
  scopeGap,
  safeJobName,
  type PauseScope,
  type parseTestAreas,
  areasForChangedFile,
  areasForTestFile,
  isIgnoredChangedPath,
  type TestAreas,
} from './main-health-areas.ts';

export const HEALTH_SUBJECT = 'ref:main-health';
export const MAIN_RED_LABEL = 'main-red';
export const STANDING_TITLE = 'Main full CI red';
export const STANDING_MARKER = '<!-- factory-main-health -->';

const HOUR = 3_600_000;
export const PAUSE_MS = 2 * HOUR;
const CONTAINMENT_LIMIT = 5;
// Watch remembers a once-only send for 90 days. Stop offering these earlier.
const LIFT_NOTICE_MS = 30 * 24 * HOUR;
const POLL_MS = 10 * 60_000;
/** Issues filed during a streak are found within this, without a list on every tick. */
const SYNC_MS = 30 * 60_000;
/** No green full run for this long turns health red. */
export const RED_AFTER_H = 24;
/** The lead is told from this age on (watch-notify.ts repeats it daily). */
export const ALERT_AFTER_H = 12;
/**
 * A failure this recent marks its issues red: a streak can last weeks, and a
 * test that has not failed for two days of runs is not what keeps main red.
 */
const RECENT_MS = 48 * HOUR;
/** A test failing on this many commits since the last green run is not a one-off. */
const REPEAT_COMMITS = 2;
/** Bounds on one tick's reads and on what the state keeps. */
export const READS_PER_TICK = 40;
const KEPT_RUNS = 80;
const ROWS = 30;
/** Run links in one row: GitHub refuses a body over 65,536 characters. */
const LINKS = 3;
const ISSUES_SHOWN = 5;
/** A run whose jobs cannot be read holds the judgement for this long. */
const UNREAD_WAIT_MS = 2 * HOUR;
/**
 * A completed attempt whose retry never starts within 60 minutes of attempt
 * completion (`FullRun.updated`) falls back to its attempt-1 verdict.
 */
export const RETRY_WAIT_MS = HOUR;
/** Source runs are kept this long, and this many, so none is read twice. */
const SIGNAL_KEEP_MS = SIGNAL_COUNT_MS + HOUR;
const KEPT_SIGNALS = 400;
/** Source runs read in one tick: each costs a few reads. */
export const SIGNAL_READS_PER_TICK = 8;

export type RunKind = 'safety net' | 'nightly' | 'release';

export interface FullRun {
  id: number;
  /** The current workflow run attempt, when supplied by Actions. */
  attempt?: number;
  kind: RunKind;
  sha: string;
  created: string;
  updated: string;
  conclusion: string;
}

export interface FailedTest {
  suite: string;
  file: string;
  project?: string;
  title: string;
}

export interface FailedCheck {
  job: string;
  step: string;
}

export interface RunRecord extends FullRun {
  /**
   * `skip`: a run that says nothing of main: a successful run that ran no
   * suites, such as a duplicate nightly, or one that failed only on the
   * Actions budget or artifact quota.
   */
  verdict: 'green' | 'red' | 'skip';
  tests: FailedTest[];
  checks: FailedCheck[];
  /** Every non-infra failure is accounted for in `tests` or `checks`. */
  whole?: boolean;
  /** Jobs whose failure or missing evidence is still unexplained. */
  unreadJobs?: string[];
  /** Jobs explicitly marked infra for their latest attempt. */
  infraJobs?: string[];
  /** Evidence is not yet readable or a retry is pending: read the run again. */
  unread?: boolean;
  /**
   * Why no source gave the report the project keeps (`ops.fullRunReport`,
   * then the artifact): its unread jobs are no coverage gap.
   */
  reportUnreadable?: string;
}

export interface Quarantined {
  file: string;
  project?: string;
  title?: string;
  /** The last day (UTC, YYYY-MM-DD) the entry holds. */
  expires: string;
  /** The main-red marker contributes to the containment threshold. */
  reason?: string;
  /** The tracking issue, and the role that owns the fix. */
  issue?: number;
  owner?: string;
}

/** A main signal besides full runs (issue 19). */
export type SignalSource = 'push' | 'queue';

/** A completed run of a main signal: a push to the base, or a queue draft. */
export interface SignalRun {
  source: SignalSource;
  id: number;
  attempt?: number;
  sha: string;
  created: string;
  updated: string;
  conclusion: string;
  /** The queue draft's branch, and its pull request when the run names it. */
  branch?: string;
  draft?: number;
}

/** A queue draft's member pull request. */
export interface DraftPull {
  number: number;
}

export interface SignalRecord extends SignalRun {
  /**
   * `green`: a push run that passed. `red`: its failure list named a test.
   * `skip`: it names nothing.
   */
  verdict: 'green' | 'red' | 'skip';
  /** What failed every try, as the project's failure list names it. */
  tests: FailedTest[];
  /** A completed evidence check can name no tests even when correctly wired. */
  evidence?: {
    job: string;
    result: 'missing' | 'skipped' | 'no marker' | 'invalid list' | 'logged';
  };
  /** A queue draft's member pull requests. */
  pulls?: DraftPull[];
  /** A queue draft's changed paths, or null when they could not be read whole. */
  files?: string[] | null;
  /** The run's own jobs that failed: a later push run that passes them all clears its tests. */
  failedJobs?: string[];
  /** A push run's jobs that passed. */
  passedJobs?: string[];
  /** Read it again: its evidence is not readable yet. */
  unread?: boolean;
}

/** Why a test counts as failing: one entry per run that named it. */
export type Evidence =
  | { source: 'full'; run: number; sha: string }
  | { source: 'push'; run: number; attempt?: number; sha: string }
  | {
      source: 'queue';
      run: number;
      attempt?: number;
      draft: number;
      pulls: number[];
    };

export interface FailingTest extends FailedTest {
  runs: number[];
  /** When the last run it failed in started. */
  lastFailed: string;
  issues: number[];
  /** The runs that named it, by source; absent on records from before issue 19. */
  evidence?: Evidence[];
}

export interface OpenIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
}

export interface Health {
  status: 'green' | 'red' | 'unknown';
  reasons: string[];
  /** When the current red streak began. */
  redSince?: string;
  lastGreen?: { id: number; sha: string; at: string };
  /** The last green run's end, or the oldest full run seen when none was green. */
  since?: string;
  /** The full runs alone are red: only a green full run clears this. */
  fullRed?: boolean;
  /** The full runs' reasons, kept while their red holds without a new one. */
  fullReasons?: string[];
  /** The newest main push run that passed the jobs a push run or draft failed in. */
  lastClearingPush?: { id: number; sha: string; at: string };
  /** What ended the last red: a green full run, a push run, or neither (quarantine or age). */
  clearedBy?: 'full' | 'push' | 'other';
  /** The red runs after the last green one, oldest first. */
  streak: RunRecord[];
  failing: FailingTest[];
  checks: (FailedCheck & { runs: number[] })[];
}

export interface Standing {
  number: number;
  open: boolean;
  body: string;
}

interface Labelled {
  [issue: string]: string[];
}

interface Pause {
  until: number;
  scope: PauseScope | null;
  run?: number;
  files: string[];
  count: number;
  mainRedQuarantines?: number;
  unreadJobs?: number;
  unknownCoverage?: boolean;
}

export interface HealthState extends Health {
  checked: number;
  records: RunRecord[];
  /** Main push runs and queue drafts read so far (issue 19). */
  signals?: SignalRecord[];
  oldest?: string;
  /** What the events log last said about pausing starts. */
  recorded?: boolean;
  recordedPause?: string;
  /** Retained through a red streak so a poll cannot renew the two-hour pause. */
  pause?: Pause;
  /** Retained after green so the routed watch can deliver a missed lift. */
  lifts?: Omit<Pause, 'scope'>[];
  standing?: Standing;
  /** The last quarantine list that could be read. */
  quarantine?: Quarantined[];
  quarantineBranch?: string;
  /** The labels this job added, by issue number, so a clear removes only them. */
  labelled: Labelled;
  synced?: { at: number; key: string };
}

export interface RecordContext {
  /** A newer eligible full run already has a non-skip verdict (green or red). */
  newerJudged?: boolean;
  /** A newer eligible full run could not be read on this tick and is still held. */
  newerUnread?: boolean;
}

export interface HealthGitHub {
  /** Read nightly evidence even before the latest green safety net or release. */
  trackQuarantineStreaks?: boolean;
  quarantineBranch?: string;
  /** The completed full runs on main, or null when the list cannot be read. */
  runs(): FullRun[] | null;
  /** One run's verdict and failures, or null to read it again later. */
  record(run: FullRun, context?: RecordContext): RunRecord | null;
  /**
   * The completed runs of the sources the project declares a failure list
   * for (main push runs and failed queue drafts), or null when they cannot
   * be listed. Absent, or empty, for a project that declares none.
   */
  signals?(): SignalRun[] | null;
  /** One source run's failures, or null to read it again later. */
  signal?(run: SignalRun): SignalRecord | null;
  quarantine(): Quarantined[] | null;
  /** The open issues that can track a red: flakes and bugs. */
  openIssues(): OpenIssue[] | null;
  addLabels(issue: number, labels: string[]): boolean;
  removeLabel(issue: number, label: string): boolean;
  /** The standing issue, null when there is none, undefined when unreadable. */
  findStanding(): Standing | null | undefined;
  createStanding(body: string): number | null;
  editStanding(number: number, body: string, open: boolean): boolean;
  comment(number: number, body: string): boolean;
  runUrl(id: number): string;
}

export interface HealthLabels {
  mainRed: string;
  trainPriority: string;
}

const emptyState = (): HealthState => ({
  checked: 0,
  status: 'unknown',
  reasons: [],
  streak: [],
  failing: [],
  checks: [],
  records: [],
  labelled: {},
});

export const testKey = ({ suite, file, project, title }: FailedTest) =>
  JSON.stringify([suite, file, project ?? '', title]);

/** The browser a failure ran in; unit suites have no engine. */
export function engineOf({ suite, project }: FailedTest): string {
  if (!project) return suite === 'browser' || suite === 'e2e' ? suite : 'unit';
  return /(firefox|webkit)/.exec(project)?.[1] ?? 'chromium';
}

/**
 * The names a quarantine entry may give the unit suite's project. A unit
 * failure carries no project (main-safety-github.ts checkedSpec), but a list
 * may name the unit engine or its runner; such an entry matches only a test
 * without a project, and counts as one identity with an entry that omits it.
 */
const UNIT_PROJECTS: ReadonlySet<string> = new Set(['unit', 'vitest']);

const entryProject = (entry: Quarantined) =>
  entry.project !== undefined && UNIT_PROJECTS.has(entry.project)
    ? null
    : entry.project;

function projectMatches(entry: Quarantined, test: FailedTest): boolean {
  const project = entryProject(entry);
  if (project === undefined) return true;
  if (project === null) return test.project === undefined;
  return project === test.project;
}

export function quarantinedTest(
  test: FailedTest,
  list: readonly Quarantined[],
  now: Date,
): boolean {
  const today = now.toISOString().slice(0, 10);
  return list.some(
    (entry) =>
      entry.file === test.file &&
      entry.expires >= today &&
      projectMatches(entry, test) &&
      (entry.title === undefined ||
        entry.title === test.title ||
        test.title.endsWith(' › ' + entry.title)),
  );
}

/** Count each active main-red quarantine identity once, regardless of its
 * expiry metadata or whether a current full run still executes that test. */
function activeMainRedQuarantine(
  list: readonly Quarantined[],
  now: Date,
): Quarantined[] {
  const today = now.toISOString().slice(0, 10);
  const distinct = new Map<string, Quarantined>();
  for (const entry of list) {
    if (entry.reason === 'main-red' && entry.expires >= today)
      distinct.set(
        JSON.stringify([
          entry.file,
          entryProject(entry) ?? null,
          entry.title ?? null,
        ]),
        entry,
      );
  }
  return [...distinct.values()];
}

export const hoursSince = (since: string | undefined, now: Date) =>
  since === undefined
    ? null
    : Math.max(0, Math.floor((now.getTime() - Date.parse(since)) / HOUR));

/** The reader's unread jobs are unresolved coverage, even when the tests it
 * did read are quarantined. Older partial records may have no job names. A
 * run whose report no source gave is unreadable instead (issue 40): what its
 * jobs cannot say is not a gap in the project's coverage. */
function coverageGaps(streak: readonly RunRecord[]) {
  const read = streak.filter((run) => run.reportUnreadable === undefined);
  return {
    jobs: [...new Set(read.flatMap((run) => run.unreadJobs ?? []))].sort(),
    unknown: read.some(
      (run) => run.whole === false && run.unreadJobs === undefined,
    ),
  };
}

/** The red runs whose report no source gave, oldest first. */
const unreadableReports = (streak: readonly RunRecord[]) =>
  streak.filter((run) => run.reportUnreadable !== undefined);

/**
 * Whether a queue draft's changed path can bear on the test: a path in one of
 * its areas (the test file's own among them), or a path the area map cannot
 * place (fail closed). A path the map ignores bears on nothing.
 */
function touchesTest(
  map: TestAreas,
  testAreas: readonly string[],
  path: string,
): boolean {
  const areas = areasForChangedFile(map, path, { unionTestFiles: true });
  if (!areas) return true;
  if (!areas.length) return !isIgnoredChangedPath(map, path);
  return areas.some((area) => testAreas.includes(area));
}

/**
 * Two failed queue drafts say a test fails on main, not on a change, when
 * their pull requests are different, share no changed path with each other,
 * and none touches the test's own area. Unreadable paths, or no area map,
 * prove nothing.
 */
export function unrelatedDrafts(
  a: SignalRecord,
  b: SignalRecord,
  test: FailedTest,
  map: TestAreas | null,
): boolean {
  if (!map || a.draft === undefined || b.draft === undefined) return false;
  if (!a.pulls?.length || !b.pulls?.length || !a.files || !b.files)
    return false;
  if (
    a.pulls.some(({ number }) => b.pulls!.some((one) => one.number === number))
  )
    return false;
  const paths = new Set(a.files);
  if (b.files.some((path) => paths.has(path))) return false;
  const testAreas = areasForTestFile(map, test.file);
  if (!testAreas) return false;
  return ![...a.files, ...b.files].some((path) =>
    touchesTest(map, testAreas, path),
  );
}

/** Keep the source runs that can still count, and enough to not read one twice. */
function trimmedSignals(
  signals: readonly SignalRecord[],
  now: Date,
): SignalRecord[] {
  return [...signals]
    .filter(
      ({ created }) => now.getTime() - Date.parse(created) <= SIGNAL_KEEP_MS,
    )
    .sort(byStart)
    .slice(-KEPT_SIGNALS);
}

/**
 * The later main push run that passed every job a run failed in, so its
 * tests passed there. A green run alone proves nothing: a push run can skip
 * most of its jobs (a tree the queue already tested, or lanes its change
 * does not touch).
 */
function clearingPush(
  run: SignalRecord,
  signals: readonly SignalRecord[],
): SignalRecord | undefined {
  const failed = run.failedJobs ?? [];
  if (!failed.length) return undefined;
  return signals
    .filter(
      (later) =>
        later.source === 'push' &&
        !later.unread &&
        byStart(run, later) < 0 &&
        failed.every((job) => later.passedJobs?.includes(job)),
    )
    .sort(byStart)[0];
}

const plural = (count: number, one: string, many = one + 's') =>
  `${count} ${count === 1 ? one : many}`;

/**
 * The tests main push runs and queue drafts name as main red (issue 19): a
 * test that failed every try on a main push run, or failed in the drafts of
 * two unrelated pull requests, in the last day. A green full run that started
 * after a run, or a later push run that passed the jobs it failed in, clears
 * what it named.
 */
function sourcedFailures(
  signals: readonly SignalRecord[],
  greenFullAt: number,
  quarantine: readonly Quarantined[],
  now: Date,
  areas: () => TestAreas | null,
): {
  push: Map<string, { test: FailedTest; runs: SignalRecord[] }>;
  queue: Map<string, { test: FailedTest; runs: SignalRecord[] }>;
  cleared?: SignalRecord;
} {
  let cleared: SignalRecord | undefined;
  const live = signals
    .filter((run) => {
      if (run.verdict !== 'red' || run.unread) return false;
      const at = Date.parse(run.created);
      if (at <= greenFullAt || now.getTime() - at > SIGNAL_COUNT_MS)
        return false;
      const push = clearingPush(run, signals);
      if (push && (!cleared || byStart(cleared, push) < 0)) cleared = push;
      return !push;
    })
    .sort(byStart);
  const named = (source: SignalSource) => {
    const found = new Map<string, { test: FailedTest; runs: SignalRecord[] }>();
    for (const run of live.filter((one) => one.source === source))
      for (const test of run.tests) {
        if (quarantinedTest(test, quarantine, now)) continue;
        const key = testKey(test);
        const entry = found.get(key) ?? { test, runs: [] };
        if (!entry.runs.includes(run)) entry.runs.push(run);
        found.set(key, entry);
      }
    return found;
  };
  const push = named('push');
  const queue = new Map<string, { test: FailedTest; runs: SignalRecord[] }>();
  let map: TestAreas | null | undefined;
  for (const [key, { test, runs }] of named('queue')) {
    // One draft proves nothing: do not read the area map for it.
    if (runs.length < 2) continue;
    map ??= areas();
    const pairs = new Set<SignalRecord>();
    for (const [i, a] of runs.entries())
      for (const b of runs.slice(i + 1))
        if (unrelatedDrafts(a, b, test, map)) {
          pairs.add(a);
          pairs.add(b);
        }
    if (pairs.size) queue.set(key, { test, runs: [...pairs].sort(byStart) });
  }
  return { push, queue, ...(cleared ? { cleared } : {}) };
}

/** The health the recorded runs show. Red holds until a later green full run. */
export function evaluate(
  records: readonly RunRecord[],
  oldest: string | undefined,
  quarantine: readonly Quarantined[],
  now: Date,
  previous: Pick<
    Health,
    | 'status'
    | 'reasons'
    | 'redSince'
    | 'lastGreen'
    | 'streak'
    | 'fullRed'
    | 'fullReasons'
    | 'clearedBy'
  >,
  signals: readonly SignalRecord[] = [],
  areas: () => TestAreas | null = () => null,
): Health {
  const mainRed = activeMainRedQuarantine(quarantine, now);
  // A red run whose every failure was read, is quarantined and left no check
  // behind is as good as green: quarantining the culprit must unblock starts.
  const verdictOf = (run: RunRecord) =>
    run.verdict === 'red' &&
    run.whole === true &&
    run.tests.length > 0 &&
    run.checks.length === 0 &&
    run.tests.every((test) => quarantinedTest(test, quarantine, now))
      ? 'green'
      : run.verdict;
  const ordered = records
    .filter(({ verdict }) => verdict !== 'skip')
    .sort(byStart);
  const greenAt = ordered.map(verdictOf).lastIndexOf('green');
  const green = ordered[greenAt];
  const streak = ordered.slice(greenAt + 1);
  // Red holds until a green run that started no earlier than every run of the
  // red streak: an older run that passes late says nothing about main now.
  // A green run also cannot clear broad active main-red quarantines, and so
  // does not start a fresh pause window while those failures remain.
  const cleared =
    mainRed.length <= CONTAINMENT_LIMIT &&
    green !== undefined &&
    green.id !== previous.lastGreen?.id &&
    previous.streak.every((run) => byStart(run, green) <= 0);
  // Only the full runs' red latches: a red the other sources named clears
  // with the tests that made it. A state from before them latches as before.
  const latched = (previous.fullRed ?? previous.status === 'red') && !cleared;
  // A late green that did not clear is not the last green: the age and the
  // alert go on from the run before.
  const lastGreen =
    green && (!latched || !previous.lastGreen)
      ? { id: green.id, sha: green.sha, at: green.updated }
      : previous.lastGreen;
  const since = lastGreen?.at ?? oldest ?? ordered[0]?.created;

  const failing = new Map<
    string,
    FailingTest & { shas: Set<string>; evidence: Evidence[] }
  >();
  const checks = new Map<string, FailedCheck & { runs: number[] }>();
  const failed = (
    test: FailedTest,
    run: { id: number; created: string },
    evidence: Evidence,
  ) => {
    const key = testKey(test);
    const entry = failing.get(key) ?? {
      ...test,
      runs: [],
      lastFailed: run.created,
      issues: [],
      shas: new Set<string>(),
      evidence: [],
    };
    if (run.created > entry.lastFailed) entry.lastFailed = run.created;
    if (!entry.runs.includes(run.id)) entry.runs.push(run.id);
    if (evidence.source === 'full') entry.shas.add(evidence.sha);
    if (
      !entry.evidence.some(
        (one) => one.source === evidence.source && one.run === evidence.run,
      )
    )
      entry.evidence.push(evidence);
    failing.set(key, entry);
  };
  for (const run of streak) {
    for (const test of run.tests) {
      if (quarantinedTest(test, quarantine, now)) continue;
      failed(test, run, { source: 'full', run: run.id, sha: run.sha });
    }
    for (const check of run.checks) {
      const key = JSON.stringify([check.job, check.step]);
      const entry = checks.get(key) ?? { ...check, runs: [] };
      if (!entry.runs.includes(run.id)) entry.runs.push(run.id);
      checks.set(key, entry);
    }
  }

  // What the other sources named since the last green full run.
  const sourced = sourcedFailures(
    signals,
    green ? Date.parse(green.created) : -Infinity,
    quarantine,
    now,
    areas,
  );
  const evidenceOf = (run: SignalRecord): Evidence =>
    run.source === 'push'
      ? {
          source: 'push',
          run: run.id,
          ...(run.attempt === undefined ? {} : { attempt: run.attempt }),
          sha: run.sha,
        }
      : {
          source: 'queue',
          run: run.id,
          ...(run.attempt === undefined ? {} : { attempt: run.attempt }),
          draft: run.draft!,
          pulls: (run.pulls ?? []).map(({ number }) => number),
        };
  for (const { test, runs } of [
    ...sourced.push.values(),
    ...sourced.queue.values(),
  ])
    for (const run of runs) failed(test, run, evidenceOf(run));
  const sourceRuns = [...sourced.push.values(), ...sourced.queue.values()]
    .flatMap(({ runs }) => runs)
    .sort(byStart);

  const reasons: string[] = [];
  const repeated = [...failing.values()].filter(
    ({ shas }) => shas.size >= REPEAT_COMMITS,
  ).length;
  if (repeated)
    reasons.push(
      `${repeated} test${repeated === 1 ? '' : 's'} failed in full runs on ${REPEAT_COMMITS} or more commits`,
    );
  // The full runs' containment counts only what full runs named: a red the
  // other sources made must not latch (its reason is among theirs, below).
  const fullFailing = [...failing.values()].filter(
    ({ evidence }) =>
      !evidence.length || evidence.some(({ source }) => source === 'full'),
  ).length;
  const total = fullFailing + mainRed.length;
  if (total > CONTAINMENT_LIMIT)
    reasons.push(
      mainRed.length
        ? `${total} distinct failures (${fullFailing} unquarantined tests and ${mainRed.length} active main-red quarantines)`
        : `${fullFailing} distinct tests failed outside quarantine`,
    );
  if (checks.size)
    reasons.push(
      `budget or coverage check failed: ${[...new Set([...checks.values()].map(({ step }) => step))].join(', ')}`,
    );
  const gaps = coverageGaps(streak);
  if (gaps.jobs.length)
    reasons.push(
      `coverage gap: ${gaps.jobs.length} unread job${gaps.jobs.length === 1 ? '' : 's'}`,
    );
  if (gaps.unknown)
    reasons.push('coverage gap: partial run without a job list');
  const unreadable = unreadableReports(streak).length;
  if (unreadable)
    reasons.push(`report unreadable: ${plural(unreadable, 'full run')}`);
  const hours = hoursSince(since, now);
  if (hours !== null && hours >= RED_AFTER_H)
    reasons.push(`no green full run for ${RED_AFTER_H} h or more`);

  const fullRed = reasons.length > 0 || latched;
  const fullReasons =
    fullRed && !reasons.length
      ? (previous.fullReasons ?? previous.reasons)
      : reasons;
  const sourceReasons = [
    ...(sourced.push.size
      ? [
          `${plural(sourced.push.size, 'test')} failed every try on a main push run`,
        ]
      : []),
    ...(sourced.queue.size
      ? [
          `${plural(sourced.queue.size, 'test')} failed in the queue drafts of unrelated pull requests`,
        ]
      : []),
  ];
  // Beyond containment with what the other sources named, the pause still
  // applies (updatePause counts every failing test), but the red does not latch.
  const allTotal = failing.size + mainRed.length;
  if (total <= CONTAINMENT_LIMIT && allTotal > CONTAINMENT_LIMIT)
    sourceReasons.push(
      `${allTotal} distinct failures with those of main push runs and queue drafts (${failing.size} unquarantined tests${mainRed.length ? ` and ${mainRed.length} active main-red quarantines` : ''})`,
    );
  const red = fullRed || sourceReasons.length > 0;
  // A red that goes on keeps its start, so its pause cannot renew.
  const began = [
    ...(fullRed && streak[0] ? [streak[0].created] : []),
    ...(sourceRuns[0] ? [sourceRuns[0].created] : []),
  ].sort()[0];
  const clearedBy = red
    ? undefined
    : previous.status !== 'red'
      ? previous.clearedBy
      : green && green.id !== previous.lastGreen?.id
        ? 'full'
        : sourced.cleared
          ? 'push'
          : 'other';
  return {
    status: red ? 'red' : lastGreen ? 'green' : 'unknown',
    reasons: red ? [...(fullRed ? fullReasons : []), ...sourceReasons] : [],
    ...(clearedBy ? { clearedBy } : {}),
    redSince: red
      ? ((previous.status === 'red' && !cleared
          ? previous.redSince
          : undefined) ??
        began ??
        streak[0]?.created ??
        now.toISOString())
      : undefined,
    lastGreen,
    since,
    fullRed,
    ...(fullRed ? { fullReasons } : {}),
    ...(sourced.cleared
      ? {
          lastClearingPush: {
            id: sourced.cleared.id,
            sha: sourced.cleared.sha,
            at: sourced.cleared.updated,
          },
        }
      : {}),
    streak,
    // The latest failure first.
    failing: [...failing.values()]
      .sort((a, b) => b.lastFailed.localeCompare(a.lastFailed))
      .map(
        ({
          suite,
          file,
          project,
          title,
          runs,
          lastFailed,
          issues,
          evidence,
        }) => ({
          suite,
          file,
          project,
          title,
          runs,
          lastFailed,
          issues,
          evidence,
        }),
      ),
    checks: [...checks.values()],
  };
}

const fileName = (file: string) => file.slice(file.lastIndexOf('/') + 1);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A name alone, not a longer name that ends the same way. */
function names(text: string, name: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_.-])${escape(name)}(?![A-Za-z0-9_-])`).test(
    text,
  );
}

/**
 * Whether the text names the spec: by its path when it gives one (the file
 * name alone is shared by many files), else by the file name.
 */
function namesFile(text: string, file: string): boolean {
  const name = fileName(file);
  const found = [
    ...text.matchAll(
      new RegExp(
        `(?<![A-Za-z0-9_.-])((?:[A-Za-z0-9_.@-]+/)*)${escape(name)}(?![A-Za-z0-9_-])`,
        'g',
      ),
    ),
  ].map((one) => one[1]!);
  const paths = found.filter(Boolean);
  if (!paths.length) return found.length > 0;
  // The path may be written in full or from a folder below the root.
  return paths.some((path) => {
    const named = path + name;
    return (
      named === file || file.endsWith('/' + named) || named.endsWith('/' + file)
    );
  });
}

/** The issues that track a failing spec: those naming it in the title, else in the body. */
export function issuesForTest(
  test: FailedTest,
  issues: readonly OpenIssue[],
): number[] {
  const titled = issues.filter((issue) => namesFile(issue.title, test.file));
  return (
    titled.length
      ? titled
      : issues.filter((issue) => namesFile(issue.body, test.file))
  ).map(({ number }) => number);
}

/** The issues whose title names a failed check's step or job. */
export function issuesForCheck(
  check: FailedCheck,
  issues: readonly OpenIssue[],
): number[] {
  return issues
    .filter(({ title }) =>
      [check.step, check.job].some((word) => names(title, word)),
    )
    .map(({ number }) => number);
}

/** The issues of a row: a common file name can match many. */
function issueCell(issues: readonly number[]): string {
  if (!issues.length)
    return 'none yet: file a flaky or bug issue that names the spec file';
  const shown = issues.slice(0, ISSUES_SHOWN).map((n) => '#' + n);
  return (
    shown.join(', ') +
    (issues.length > ISSUES_SHOWN
      ? ` and ${issues.length - ISSUES_SHOWN} more`
      : '')
  );
}

/** Test and job names come from the repository: shown as code, never as Markdown. */
const code = (text: string) =>
  '`' + text.replace(/[`|\r\n]+/g, ' ').slice(0, 160) + '`';

export function standingBody(
  health: Health,
  github: Pick<HealthGitHub, 'runUrl'>,
): string {
  const link = (id: number) => `[${id}](${github.runUrl(id)})`;
  /** The latest runs, and how many more there were. */
  const links = (ids: readonly number[]) =>
    ids.slice(-LINKS).map(link).join(', ') +
    (ids.length > LINKS ? ` and ${ids.length - LINKS} earlier` : '');
  const rows = <T>(all: readonly T[], row: (item: T) => string) => [
    ...all.slice(0, ROWS).map(row),
    ...(all.length > ROWS
      ? [`\n${all.length - ROWS} more are not shown.`]
      : []),
  ];
  const gaps = coverageGaps(health.streak);
  /** Why a test counts: its full runs, push runs and queue drafts. */
  const why = (test: FailingTest) => {
    const evidence = test.evidence ?? [];
    const full = evidence.length
      ? evidence.filter(({ source }) => source === 'full').map(({ run }) => run)
      : test.runs;
    const push = evidence.flatMap((one) =>
      one.source === 'push' ? [one] : [],
    );
    const queue = evidence.flatMap((one) =>
      one.source === 'queue' ? [one] : [],
    );
    // A test only full runs named reads as before.
    if (!push.length && !queue.length) return links(full);
    const tried = (attempt?: number) =>
      attempt && attempt > 1 ? ` (attempt ${attempt})` : '';
    return [
      ...(full.length ? [`full ${links(full)}`] : []),
      ...(push.length
        ? [
            `push ${push
              .slice(-LINKS)
              .map((one) => link(one.run) + tried(one.attempt))
              .join(', ')}`,
          ]
        : []),
      ...(queue.length
        ? [
            `queue ${queue
              .slice(-LINKS)
              .map(
                (one) =>
                  `${link(one.run)}${tried(one.attempt)} draft #${one.draft} of ${one.pulls.map((n) => '#' + n).join(', ')}`,
              )
              .join('; ')}`,
          ]
        : []),
    ].join('; ');
  };
  return [
    STANDING_MARKER,
    'The factory keeps this issue: it records the current red streak of CI on main, and a green full run clears it once active main-red quarantines are within containment.',
    'A test counts from full runs, from a main push run it failed every try on, or from the queue drafts of two unrelated pull requests it failed in; those two count for 24 hours, until a later green full run, or a later push run that passed the jobs the test failed in.',
    'A budget or coverage failure, including unaccounted-for jobs, or more than five distinct failures counting unquarantined tests and active main-red quarantines pauses affected new product task starts for at most two hours. Fix, flake, test and CI tasks still start, and merges are not frozen.',
    '',
    `- Red since: ${health.redSince}`,
    health.lastGreen
      ? `- Last green full run: ${link(health.lastGreen.id)} at ${health.lastGreen.sha.slice(0, 8)}, finished ${health.lastGreen.at}`
      : `- Last green full run: none among the runs the factory has read, the oldest from ${health.since ?? 'an unknown time'}`,
    `- Why: ${health.reasons.join('; ')}`,
    '',
    '### Failing tests',
    '',
    ...(health.failing.length
      ? [
          '| Engine | Test | Failed runs | Issue |',
          '| --- | --- | --- | --- |',
          ...rows(
            health.failing,
            (test) =>
              `| ${engineOf(test)} | ${code(test.title ? `${test.file} › ${test.title}` : test.file)} | ${why(test)} | ${issueCell(test.issues)} |`,
          ),
        ]
      : ['No failing test was read from these runs.']),
    ...(health.checks.length
      ? [
          '',
          '### Failed budget and coverage checks',
          '',
          ...rows(
            health.checks,
            (check) =>
              `- ${code(check.step)} in job ${code(check.job)}: ${links(check.runs)}`,
          ),
        ]
      : []),
    ...(gaps.jobs.length || gaps.unknown
      ? [
          '',
          '### Unexplained coverage',
          '',
          ...rows(
            gaps.jobs,
            (job) =>
              `- ${safeJobName(job) ? code(job) : 'Unread job with an invalid name'}: ${links(health.streak.filter((run) => run.unreadJobs?.includes(job)).map(({ id }) => id))}`,
          ),
          ...(gaps.unknown ? ['- Older partial run with no job list.'] : []),
        ]
      : []),
    ...(unreadableReports(health.streak).length
      ? [
          '',
          '### Unreadable reports',
          '',
          ...rows(
            [...unreadableReports(health.streak)].reverse(),
            (run) => `- ${link(run.id)}: ${code(run.reportUnreadable!)}`,
          ),
        ]
      : []),
    '',
    '### Red full runs since the last green one',
    '',
    '| Run | Kind | Commit | Started |',
    '| --- | --- | --- | --- |',
    ...rows(
      [...health.streak].reverse(),
      (run) =>
        `| ${link(run.id)} | ${run.kind} | ${run.sha.slice(0, 8)} | ${run.created} |`,
    ),
    '',
  ].join('\n');
}

/** Label the issues behind the red, and keep the one standing issue current. */
function syncIssues(
  state: HealthState,
  github: HealthGitHub,
  labels: HealthLabels,
  now: Date,
  save: () => void,
  out: (line: string) => void,
): void {
  const at = now.getTime();
  const red = state.status === 'red';
  const key = JSON.stringify([
    state.status,
    state.streak.map(({ id }) => id),
    state.failing.map(testKey),
    coverageGaps(state.streak),
    state.reasons,
  ]);
  if (state.synced?.key === key && (!red || at - state.synced.at < SYNC_MS))
    return;
  let done = true;
  if (red) {
    const open = github.openIssues();
    // Looked up every time: a person may have closed or deleted it.
    const standing = github.findStanding();
    // Without the lookup a second standing issue could be opened.
    if (!open || standing === undefined) {
      out('Main health could not read the issues; trying again later.');
      return;
    }
    state.standing = standing ?? undefined;
    const issues = open.filter(({ number }) => number !== standing?.number);
    for (const test of state.failing) test.issues = issuesForTest(test, issues);
    const recent = (test: FailingTest) =>
      at - Date.parse(test.lastFailed) <= RECENT_MS;
    const wanted = new Set([
      ...state.failing.filter(recent).flatMap((test) => test.issues),
      ...state.checks.flatMap((check) => issuesForCheck(check, issues)),
    ]);
    for (const number of wanted) {
      const has = issues.find((issue) => issue.number === number)!.labels;
      const missing = [labels.mainRed, labels.trainPriority].filter(
        (label) => !has.includes(label),
      );
      if (!missing.length) continue;
      if (github.addLabels(number, missing)) {
        state.labelled[number] = [
          ...new Set([...(state.labelled[number] ?? []), ...missing]),
        ];
        save();
      } else done = false;
    }
    const body = standingBody(state, github);
    if (!standing) {
      const number = github.createStanding(body);
      if (number === null) done = false;
      else state.standing = { number, open: true, body };
    } else if (!standing.open || standing.body !== body) {
      if (github.editStanding(standing.number, body, true))
        state.standing = { ...standing, open: true, body };
      else done = false;
    }
  } else {
    for (const [number, added] of Object.entries(state.labelled)) {
      const left = added.filter(
        (label) => !github.removeLabel(Number(number), label),
      );
      if (left.length) {
        state.labelled[number] = left;
        done = false;
      } else delete state.labelled[number];
      save();
    }
    const standing = github.findStanding();
    if (standing === undefined) {
      done = false;
      out('Main health could not read the issues; trying again later.');
    }
    state.standing = standing ?? undefined;
    if (standing?.open && state.status === 'green') {
      const full = state.lastGreen!;
      const push = state.lastClearingPush;
      const note =
        state.clearedBy === 'push' && push
          ? `Cleared: main push run [${push.id}](${github.runUrl(push.id)}) passed the jobs the failing tests failed in, at ${push.sha.slice(0, 8)}.`
          : state.clearedBy === 'other'
            ? 'Cleared: no run names an unquarantined failing test any more (a main push run or queue draft counts for 24 h).'
            : `Cleared: full run [${full.id}](${github.runUrl(full.id)}) passed at ${full.sha.slice(0, 8)}.`;
      if (
        github.editStanding(standing.number, standing.body, false) &&
        github.comment(standing.number, note)
      )
        standing.open = false;
      else done = false;
    }
  }
  if (done) state.synced = { at, key };
  save();
}

/** Tell the events log, and so the task runner, when starts pause or resume. */
function recordPause(
  state: HealthState,
  pause: Pause | false,
  paths: Paths,
  now: Date,
): void {
  const paused = pause !== false;
  const fields = {
    paused,
    pause_until: pause ? pause.until : null,
    pause_scope: pause ? pause.scope : null,
  };
  const recorded = JSON.stringify(fields);
  // Publish scope changes as well as pause and resume transitions.
  if (
    state.recorded === paused &&
    (!paused || state.recordedPause === recorded)
  )
    return;
  const event = {
    v: 1,
    ts: stamp(now),
    by: 'collector:main-health',
    op: 'note',
    subject: HEALTH_SUBJECT,
    note: paused
      ? 'Full CI on main exceeds containment: affected new product task starts are paused.'
      : 'New product task starts are no longer paused for main health.',
    fields,
  };
  const problem = eventProblem(event);
  if (problem) throw new Error('Main health cannot be recorded: ' + problem);
  appendLines(paths, [JSON.stringify(event)]);
  state.recorded = paused;
  state.recordedPause = recorded;
}

/** Bound the pause even when the next full-run observation is incomplete. */
function expirePause(state: HealthState, paths: Paths, now: Date): boolean {
  const pause = state.pause;
  if (!pause || pause.until > now.getTime() || state.recorded !== true)
    return false;
  state.lifts = [
    ...(state.lifts ?? []).filter((lift) => lift.until !== pause.until),
    {
      until: pause.until,
      run: pause.run,
      files: pause.files,
      count: pause.count,
      mainRedQuarantines: pause.mainRedQuarantines,
      unreadJobs: pause.unreadJobs,
      unknownCoverage: pause.unknownCoverage,
    },
  ].slice(-20);
  recordPause(state, false, paths, now);
  return true;
}

function updatePause(
  state: HealthState,
  paths: Paths,
  now: Date,
  readAreas: (() => ReturnType<typeof parseTestAreas>) | undefined,
  out: (line: string) => void,
  save: () => void,
): void {
  if (state.status !== 'red') delete state.pause;
  const gaps = coverageGaps(state.streak);
  const mainRed = activeMainRedQuarantine(state.quarantine ?? [], now);
  if (
    !state.checks.length &&
    !gaps.jobs.length &&
    !gaps.unknown &&
    state.failing.length + mainRed.length <= CONTAINMENT_LIMIT
  ) {
    recordPause(state, false, paths, now);
    return;
  }
  const latest = state.streak.at(-1) ?? state.records.at(-1);
  // Older releases wrote only a boolean; cap a pre-existing pause using the
  // start of the red streak. A new pause gets two hours from its observation.
  const until =
    state.pause?.until ??
    (state.recorded && state.recordedPause === undefined && state.redSince
      ? Date.parse(state.redSince)
      : now.getTime()) + PAUSE_MS;
  if (state.pause && until <= now.getTime()) {
    expirePause(state, paths, now);
    return;
  }
  const files = [
    ...new Set([...state.failing, ...mainRed].map(({ file }) => file)),
  ].sort();
  // A failed check or unnamed coverage gap may affect every area.
  const wholeProject = state.checks.length > 0 || gaps.unknown;
  const map = wholeProject ? null : (readAreas?.() ?? null);
  const scope = pauseScope(map, files, gaps.jobs);
  if (readAreas && !wholeProject && !scope)
    out(
      `Main health test-areas map unavailable or incomplete (${scopeGap(map, files, gaps.jobs)}); using whole-project pause.`,
    );
  state.pause = {
    until,
    scope,
    run: latest?.id,
    files,
    count: state.failing.length,
    mainRedQuarantines: mainRed.length,
    unreadJobs: gaps.jobs.length,
    unknownCoverage: gaps.unknown,
  };
  // Save the deadline before publishing the event, so an interrupted write
  // cannot start a fresh two-hour window on retry.
  save();
  if (until <= now.getTime()) expirePause(state, paths, now);
  else recordPause(state, state.pause, paths, now);
}

/** Written aside and renamed, so a reader never sees half a file. */
function saveHealth(root: string, state: HealthState): void {
  const file = stateFile(root);
  writeFileSync(file + '.new', JSON.stringify(state), { mode: 0o600 });
  renameSync(file + '.new', file);
}

/** Keep the newest runs, and always the latest green one. */
function trimmed(records: RunRecord[]): RunRecord[] {
  const ordered = [...records].sort(byStart);
  const green = ordered.filter(({ verdict }) => verdict === 'green').at(-1);
  const kept = ordered.slice(-KEPT_RUNS);
  return green && !kept.includes(green) ? [green, ...kept] : kept;
}

/** A project that no longer asks for main health must not stay paused. */
export function mainHealthDisabled(paths: Paths, now: Date): void {
  if (readHealth(paths.root)?.recorded !== true) return;
  withLock(join(paths.root, 'main-health.lock'), () => {
    const state = readHealth(paths.root);
    if (!state) return;
    recordPause(state, false, paths, now);
    saveHealth(paths.root, state);
  });
}

export function mainHealthTick({
  paths,
  now,
  github,
  labels,
  out,
  readAreas,
}: {
  paths: Paths;
  now: Date;
  github: HealthGitHub;
  labels: HealthLabels;
  out: (line: string) => void;
  readAreas?: () => ReturnType<typeof parseTestAreas>;
}): void {
  ensureRoot(paths);
  withLock(join(paths.root, 'main-health.lock'), () => {
    const state = readHealth(paths.root) ?? emptyState();
    const at = now.getTime();
    const save = () => saveHealth(paths.root, state);
    // The kill switch resumes starts at once and leaves issues alone.
    if (existsSync(offFile(paths.root))) {
      recordPause(state, false, paths, now);
      save();
      return;
    }
    if (expirePause(state, paths, now)) save();
    if (at - state.checked < POLL_MS) return;
    state.checked = at;
    save();

    const listed = github.runs();
    const beforeInfra = latestInfra(state.records);
    // Runs back to the last green one that this tick had no read left for.
    let partial = false;
    let unreadRecent = false;
    if (listed) {
      const known = new Map(state.records.map((record) => [record.id, record]));
      let reads = READS_PER_TICK;
      // Only as many as the state keeps: an older run would be read again on
      // every tick.
      const newest = [...listed]
        .sort(
          (a, b) =>
            Date.parse(b.created) - Date.parse(a.created) || b.id - a.id,
        )
        .slice(0, KEPT_RUNS);
      const isNewer = (
        other: Pick<FullRun, 'created' | 'id'>,
        baseRun: Pick<FullRun, 'created' | 'id'>,
      ) =>
        Date.parse(baseRun.created) < Date.parse(other.created) ||
        (Date.parse(baseRun.created) === Date.parse(other.created) &&
          baseRun.id < other.id);
      const hasNewerJudged = (run: Pick<FullRun, 'created' | 'id'>) =>
        [...known.values()].some(
          (other) =>
            other.verdict !== 'skip' && !other.unread && isNewer(other, run),
        );
      let streakOnly = false;
      for (const run of newest) {
        const had = known.get(run.id);
        if (
          had?.updated !== run.updated ||
          had?.attempt !== run.attempt ||
          had?.unread ||
          // Read partial records from before the reader named unread jobs once.
          (had?.whole === false && had.unreadJobs === undefined)
        ) {
          if (reads > 0) {
            reads--;
            const record = github.record(run, {
              newerJudged: hasNewerJudged(run),
              newerUnread: unreadRecent,
            });
            if (record) known.set(run.id, record);
            // A run, or a re-run, whose jobs cannot be read: it may be the
            // green that clears, so nothing is judged for now. A run read
            // before whose second read fails keeps its record and holds nothing.
            else if (
              !streakOnly &&
              (!had ||
                had.updated !== run.updated ||
                had.attempt !== run.attempt) &&
              at - Date.parse(run.updated) < UNREAD_WAIT_MS
            )
              unreadRecent = true;
          } else if (streakOnly) break;
          else partial = true;
        }
        // A green safety net or release settles health but says nothing about
        // consecutive nightlies. Keep reading up to the latest green nightly.
        if (known.get(run.id)?.verdict === 'green') {
          if (!github.trackQuarantineStreaks || run.kind === 'nightly') break;
          // Older evidence is best effort and must never delay health.
          streakOnly = true;
        }
      }
      // A retrying run disappears from `listed` while attempt 2 runs, or if
      // attempt 2 is cancelled. Re-check once 60 minutes have passed so an
      // in-progress attempt 2 keeps waiting and a cancelled one fails closed.
      if (!partial && !unreadRecent) {
        const listedIds = new Set(listed.map(({ id }) => id));
        for (const had of [...known.values()]) {
          if (
            had.verdict !== 'skip' ||
            !had.unread ||
            listedIds.has(had.id) ||
            at - Date.parse(had.updated) < RETRY_WAIT_MS
          )
            continue;
          if (hasNewerJudged(had)) {
            const settled = { ...had };
            delete settled.unread;
            known.set(had.id, settled);
            continue;
          }
          if (reads > 0) {
            reads--;
            const fullRun: FullRun = {
              id: had.id,
              ...(had.attempt === undefined ? {} : { attempt: had.attempt }),
              kind: had.kind,
              sha: had.sha,
              created: had.created,
              updated: had.updated,
              conclusion: had.conclusion,
            };
            const record = github.record(fullRun, {
              newerJudged: false,
              newerUnread: false,
            });
            if (record) known.set(had.id, record);
          } else partial = true;
        }
      }
      state.records = trimmed([...known.values()]);
      const first = [state.oldest, ...listed.map(({ created }) => created)]
        .filter((value): value is string => value !== undefined)
        .sort()[0];
      state.oldest = first;
    }
    readSignals(state, github, now);
    // A green run may be among the unread ones, and red holds once said: judge
    // on the next tick, which goes on reading.
    if (partial) {
      state.checked = 0;
      save();
      return;
    }
    // Held until the next poll: at most UNREAD_WAIT_MS after the run ended.
    if (unreadRecent) {
      save();
      return;
    }
    const quarantine = github.quarantine();
    if (quarantine) {
      state.quarantine = quarantine;
      if (github.quarantineBranch)
        state.quarantineBranch = github.quarantineBranch;
      else delete state.quarantineBranch;
    } else out('The quarantine list could not be read; using the last one.');
    const before = state.status;
    const redSince = state.redSince;
    const infra = latestInfra(state.records);
    let areas: TestAreas | null | undefined;
    Object.assign(
      state,
      evaluate(
        state.records,
        state.oldest,
        state.quarantine ?? [],
        now,
        state,
        state.signals ?? [],
        () => {
          if (areas === undefined)
            try {
              areas = readAreas?.() ?? null;
            } catch {
              areas = null;
            }
          return areas;
        },
      ),
    );
    if (redSince !== state.redSince) delete state.pause;
    if (before !== state.status || (infra && infra !== beforeInfra))
      out(
        `Main health is ${state.status}${state.reasons.length ? ': ' + state.reasons.join('; ') : ''}.${infra ? ' ' + infra + '.' : ''}`,
      );
    updatePause(state, paths, now, readAreas, out, save);
    save();
    syncIssues(state, github, labels, now, save, out);
  });
}

/**
 * Read the main push runs and queue drafts the project declares a failure
 * list for. They only add evidence: one that cannot be read holds nothing
 * and is read again on a later tick.
 */
function readSignals(state: HealthState, github: HealthGitHub, now: Date) {
  const listed = github.signals?.();
  if (!listed || !github.signal) {
    if (state.signals) state.signals = trimmedSignals(state.signals, now);
    return;
  }
  const key = (run: Pick<SignalRun, 'source' | 'id'>) =>
    `${run.source}:${run.id}`;
  const known = new Map(
    (state.signals ?? []).map((record) => [key(record), record]),
  );
  let reads = SIGNAL_READS_PER_TICK;
  // Nothing that started before the newest green full run, or a day ago,
  // can count or clear what counts.
  const floor = signalFloor(state, now);
  const newest = [...listed]
    .filter(({ created }) => Date.parse(created) > floor)
    .sort(
      (a, b) => Date.parse(b.created) - Date.parse(a.created) || b.id - a.id,
    );
  // New or changed runs first; a run still unread takes what reads are left,
  // so a few runs that stay unreadable cannot hold back new ones.
  const changed = (run: SignalRun) => {
    const had = known.get(key(run));
    return had?.updated !== run.updated || had?.attempt !== run.attempt;
  };
  for (const run of [
    ...newest.filter(changed),
    ...newest.filter((run) => !changed(run) && known.get(key(run))?.unread),
  ]) {
    if (reads <= 0) break;
    reads--;
    const record = github.signal(run);
    if (record) known.set(key(run), record);
  }
  state.signals = trimmedSignals([...known.values()], now);
}

/** The latest observed full run, even when its verdict was skip. */
function latestInfra(records: readonly RunRecord[]): string | undefined {
  const latest = [...records].sort(byStart).at(-1);
  if (!latest?.infraJobs?.length) return undefined;
  return `run ${latest.id}: ignored as infra: ${latest.infraJobs.map(code).join(', ')}`;
}

/** The latest observed full run, when no source gave its report. */
function latestUnreadable(records: readonly RunRecord[]): string | undefined {
  const latest = [...records].sort(byStart).at(-1);
  const reason = latest?.reportUnreadable;
  return reason === undefined
    ? undefined
    : `run ${latest!.id}: report unreadable (${code(reason)})`;
}

/** Current main health for status. */
export function mainHealthLine(root: string, now: Date): string {
  const state = readHealth(root);
  const infra = state && latestInfra(state.records);
  const unreadable = state && latestUnreadable(state.records);
  if (existsSync(offFile(root)))
    return [
      'Main health: off (main-health.off); new product task starts are not paused',
      ...(infra ? [infra] : []),
    ].join('; ');
  if (!state) return 'Main health: unknown (not checked yet)';
  const hours = hoursSince(state.since, now);
  const green =
    hours === null
      ? 'no full run seen'
      : state.lastGreen
        ? `${hours} h since the last green full run`
        : `no green full run in the last ${hours} h`;
  return [
    `Main health: ${state.status}`,
    green,
    state.recorded &&
    (state.pause?.until ?? Date.parse(state.redSince ?? '') + PAUSE_MS) >
      now.getTime()
      ? `new product task starts are paused${state.pause?.scope ? ' in affected areas' : ''} (${state.reasons.join('; ')})`
      : 'new product task starts are not paused',
    ...(state.standing?.open ? [`issue #${state.standing.number}`] : []),
    ...(infra ? [infra] : []),
    ...(unreadable ? [unreadable] : []),
  ].join('; ');
}

function streakId(key: string) {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function quarantineSummary(
  state: HealthState,
  now: Date,
  options: QuarantineOptions,
) {
  const active = (state.quarantine ?? []).filter(
    (entry) => endOf(entry.expires) > now.getTime(),
  );
  const slots = options.quarantineCap
    ? `${active.length}/${options.quarantineCap}`
    : String(active.length);
  const streaks = new Map<string, { test: FailedTest; count: number }>();
  if (options.quarantineFailureStreak && active.length) {
    const nightly = state.records
      .filter((run) => run.kind === 'nightly' && run.verdict !== 'skip')
      .sort(byStart)
      .reverse();
    for (const [index, run] of nightly.entries()) {
      if (run.unread || run.verdict === 'green') break;
      for (const test of run.tests) {
        const key = testKey(test);
        const previous = streaks.get(key);
        if (
          previous?.count === index ||
          (index === 0 && quarantinedTest(test, active, now))
        )
          streaks.set(key, { test, count: index + 1 });
      }
    }
  }
  return { occupied: active.length, slots, streaks };
}

/** Routed lift notices and the daily reminder after 12 h without a green run. */
export function mainHealthAlerts(
  root: string,
  now: Date,
  options: QuarantineOptions = {},
): string[] {
  if (existsSync(offFile(root))) return [];
  const state = readHealth(root);
  const hours = state && hoursSince(state.since, now);
  if (!state) return [];
  const lines: string[] = [];
  const { occupied, slots, streaks } = quarantineSummary(state, now, options);
  const warnAt = options.quarantineWarnAt ?? options.quarantineCap;
  if (warnAt && occupied >= warnAt)
    lines.push(
      `ACTION quarantine-pressure ref:main-health high ${occupied} quarantine slots occupied: ${slots} (warning at ${warnAt})`,
    );
  for (const [key, { test, count }] of streaks) {
    if (
      !options.quarantineFailureStreak ||
      count < options.quarantineFailureStreak
    )
      continue;
    const id = streakId(key);
    lines.push(
      `ACTION quarantine-streak test:${id} failing ${count} consecutive nightly failures for ${code(test.file)} (test ${id}); see quarantine in status`,
    );
  }
  for (const lift of state.lifts ?? []) {
    if (
      (lift.run !== undefined &&
        (!Number.isSafeInteger(lift.run) || lift.run <= 0)) ||
      !Number.isSafeInteger(lift.until) ||
      now.getTime() - lift.until >= LIFT_NOTICE_MS ||
      !Number.isSafeInteger(lift.count) ||
      lift.count < 0 ||
      !Array.isArray(lift.files)
    )
      continue;
    // Files are identifiers, unlike free-form test titles in CI output. Link
    // the run for individual test names and bound the number of identifiers.
    const files = lift.files.filter(
      (file) =>
        typeof file === 'string' &&
        file.length <= 240 &&
        /^(?:[A-Za-z0-9_.@-]+\/)*[A-Za-z0-9_.@-]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(
          file,
        ) &&
        file.split('/').every((part) => part !== '.' && part !== '..') &&
        !textProblem('file', file),
    );
    lines.push(
      `ACTION main-health-pause-lifted ${lift.run === undefined ? HEALTH_SUBJECT : `run:${lift.run}`} lifted-${lift.until} 120 product task starts resumed after 2 h; ${lift.count} unquarantined failing tests${Number.isSafeInteger(lift.mainRedQuarantines) && lift.mainRedQuarantines! > 0 ? ` and ${lift.mainRedQuarantines} active main-red quarantines` : ''}, ${lift.run === undefined ? 'no full run observed' : `latest run ${lift.run}`}; test files: ${files.slice(0, 12).join(', ') || 'none reported'}${files.length > 12 ? ` and ${files.length - 12} more` : ''}${Number.isSafeInteger(lift.unreadJobs) && lift.unreadJobs! > 0 ? `; ${lift.unreadJobs} unread jobs` : ''}${lift.unknownCoverage === true ? '; partial run without a job list' : ''}${Number.isSafeInteger(state.standing?.number) ? `; issue #${state.standing!.number}` : ''}`,
    );
  }
  if (hours !== null && hours >= ALERT_AFTER_H)
    lines.push(
      `ACTION main-green-overdue workflow:ci stale ${hours} hours without a green full run on main${state.standing?.open ? `; issue #${state.standing.number}` : ''}`,
    );
  return lines;
}

/** An entry ends at the close of its `expires` day (UTC). */
const endOf = (expires: string) =>
  Date.parse(`${expires}T00:00:00Z`) + 24 * HOUR;

/**
 * `crewmill status`, and so the desk's daily summary: every entry
 * of the quarantine list as last read, with its issue, owner and expiry. An
 * entry that ends within 24 h is flagged: once it lapses its failures count
 * against main's health again.
 */
export function quarantineLines(
  root: string,
  now: Date,
  options: QuarantineOptions = {},
): string[] {
  const state = readHealth(root);
  const list = state?.quarantine;
  if (!state || !list) return [];
  const { slots, streaks } = quarantineSummary(state, now, options);
  const summary =
    state.quarantineBranch ||
    options.quarantineCap ||
    options.quarantineWarnAt ||
    options.quarantineFailureStreak
      ? `, ${slots} active${state.quarantineBranch ? ' on origin/' + state.quarantineBranch : ''}`
      : '';
  if (!list.length) return [`Quarantine list: empty${summary}`];
  const at = now.getTime();
  const rows = [...list]
    .sort((a, b) => a.expires.localeCompare(b.expires))
    .map((entry) => {
      const left = endOf(entry.expires) - at;
      const flag = !Number.isFinite(left)
        ? ''
        : left <= 0
          ? ' EXPIRED: its failures count against main again'
          : left <= 24 * HOUR
            ? ' EXPIRES WITHIN 24 H: land its fix or renew the entry'
            : '';
      const name = [entry.project, entry.file, entry.title]
        .filter(Boolean)
        .join(' › ');
      return `${code(name)}: ${entry.issue ? `issue #${entry.issue}` : 'no issue'}, owner ${entry.owner ?? 'none'}, expires ${entry.expires}${flag}`;
    });
  const soon = list.filter(
    (entry) => endOf(entry.expires) - at <= 24 * HOUR,
  ).length;
  return [
    `Quarantine list: ${list.length} test${list.length === 1 ? '' : 's'}${summary}${soon ? `, ${soon} expired or expiring within 24 h` : ''}`,
    ...Array.from(
      streaks,
      ([key, { test, count }]) =>
        `  ${streakId(key)} ${code([test.project, test.file, test.title].filter(Boolean).join(' › '))}: ${count} consecutive nightly failures`,
    ),
    ...rows,
  ];
}
