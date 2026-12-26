// How close each contract test runs to its time limit (issue 273).
//
// A contract test that creeps toward its limit is found only once it fails:
// one took 7 to 32 s over a day of runs against a 30 s limit and failed three
// times, while nothing showed the trend before. So each installation contract
// run (contract-runs.ts) records every test's duration and its limit, which
// the suite's test-times reporter (scripts/testing/test-times-reporter.ts)
// writes into the run's log, keeping the last RUNS_KEPT runs per project in
// CONTRACT_TIMES in the factory home. `crewmill status` lists the tests whose
// slowest recent run used over LIST_SHARE of their limit, and the watch tells
// the lead once per test when one passes ALERT_SHARE (`contract-test-slow`).
//
// A test's name is code of the head under test, so only a contract test
// file's path and a bounded name of printable characters are kept, and the
// watch's line names only the file: `crewmill status` shows the name.
import { createHash } from 'node:crypto';
import {
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const CONTRACT_TIMES = 'contract-test-times.json';
/** Runs kept per project, newest last. */
export const RUNS_KEPT = 20;
/** `crewmill status` lists a test whose slowest kept run used more of its limit. */
export const LIST_SHARE = 0.6;
/** The watch tells the lead once of a test whose slowest kept run used more. */
export const ALERT_SHARE = 0.8;
/** The watch kind (watch-routes.ts). */
export const SLOW_KIND = 'contract-test-slow';
/** What starts each of the reporter's lines; no other line is read. */
export const TEST_TIME_PREFIX = 'contract test time: ';

/** A contract test file, as Vitest names it from the repository's root. */
export const CONTRACT_TEST_FILE =
  /^scripts\/factory\/contract\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.test\.ts$/;
/** At most this much of a test's name is kept. */
export const TEST_NAME_MAX = 160;
/** A longer path is no contract test file this keeps. */
const FILE_MAX = 200;
/** A run reporting more tests than this is not kept. */
const TESTS_MAX = 5000;

/** A test file path that may be shown: a contract test file, bounded, no `..`. */
export const contractTestFile = (file: string) =>
  file.length <= FILE_MAX &&
  CONTRACT_TEST_FILE.test(file) &&
  !file.split('/').includes('..');

/** A test's name as shown: one line of printable characters, cut to TEST_NAME_MAX. */
export function shownTestName(name: string): string {
  const line = name
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[^\x20-\x7e]/g, '?');
  return line.length > TEST_NAME_MAX
    ? `${line.slice(0, TEST_NAME_MAX - 3)}...`
    : line;
}

export interface TestTime {
  ms: number;
  timeoutMs: number;
}

/**
 * The tests a run's log or output reports, by `<file> > <name>`, from the
 * reporter's complete lines; null when the log cannot be read: no such line,
 * one that is not the reporter's shape, or more than TESTS_MAX tests. Only a
 * test that passed counts: one that failed or timed out is the run's red
 * result, which its owner already hears of, and a head that hangs its tests
 * would otherwise use up each test's one alert (`once`) for the head's fault.
 * A test with no limit (a timeout of 0) is left out. A name reported twice
 * keeps its longest run.
 */
export function parseTestTimes(log: string): Map<string, TestTime> | null {
  const times = new Map<string, TestTime>();
  let seen = 0;
  // The last piece has no newline after it: a step killed mid-line.
  for (const line of log.split('\n').slice(0, -1)) {
    if (!line.startsWith(TEST_TIME_PREFIX)) continue;
    seen += 1;
    if (seen > TESTS_MAX) return null;
    let value: unknown;
    try {
      value = JSON.parse(line.slice(TEST_TIME_PREFIX.length));
    } catch {
      return null;
    }
    if (!value || typeof value !== 'object') return null;
    const { file, name, ms, timeoutMs, state } = value as Record<
      string,
      unknown
    >;
    if (
      typeof file !== 'string' ||
      !contractTestFile(file) ||
      typeof name !== 'string' ||
      !shownTestName(name) ||
      typeof ms !== 'number' ||
      !Number.isFinite(ms) ||
      ms < 0 ||
      typeof timeoutMs !== 'number' ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 0 ||
      (state !== 'passed' && state !== 'failed')
    )
      return null;
    if (timeoutMs === 0 || state !== 'passed') continue;
    const id = `${file} > ${shownTestName(name)}`;
    const known = times.get(id);
    if (!known || ms > known.ms)
      times.set(id, { ms: Math.round(ms), timeoutMs });
  }
  // A run whose every test failed still had readable lines: nothing to keep.
  return seen ? times : null;
}

/** One kept run of a project's suite. */
export interface TimesRun {
  at: string;
  /** The factory head it ran on. */
  head: string;
  /** Its log's name in `contract-runs/`. */
  log: string;
}

export interface TestRecord {
  /** The limit of its latest run, which its next run will have. */
  timeoutMs: number;
  /** Aligned with the project's runs: null where a run did not report it. */
  ms: (number | null)[];
}

export interface ProjectTimes {
  /** `Contract: project <n>` at its latest run. */
  context: string;
  runs: TimesRun[];
  tests: Record<string, TestRecord>;
}

export interface TimesState {
  version: 1;
  /** By the project's `owner/name`, which its place in the registry may not keep. */
  projects: Record<string, ProjectTimes>;
}

export function readTestTimes(root: string): TimesState {
  try {
    const value = JSON.parse(
      readFileSync(join(root, CONTRACT_TIMES), 'utf8'),
    ) as TimesState;
    if (
      value?.version === 1 &&
      value.projects &&
      typeof value.projects === 'object' &&
      !Array.isArray(value.projects)
    )
      return value;
  } catch {
    // Missing or unreadable: no run is kept.
  }
  return { version: 1, projects: {} };
}

/**
 * Keeps one run's test times for a project, dropping its oldest past
 * RUNS_KEPT, any test none of the kept runs reported, and, given `current`
 * (the installation's targets now), every project not among them, whose
 * `Contract: project <n>` place another project may hold by now. The caller
 * holds the contract turn (takeTurn), so no other run writes meanwhile.
 */
export function recordTestTimes(
  root: string,
  project: { repo: string; context: string },
  run: TimesRun,
  times: ReadonlyMap<string, TestTime>,
  current?: readonly string[],
) {
  const state = readTestTimes(root);
  if (current)
    for (const repo of Object.keys(state.projects))
      if (!current.includes(repo)) delete state.projects[repo];
  const kept = state.projects[project.repo];
  const entry: ProjectTimes =
    kept &&
    Array.isArray(kept.runs) &&
    kept.tests &&
    typeof kept.tests === 'object'
      ? kept
      : {
          context: project.context,
          runs: [],
          tests: {},
        };
  entry.context = project.context;
  // A damaged entry is dropped, not carried into every later run.
  for (const [id, test] of Object.entries(entry.tests))
    if (
      !Array.isArray(test?.ms) ||
      test.ms.length !== entry.runs.length ||
      typeof test.timeoutMs !== 'number'
    )
      delete entry.tests[id];
  const before = entry.runs.length;
  entry.runs.push(run);
  for (const [id, test] of Object.entries(entry.tests)) {
    const now = times.get(id);
    test.ms.push(now ? now.ms : null);
    if (now) test.timeoutMs = now.timeoutMs;
  }
  for (const [id, now] of times)
    if (!Object.hasOwn(entry.tests, id))
      entry.tests[id] = {
        timeoutMs: now.timeoutMs,
        ms: [...Array<null>(before).fill(null), now.ms],
      };
  const drop = Math.max(0, entry.runs.length - RUNS_KEPT);
  entry.runs.splice(0, drop);
  for (const [id, test] of Object.entries(entry.tests)) {
    test.ms.splice(0, test.ms.length - entry.runs.length);
    if (test.ms.every((ms) => ms === null)) delete entry.tests[id];
  }
  state.projects[project.repo] = entry;
  const file = join(root, CONTRACT_TIMES);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } catch (error) {
    // A full disk leaves no half-written file behind in the factory home.
    rmSync(temp, { force: true });
    throw error;
  }
}

/** A test whose slowest kept run used over a share of its limit. */
export interface NearLimit {
  repo: string;
  context: string;
  test: string;
  maxMs: number;
  medianMs: number;
  timeoutMs: number;
  /** The kept runs that reported it, and the project's kept runs. */
  runs: number;
  of: number;
  /** maxMs over timeoutMs. */
  share: number;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

/** The tests over `share` of their limit at their slowest kept run, the closest first. */
export function nearLimit(state: TimesState, share: number): NearLimit[] {
  const found: NearLimit[] = [];
  for (const [repo, project] of Object.entries(state.projects)) {
    if (!project?.tests || !Array.isArray(project.runs)) continue;
    for (const [test, record] of Object.entries(project.tests)) {
      const values = (Array.isArray(record?.ms) ? record.ms : []).filter(
        (ms): ms is number => typeof ms === 'number' && Number.isFinite(ms),
      );
      const { timeoutMs } = record ?? {};
      if (
        !values.length ||
        typeof timeoutMs !== 'number' ||
        !(timeoutMs > 0) ||
        !contractTestFile(test.split(' > ')[0]!)
      )
        continue;
      const maxMs = Math.max(...values);
      if (maxMs / timeoutMs <= share) continue;
      found.push({
        repo,
        context: String(project.context),
        test,
        maxMs,
        medianMs: median(values),
        timeoutMs,
        runs: values.length,
        of: project.runs.length,
        share: maxMs / timeoutMs,
      });
    }
  }
  return found.sort(
    (a, b) =>
      b.share - a.share ||
      a.context.localeCompare(b.context) ||
      a.test.localeCompare(b.test),
  );
}

const seconds = (ms: number) => `${Number((ms / 1000).toFixed(1))} s`;
const percent = (share: number) => Math.round(share * 100);

/**
 * `crewmill status`'s lines: a header and one line per test over LIST_SHARE,
 * the closest to its limit first; none when no test is.
 */
export function contractTimesLines(root: string): string[] {
  const near = nearLimit(readTestTimes(root), LIST_SHARE);
  if (!near.length) return [];
  return [
    `Contract tests near their time limit (slowest of the last ${RUNS_KEPT} runs over ${percent(LIST_SHARE)}%): ${near.length}`,
    ...near.map(
      (one) =>
        `${one.context}: ${one.test}: slowest ${seconds(one.maxMs)}, median ${seconds(one.medianMs)} of its ${seconds(one.timeoutMs)} limit (${percent(one.share)}%) in ${one.runs} of ${one.of} runs`,
    ),
  ];
}

/** A stable subject for a test: its project and its name, hashed. */
export const slowSubject = (repo: string, test: string) =>
  `contract-test:${createHash('sha256')
    .update(`${repo}\n${test}`)
    .digest('hex')
    .slice(0, 12)}`;

/**
 * The watch's lines for the lead: one per test over ALERT_SHARE, which the
 * route sends once per test (`once`). Only the test's file is named.
 */
export function contractTimeAlerts(root: string): string[] {
  return nearLimit(readTestTimes(root), ALERT_SHARE).map(
    (one) =>
      `ACTION ${SLOW_KIND} ${slowSubject(one.repo, one.test)} slow ${percent(one.share)} ${one.context}: a test in ${one.test.split(' > ')[0]} took ${seconds(one.maxMs)} of its ${seconds(one.timeoutMs)} limit at its slowest of the last ${one.of} runs (median ${seconds(one.medianMs)}); crewmill status names it: file it as flaky before it fails`,
  );
}
