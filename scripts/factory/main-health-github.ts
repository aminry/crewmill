// GitHub evidence and issue writes for main health (main-health.ts).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queueDraftMembers } from '../ci/queue-draft.ts';
import type { Judgement } from './actions-budget.ts';
import { ROLL_UPS, isNoVerdict, isRollUp } from './ci-jobs.ts';
import { jobLog } from './job-log.ts';
import { checkedSpec, fullTitle } from './main-safety-github.ts';
import {
  createMergifyEngine,
  createNoneEngine,
  type MergeQueueEngine,
} from './merge-queue/index.ts';
import {
  RETRY_WAIT_MS,
  STANDING_MARKER,
  STANDING_TITLE,
  type FailedCheck,
  type FailedTest,
  type FullRun,
  type HealthGitHub,
  type OpenIssue,
  type Quarantined,
  type RecordContext,
  type RunKind,
  type RunRecord,
  type SignalRecord,
  type SignalRun,
} from './main-health.ts';
import type { ReportReader } from './main-health-report.ts';
import type { MainHealthSources } from './project-types.ts';
import {
  actionData,
  coversFullRun,
  greenReleaseRuns,
  isId,
  isNightly,
  isRelease,
  mainCIRuns,
  standingReleases,
  type CIRun,
} from './release-ci.ts';
import type { Runner } from './runner.ts';
import { TaskStoreWriteError, taskStore } from './task-store/index.ts';

/**
 * The line the full-run coverage job logs with what failed, also read by the
 * safety net. A test carries its name (`test`) when the report named one.
 */
export const TESTS_MARKER = 'MAIN_SAFETY_SPECS';
/** The per-test browser report a full run uploads. */
export const REPORT_ARTIFACT = 'full-run-test-report';
export const REPORT_FILE = 'full-run-tests.json';
const MAX_REPORT_BYTES = 2_000_000;
const MAX_TESTS = 200;
const MAX_PAYLOAD = 200_000;
/** A log that cannot be read a day after the run is given up on. */
const LOG_WAIT_MS = 24 * 3_600_000;
const RED = new Set(['failure', 'timed_out', 'startup_failure']);
/** The conclusions of a queue draft run that can carry a failure list. */
const QUEUE_RED = ['failure', 'cancelled'] as const;
/** A queue draft's changed paths are read whole up to this many, or not at all. */
const DRAFT_FILES_LIMIT = 3000;
const SHA = /^[a-f0-9]{40}$/;

export interface HealthProject {
  repo: string;
  base: string;
  workflow: string;
  /** The product checkout the quarantine list is read from. */
  checkout: string;
  flakyLabels: string[];
  bugLabel: string;
  mainRedLabel: string;
  /** Labels for the standing issue, besides the main-red label. */
  standingLabels: string[];
  /** Who opens the merge queue's drafts, and their branches. */
  mergeQueue?: { bot: string; branchPrefix: string };
  /** Merge-queue engine used to recognize drafts and query queue runs. */
  queueEngine?: MergeQueueEngine;
}

export interface HealthConfig {
  /** The job that runs only when a full run's suites ran, and logs what failed. */
  evidenceJob: string;
  /** Step names whose failure is a budget or coverage failure. */
  checkSteps: readonly string[];
  /**
   * Step names (or their starts) that run test suites, whose failures the
   * lists name. A run whose every failed step is one of these counts as
   * explained, so quarantined failures alone may clear the line.
   */
  testSteps?: readonly string[];
  quarantineFile?: string;
  quarantineBranch?: string;
  quarantineFailureStreak?: number;
  /** Main push runs and queue drafts, each with the job that logs its failure list. */
  sources?: MainHealthSources;
}

interface Job {
  id: number;
  name: string;
  status?: string;
  conclusion: string | null;
  run_attempt?: number;
  steps?: { name: string; conclusion: string | null }[];
}

export function kindOf(run: CIRun): RunKind | null {
  if (isNightly(run)) return 'nightly';
  if (isRelease(run)) return 'release';
  return run.event === 'workflow_dispatch' && run.display_title === fullTitle
    ? 'safety net'
    : null;
}

/** Failing tests, and whether the list is whole: nothing dropped or cut off. */
export interface Listed {
  tests: FailedTest[];
  whole: boolean;
}

interface InfraJob {
  job: string;
  step: string;
  attempt: number;
}

interface ReportEvidence {
  runId: number;
  sha: string;
  attempt: number;
  partial: boolean;
  missingShards: string[];
  infraJobs: InfraJob[];
  retrying: boolean;
}

interface BrowserReport {
  tests: FailedTest[] | null;
  whole: boolean;
  /** Existing report field, including on reports predating infra metadata. */
  attempt?: number;
  /** Absent on legacy reports; null when the new fields are malformed. */
  evidence?: ReportEvidence | null;
}

const jobName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= 300 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);

function reportEvidence(
  value: Record<string, unknown>,
): ReportEvidence | null | undefined {
  const { runId, sha, attempt, partial, missingShards, infraJobs, retrying } =
    value;
  if (
    !['partial', 'missingShards', 'infraJobs', 'retrying'].some((key) =>
      Object.hasOwn(value, key),
    )
  )
    return undefined;
  if (
    !isId(runId) ||
    typeof sha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !isId(attempt) ||
    typeof partial !== 'boolean' ||
    !Array.isArray(missingShards) ||
    missingShards.length > 300 ||
    !missingShards.every(jobName) ||
    partial !== Boolean(missingShards.length) ||
    !Array.isArray(infraJobs) ||
    infraJobs.length > 300 ||
    !infraJobs.every(
      (entry) =>
        entry &&
        jobName(entry.job) &&
        jobName(entry.step) &&
        isId(entry.attempt) &&
        entry.attempt <= attempt,
    ) ||
    typeof retrying !== 'boolean'
  )
    return null;
  return { runId, sha, attempt, partial, missingShards, infraJobs, retrying };
}

/** The failing tests a log line lists, or null when it has no readable list. */
export function failedTests(log: string): FailedTest[] | null {
  return markerTests(log)?.tests ?? null;
}

export function markerTests(log: string): Listed | null {
  const line = log
    .split(/\r?\n/)
    .map((one) => one.replace(/^\S+Z /, ''))
    .reverse()
    .find((one) => one.startsWith(TESTS_MARKER + ' ['));
  const payload = line?.slice(TESTS_MARKER.length + 1);
  if (!payload || payload.length > MAX_PAYLOAD) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!Array.isArray(decoded)) return null;
  const entries = decoded.slice(0, MAX_TESTS);
  const tests = entries.flatMap((item) => {
    // The identity is checked without the name, which is read below.
    const { test, ...identity } = (item ?? {}) as { test?: unknown };
    const spec = checkedSpec(identity);
    if (!spec) return [];
    // Without a name the entry stands for the file.
    return [
      { ...spec, title: typeof test === 'string' ? test.slice(0, 300) : '' },
    ];
  });
  return {
    tests,
    whole: decoded.length <= MAX_TESTS && tests.length === entries.length,
  };
}

/**
 * The failed browser tests of a run's report, or null when it cannot be read.
 * A test that passed on its retry (`flaky`) did not fail the run.
 */
export function reportTests(text: string): FailedTest[] | null {
  return reportListed(text)?.tests ?? null;
}

export function reportListed(
  text: string,
): (Listed & Pick<BrowserReport, 'attempt' | 'evidence'>) | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const tests = (value as { tests?: unknown } | null)?.tests;
  if (!Array.isArray(tests)) return null;
  const failed = tests.filter(
    (item) => (item as { outcome?: unknown } | null)?.outcome === 'failed',
  );
  const listed = failed
    .flatMap((item) => {
      const { file, title, project } = item as Record<string, unknown>;
      if (typeof project !== 'string') return [];
      const suite = /^(local-|a11y$|visual$)/.test(project) ? 'e2e' : 'browser';
      const spec = checkedSpec({ suite, file, project });
      return spec && typeof title === 'string'
        ? [{ ...spec, title: title.slice(0, 300) }]
        : [];
    })
    .slice(0, MAX_TESTS);
  const report = value as Record<string, unknown>;
  const evidence = reportEvidence(report);
  return {
    tests: listed,
    whole: failed.length <= MAX_TESTS && listed.length === failed.length,
    ...(isId(report.attempt) ? { attempt: report.attempt } : {}),
    ...(evidence === undefined ? {} : { evidence }),
  };
}

/**
 * Whether a reader's report is of this run's latest attempt, by the same
 * marks the record goes by: its run, commit and attempt when it carries
 * them, else the attempt of a legacy report.
 */
function readerReportIsCurrent(
  report: Pick<BrowserReport, 'attempt' | 'evidence'>,
  full: FullRun,
  latestAttempt: number,
): boolean {
  const { evidence } = report;
  if (evidence === null) return false;
  if (evidence)
    return (
      evidence.runId === full.id &&
      evidence.sha === full.sha &&
      evidence.attempt === latestAttempt
    );
  return !(
    latestAttempt > 0 &&
    (latestAttempt > 1 || report.attempt !== undefined) &&
    report.attempt !== latestAttempt
  );
}

export function quarantineList(text: string): Quarantined[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const tests = (value as { tests?: unknown } | null)?.tests;
  if (!Array.isArray(tests)) return null;
  const optional = (field: unknown) =>
    field === undefined || typeof field === 'string';
  if (
    !tests.every(
      (entry: Partial<Quarantined> | null) =>
        typeof entry?.file === 'string' &&
        typeof entry.expires === 'string' &&
        /^\d{4}-\d\d-\d\d$/.test(entry.expires) &&
        optional(entry.project) &&
        optional(entry.title),
    )
  )
    return null;
  // The tracking issue and the owner are shown in the status, so only a
  // number and a role-shaped name are kept.
  return (tests as Quarantined[]).map(
    ({ file, project, title, expires, issue, owner, reason }) => ({
      file,
      ...(project === undefined ? {} : { project }),
      ...(title === undefined ? {} : { title }),
      expires,
      ...(reason === 'main-red' ? { reason } : {}),
      ...(Number.isSafeInteger(issue) && issue! > 0 ? { issue } : {}),
      ...(typeof owner === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(owner)
        ? { owner }
        : {}),
    }),
  );
}

export function healthGitHub(
  run: Runner,
  project: HealthProject,
  config: HealthConfig,
  now: Date,
  /** The Actions budget verdict on a run (actions-budget.ts). */
  budget?: (id: number) => Judgement | null,
  /** The project's reader of a full run's report (`ops.fullRunReport`). */
  readReport?: ReportReader,
): HealthGitHub {
  const { repo, base } = project;
  const store = taskStore(
    (command, args, opts) => run(command, args, { ...opts, timeoutMs: 20_000 }),
    { repo },
  );
  const read = (args: string[]) => run('gh', args, { timeoutMs: 20_000 });
  const api = <T>(args: string[]): T | null => {
    const answer = read(['api', ...args]);
    if (answer.code !== 0) return null;
    try {
      return JSON.parse(answer.stdout) as T;
    } catch {
      return null;
    }
  };
  const write = (method: string, path: string, ...fields: string[]) =>
    read([
      'api',
      '-X',
      method,
      `repos/${repo}/${path}`,
      ...fields.flatMap((field) => ['-f', field]),
    ]).code === 0;

  let listedRuns: FullRun[] | undefined;
  let activeAttempts = new Map<number, number>();
  const settledVerdicts = new Map<number, RunRecord['verdict']>();

  const isNewer = (candidate: FullRun, baseRun: FullRun) =>
    Date.parse(candidate.created) > Date.parse(baseRun.created) ||
    (Date.parse(candidate.created) === Date.parse(baseRun.created) &&
      candidate.id > baseRun.id);

  function jobs(id: number): Job[] | null {
    const all: Job[] = [];
    for (let page = 1; page <= 3; page++) {
      const answer = api<{ jobs: Job[]; total_count: number }>([
        `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100&page=${page}`,
      ]);
      if (!Array.isArray(answer?.jobs)) return null;
      all.push(...answer.jobs);
      if (all.length >= answer.total_count) return all;
    }
    return null;
  }

  /**
   * The run's report artifact, or why it gave none: `retry` when GitHub could
   * not say, `none` when the run has none, else one that is there and cannot
   * be used.
   */
  function artifactReport(
    id: number,
  ):
    | { report: BrowserReport }
    | { reason: string; kind: 'retry' | 'none' | 'unusable' } {
    const listed = api<{
      artifacts: {
        name: string;
        expired: boolean;
        size_in_bytes: number;
      }[];
    }>([`repos/${repo}/actions/runs/${id}/artifacts?name=${REPORT_ARTIFACT}`]);
    if (!Array.isArray(listed?.artifacts))
      return { reason: 'list unreadable', kind: 'retry' };
    const artifact = listed.artifacts.find(
      (one) => one.name === REPORT_ARTIFACT && !one.expired,
    );
    if (!artifact) return { reason: 'absent', kind: 'none' };
    if (artifact.size_in_bytes > MAX_REPORT_BYTES)
      return { reason: 'too large', kind: 'unusable' };
    const dir = mkdtempSync(join(tmpdir(), 'factory-main-health-'));
    try {
      const got = read([
        'run',
        'download',
        String(id),
        '-R',
        repo,
        '-n',
        REPORT_ARTIFACT,
        '-D',
        dir,
      ]);
      if (got.code !== 0) return { reason: 'download failed', kind: 'retry' };
      const report = reportListed(readFileSync(join(dir, REPORT_FILE), 'utf8'));
      return report ? { report } : { reason: 'malformed', kind: 'unusable' };
    } catch {
      return { reason: 'malformed', kind: 'unusable' };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The report's failures: undefined when the run has none, null to try again.
   * `tests: null` is a report that is there and cannot be used: the log line
   * stands in, and the run is not whole.
   */
  function report(id: number): BrowserReport | null | undefined {
    const got = artifactReport(id);
    if ('report' in got) return got.report;
    if (got.kind === 'retry') return null;
    if (got.kind === 'none') return undefined;
    return { tests: null, whole: false };
  }

  /**
   * A full run's report: from the project's reader when it declares one, else
   * or then from the artifact. With a reader declared every full run has a
   * report, so one that neither source gives is unreadable, with the reasons.
   * A reader's report of another run or attempt, such as the first attempt's
   * after a failed-jobs rerun, is not this run's: the artifact is read.
   */
  function fullReport(
    full: FullRun,
    latestAttempt: number,
  ): { browser: BrowserReport | null | undefined } | { unreadable: string } {
    const { id } = full;
    if (!readReport) return { browser: report(id) };
    const answer = readReport(id);
    let reader: string;
    if ('text' in answer) {
      const listed = reportListed(answer.text);
      if (listed && readerReportIsCurrent(listed, full, latestAttempt))
        return { browser: listed };
      reader = listed
        ? 'report for another run or attempt'
        : 'output malformed';
    } else reader = answer.reason;
    const artifact = artifactReport(id);
    if ('report' in artifact) return { browser: artifact.report };
    return { unreadable: `reader ${reader}; artifact ${artifact.reason}` };
  }

  function recordOne(full: FullRun, context?: RecordContext): RunRecord | null {
    const listed = jobs(full.id);
    if (!listed) return null;
    const evidence = listed.find((job) => job.name === config.evidenceJob);
    const empty = {
      id: full.id,
      ...(full.attempt === undefined ? {} : { attempt: full.attempt }),
      kind: full.kind,
      sha: full.sha,
      created: full.created,
      updated: full.updated,
      conclusion: full.conclusion,
      tests: [],
      checks: [],
    };
    // The report already carries its run identity. In a failed-jobs rerun,
    // a job that passed earlier can retain an earlier attempt than the run.
    const latestAttempt = Math.max(
      0,
      ...listed.map((job) => (isId(job.run_attempt) ? job.run_attempt : 0)),
    );
    const anyJobInProgress = listed.some((job) =>
      job.status !== undefined
        ? job.status !== 'completed'
        : job.conclusion === null,
    );
    const currentAttempt =
      !anyJobInProgress &&
      (full.attempt === undefined ||
        latestAttempt === 0 ||
        full.attempt === latestAttempt) &&
      (activeAttempts.get(full.id) ?? 0) <= (full.attempt ?? 0);
    const success = full.conclusion === 'success' && currentAttempt;
    if (success && evidence?.conclusion !== 'success')
      return { ...empty, verdict: 'skip' };
    const age = now.getTime() - Date.parse(full.updated);
    const read = fullReport(full, latestAttempt);
    // No source gave the report the project keeps: a successful run neither
    // clears nor holds a red, and a failed one is judged on its log and steps
    // without counting its unread jobs as a coverage gap. Both are read again
    // for a day.
    const reportUnreadable = 'unreadable' in read ? read.unreadable : undefined;
    const unreadableFields = reportUnreadable
      ? { reportUnreadable, ...(age < LOG_WAIT_MS ? { unread: true } : {}) }
      : {};
    if (success && reportUnreadable)
      return { ...empty, verdict: 'skip', ...unreadableFields };
    const browser =
      'browser' in read ? read.browser : { tests: null, whole: false };
    if (success && browser === null) return null;
    const published = browser?.evidence;
    const metadata =
      published &&
      published.runId === full.id &&
      published.sha === full.sha &&
      (full.attempt === undefined || full.attempt === latestAttempt) &&
      published.attempt === latestAttempt
        ? published
        : null;
    // Legacy artifacts can also outlive a failed-jobs rerun. On attempt one
    // old reports without an attempt are still readable as before.
    const staleLegacyReport =
      browser !== null &&
      browser !== undefined &&
      published === undefined &&
      latestAttempt > 0 &&
      (latestAttempt > 1 || browser.attempt !== undefined) &&
      browser.attempt !== latestAttempt;
    const failedJobs = listed.filter(
      (job) => job.conclusion !== 'success' && job.conclusion !== 'skipped',
    );
    const infra = new Set(
      (metadata?.infraJobs ?? []).flatMap((entry) => {
        const matching = listed.filter((job) => job.name === entry.job);
        const job = matching[0];
        return matching.length === 1 &&
          job &&
          (RED.has(job.conclusion ?? '') || job.conclusion === 'cancelled') &&
          job.run_attempt === entry.attempt
          ? [entry.job]
          : [];
      }),
    );
    const infraJobs = [...infra];
    const infraFields = infraJobs.length ? { infraJobs } : {};
    const retryAttemptInProgress =
      published !== null &&
      published !== undefined &&
      published.runId === full.id &&
      published.sha === full.sha &&
      published.retrying &&
      (full.attempt === undefined || full.attempt === published.attempt) &&
      ((activeAttempts.get(full.id) ?? 0) > published.attempt ||
        listed.some(
          (job) =>
            isId(job.run_attempt) &&
            job.run_attempt > published.attempt &&
            (job.status !== undefined
              ? job.status !== 'completed'
              : job.conclusion === null),
        ));
    if (browser?.whole && (metadata?.retrying || retryAttemptInProgress)) {
      const superseded =
        context?.newerJudged ??
        listedRuns?.some((other) => {
          const verdict = settledVerdicts.get(other.id);
          return (
            isNewer(other, full) && (verdict === 'green' || verdict === 'red')
          );
        }) ??
        false;
      if (superseded) return { ...empty, ...infraFields, verdict: 'skip' };
      if (context?.newerUnread || retryAttemptInProgress || age < RETRY_WAIT_MS)
        return { ...empty, ...infraFields, verdict: 'skip', unread: true };
    }
    if (
      success &&
      (browser === undefined ||
        (browser?.whole === true &&
          browser.tests !== null &&
          published === undefined &&
          !staleLegacyReport))
    )
      return { ...empty, verdict: 'green' };
    if (
      success &&
      metadata &&
      !metadata.retrying &&
      !metadata.partial &&
      !failedJobs.length &&
      browser?.whole &&
      !browser.tests?.length
    )
      return { ...empty, verdict: 'green' };
    // A run that failed only on the Actions budget or artifact quota says
    // nothing about main; unreadable, it is judged as before.
    if (!success && budget?.(full.id)?.verdict === 'budget')
      return { ...empty, ...infraFields, verdict: 'skip' };
    const checks: FailedCheck[] = listed
      .filter((job) => !infra.has(job.name))
      .flatMap((job) =>
        (job.steps ?? [])
          .filter(
            (step) =>
              step.conclusion === 'failure' &&
              config.checkSteps.includes(step.name),
          )
          .map((step) => ({ job: job.name, step: step.name })),
      );
    // A passed evidence job may be carried from before a failed-jobs rerun.
    // Its old marker cannot account for test failures on the newer attempt.
    const currentEvidence =
      (latestAttempt === 0 || evidence?.run_attempt === latestAttempt) &&
      (full.attempt === undefined || full.attempt === latestAttempt);
    const log =
      evidence && evidence.conclusion !== 'skipped' && currentEvidence
        ? jobLog(run, repo, evidence.id)
        : undefined;
    const marker = log?.code === 0 ? markerTests(log.stdout) : null;
    const logged = marker?.tests ?? [];
    // A report from another attempt cannot explain this attempt. Otherwise
    // retain its readable tests even if its completeness metadata is invalid.
    const reportTests =
      (published && !metadata) || staleLegacyReport ? null : browser?.tests;
    const tests = reportTests
      ? [...logged.filter((test) => !test.project), ...reportTests]
      : logged;
    const unread =
      ((log?.code !== undefined && log.code !== 0) ||
        browser === null ||
        staleLegacyReport ||
        (!!published && !metadata)) &&
      age < LOG_WAIT_MS;
    const readAll =
      marker?.whole === true &&
      !staleLegacyReport &&
      (browser === undefined ||
        (browser?.whole === true &&
          (published === undefined || metadata !== null))) &&
      !unread;

    // A partial report names the omitted shards, even when Actions says one
    // passed or skipped. A matching current-attempt infra entry is the only
    // reason to disregard a missing shard.
    const testSteps = config.testSteps ?? [];
    const unreadJobs = new Set(
      (metadata?.missingShards ?? []).filter((name) => !infra.has(name)),
    );
    // A roll-up job only reports others (ci-jobs.ts). When it failed beside a
    // job it reports, that job carries the failure and is judged itself, so
    // the roll-up adds no unread coverage; failing alone, it is unexplained.
    // Every red browser run of 2026-12-21 was paused whole for the roll-up.
    const reportsAFailure = (rollUp: string) =>
      failedJobs.some(
        (other) =>
          other.name !== rollUp &&
          !isRollUp(other.name) &&
          !isNoVerdict(other.name) &&
          ROLL_UPS[rollUp]!.test(other.name),
      );
    for (const job of failedJobs) {
      if (infra.has(job.name)) continue;
      const failed = (job.steps ?? []).filter(
        (step) => step.conclusion === 'failure',
      );
      const explained =
        job.conclusion === 'failure' &&
        failed.length > 0 &&
        ((isRollUp(job.name) &&
          !failed.some((step) => config.checkSteps.includes(step.name)) &&
          reportsAFailure(job.name)) ||
          failed.every((step) =>
            testSteps.some((prefix) => step.name.startsWith(prefix)),
          ));
      if (!explained || !readAll) unreadJobs.add(job.name);
    }
    // A missing or unreadable aggregator cannot certify the other jobs. Even
    // an infra marker on the aggregator cannot excuse missing test evidence.
    if (
      !readAll ||
      (evidence?.conclusion !== 'success' && !infra.has(config.evidenceJob))
    )
      unreadJobs.add(config.evidenceJob);
    const whole =
      readAll &&
      testSteps.length > 0 &&
      (evidence?.conclusion === 'success' || infra.has(config.evidenceJob)) &&
      unreadJobs.size === 0;
    // A successful partial run must prove its missing jobs, just as it would
    // in a failed run.
    const green =
      success &&
      metadata !== null &&
      !metadata.retrying &&
      browser?.whole &&
      !tests.length &&
      !checks.length &&
      whole;
    if (green) return { ...empty, ...infraFields, verdict: 'green' };
    return {
      ...empty,
      ...infraFields,
      verdict: 'red',
      tests,
      checks,
      whole,
      unreadJobs: [...unreadJobs],
      ...(unread ? { unread: true } : {}),
      ...unreadableFields,
    };
  }

  /**
   * A main push run or queue draft's failure list: what the source's
   * evidence job logs on the `MAIN_SAFETY_SPECS` line, with the browser
   * tests of the run's report when it has one, as a full run's. The project
   * names a test there only when it failed every try (a report's `flaky`, a
   * pass on its retry, is not a failure). Only the latest attempt counts, and
   * a report that says a retry of the run is coming is read again.
   */
  function failureList(
    item: SignalRun,
    evidenceJob: string,
    listed: readonly Job[],
  ):
    | { tests: FailedTest[]; invalidList: boolean }
    | 'unread'
    | 'none'
    | 'missing'
    | 'skipped'
    | 'no marker' {
    const age = now.getTime() - Date.parse(item.updated);
    const later = () => (age < LOG_WAIT_MS ? 'unread' : 'none');
    const latest = Math.max(
      0,
      ...listed.map((job) => (isId(job.run_attempt) ? job.run_attempt : 0)),
    );
    const evidence = listed.find((job) => job.name === evidenceJob);
    if (!evidence) return 'missing';
    if (evidence.conclusion === 'skipped') return 'skipped';
    if (
      evidence.conclusion === null ||
      evidence.conclusion === 'cancelled' ||
      (latest > 0 && evidence.run_attempt !== latest) ||
      (item.attempt !== undefined && latest > 0 && item.attempt !== latest)
    )
      return 'none';
    const log = jobLog(run, repo, evidence.id);
    if (log.code !== 0) return later();
    const marker = markerTests(log.stdout);
    if (!marker) return 'no marker';
    const browser = report(item.id);
    if (browser === null) return later();
    const published = browser?.evidence;
    if (
      published?.retrying &&
      published.runId === item.id &&
      published.attempt === latest &&
      age < RETRY_WAIT_MS
    )
      return 'unread';
    // A report of another attempt, or of another run, says nothing of this one.
    const current =
      browser &&
      browser.tests &&
      (published
        ? published.runId === item.id &&
          published.sha === item.sha &&
          published.attempt === latest
        : published === undefined &&
          (browser.attempt === undefined
            ? latest <= 1
            : browser.attempt === latest));
    return {
      invalidList: !marker.whole && !marker.tests.length,
      tests: current
        ? [...marker.tests.filter((test) => !test.project), ...browser.tests!]
        : marker.tests,
    };
  }

  /** The draft pull request a queue run tested, its members and its changed paths. */
  const queueEngine: MergeQueueEngine =
    project.queueEngine ??
    (project.mergeQueue
      ? createMergifyEngine({
          repo,
          base,
          config: {
            bot: project.mergeQueue.bot,
            branchPrefix: project.mergeQueue.branchPrefix,
            variable: '',
            value: '',
          },
          requiredChecks: [],
          run,
        })
      : createNoneEngine({
          repo,
          base,
          mergeMethod: 'squash',
          requiredChecks: [],
          run,
        }));

  function draftOf(item: SignalRun) {
    let number = item.draft;
    // A closed draft's run names no pull request, and GitHub lists none for
    // its commit: its branch finds it.
    if (number === undefined) {
      if (!queueEngine.isDraft({ branch: item.branch })) return 'none';
      const query = new URLSearchParams({
        state: 'all',
        head: `${repo.split('/')[0]}:${item.branch}`,
      });
      const pulls = api<{ number: number; head?: { sha?: string } }[]>([
        `repos/${repo}/pulls?${query}`,
      ]);
      if (!Array.isArray(pulls)) return null;
      number = pulls.find(
        (pull) => isId(pull?.number) && pull.head?.sha === item.sha,
      )?.number;
      if (number === undefined) return 'none';
    }
    const pull = api<{
      number: number;
      title?: string;
      body?: string | null;
      user?: { login?: string };
      head?: { ref?: string; sha?: string };
      base?: { ref?: string };
      changed_files?: number;
    }>([`repos/${repo}/pulls/${number}`]);
    if (!pull) return null;
    if (
      pull.number !== number ||
      !queueEngine.isDraft({
        branch: pull.head?.ref,
        author: pull.user?.login,
        title: pull.title,
      }) ||
      pull.base?.ref !== base
    )
      return 'none';
    // Its title's checked and stacked pull requests, its build order and
    // those queued ahead of its batch.
    const pulls = queueDraftMembers(pull.title ?? '', pull.body ?? '')
      .filter((one) => isId(one) && one !== number)
      .sort((a, b) => a - b);
    // The paths of the pull request the run tested, read whole or not at all.
    let files: string[] | null = null;
    if (
      pull.head?.sha === item.sha &&
      typeof pull.changed_files === 'number' &&
      pull.changed_files < DRAFT_FILES_LIMIT
    ) {
      const pages = api<
        { filename?: unknown; previous_filename?: unknown }[][]
      >([
        `repos/${repo}/pulls/${number}/files?per_page=100`,
        '--paginate',
        '--slurp',
      ]);
      const flat = Array.isArray(pages) ? pages.flat() : null;
      if (flat && flat.length === pull.changed_files) {
        const paths = flat.flatMap((entry) => [
          entry?.filename,
          ...(entry?.previous_filename === undefined
            ? []
            : [entry.previous_filename]),
        ]);
        if (paths.every((path) => typeof path === 'string'))
          files = [...new Set(paths as string[])].sort();
      }
    }
    return {
      draft: number,
      pulls: pulls.map((one) => ({ number: one })),
      files,
    };
  }

  function signalOne(item: SignalRun): SignalRecord | null {
    const empty: SignalRecord = { ...item, verdict: 'skip', tests: [] };
    const source = config.sources?.[item.source];
    if (!source) return empty;
    const green = item.source === 'push' && item.conclusion === 'success';
    if (
      !green &&
      !RED.has(item.conclusion) &&
      !(item.source === 'queue' && item.conclusion === 'cancelled')
    )
      return empty;
    const later = () =>
      now.getTime() - Date.parse(item.updated) < LOG_WAIT_MS
        ? { ...empty, unread: true }
        : empty;
    // The jobs say which lanes ran: a later push run that passed the jobs a
    // test failed in clears it, and a green run that skipped them does not.
    const listedJobs = jobs(item.id);
    if (!listedJobs) return later();
    const passedJobs = [
      ...new Set(
        listedJobs
          .filter((job) => job.conclusion === 'success')
          .map(({ name }) => name),
      ),
    ].sort();
    const passed = item.source === 'push' ? { passedJobs } : {};
    if (green) return { ...empty, verdict: 'green', ...passed };
    const listed = failureList(item, source.evidenceJob, listedJobs);
    if (listed === 'unread') return { ...empty, ...passed, unread: true };
    if (listed === 'none') return { ...empty, ...passed };
    // The jobs the tests failed in, without the ones that only report others.
    const failedJobs = [
      ...new Set(
        listedJobs
          .filter(
            (job) =>
              RED.has(job.conclusion ?? '') &&
              job.name !== source.evidenceJob &&
              !isRollUp(job.name) &&
              !isNoVerdict(job.name),
          )
          .map(({ name }) => name),
      ),
    ].sort();
    // A newer draft can supersede this one before it runs any tests.
    if (
      item.conclusion === 'cancelled' &&
      (listed === 'missing' || listed === 'skipped') &&
      !failedJobs.length
    )
      return empty;
    empty.evidence = {
      job: source.evidenceJob,
      result:
        typeof listed === 'string'
          ? listed
          : listed.invalidList
            ? 'invalid list'
            : 'logged',
    };
    // A run the Actions budget or artifact quota stopped names nothing. It is
    // judged only once it names a test: most cancelled drafts name none.
    if (
      typeof listed === 'string' ||
      !listed.tests.length ||
      budget?.(item.id)?.verdict === 'budget'
    )
      return { ...empty, ...passed };
    if (item.source === 'push')
      return {
        ...empty,
        ...passed,
        verdict: 'red',
        tests: listed.tests,
        failedJobs,
      };
    if (queueEngine.kind === 'none') return empty;
    const draft = draftOf(item);
    if (draft === 'none') return empty;
    if (!draft) return later();
    return {
      ...empty,
      draft: draft.draft,
      verdict: 'red',
      tests: listed.tests,
      failedJobs,
      pulls: draft.pulls,
      files: draft.files,
    };
  }

  function record(full: FullRun, context?: RecordContext): RunRecord | null {
    const result = recordOne(full, context);
    if (result) {
      if (result.unread) settledVerdicts.delete(result.id);
      else settledVerdicts.set(result.id, result.verdict);
    }
    return result;
  }

  // Once is enough: GitHub refuses a label that exists, which is fine.
  let ensured = false;
  const ensureLabel = () => {
    if (ensured) return;
    ensured = true;
    write(
      'POST',
      'labels',
      `name=${project.mainRedLabel}`,
      'color=B60205',
      'description=Tracks a red full run on main',
    );
  };

  /**
   * The base's first-parent history, newest first, as the safety net reads it
   * (main-safety-github.ts), or empty when git cannot say.
   */
  const baseHistory = (): string[] => {
    const listed = run('git', [
      '--no-replace-objects',
      '-C',
      project.checkout,
      'rev-list',
      '--first-parent',
      '-n',
      '201',
      '--end-of-options',
      `refs/remotes/origin/${base}`,
    ]);
    if (listed.code !== 0) return [];
    const shas = listed.stdout.trim().split('\n');
    return shas.every((sha) => /^[a-f0-9]{40}$/u.test(sha)) ? shas : [];
  };

  return {
    ...(config.quarantineBranch
      ? { quarantineBranch: config.quarantineBranch }
      : {}),
    trackQuarantineStreaks: Boolean(config.quarantineFailureStreak),
    runs: () => {
      const ci = { repo, base, workflow: project.workflow };
      const dispatched = mainCIRuns(run, ci, 'workflow_dispatch');
      const scheduled = mainCIRuns(run, ci, 'schedule');
      if (!dispatched || !scheduled) return null;
      const active = new Map<number, number>();
      const completed: FullRun[] = [];
      for (const item of [...dispatched, ...scheduled]) {
        const kind = kindOf(item);
        if (!kind) continue;
        if (item.status !== 'completed') {
          if (isId(item.run_attempt)) {
            const prev = active.get(item.id) ?? 0;
            if (item.run_attempt > prev) active.set(item.id, item.run_attempt);
          }
          continue;
        }
        const { conclusion } = item;
        if (conclusion && (conclusion === 'success' || RED.has(conclusion)))
          completed.push({
            id: item.id,
            ...(isId(item.run_attempt) ? { attempt: item.run_attempt } : {}),
            kind,
            sha: item.head_sha,
            created: item.created_at,
            updated: item.updated_at,
            conclusion,
          });
      }
      // A green release Full CI on a commit of the base can stand for a green
      // full run for that commit (process review 2026-12-22 pm,
      // recommendation 3): only when the commit is in the base's first-parent
      // history at or after the newest commit another full run tested, and
      // the run passed every lane the newest green safety net passed. A red or
      // cancelled release run says nothing about the base; an unreadable list,
      // history or job list counts nothing.
      const releases = (greenReleaseRuns(run, ci) ?? []).filter(
        (item) => !completed.some(({ id }) => id === item.id),
      );
      const reference = completed
        .filter(
          ({ kind, conclusion }) =>
            kind === 'safety net' && conclusion === 'success',
        )
        .sort((a, b) => Date.parse(b.created) - Date.parse(a.created))[0];
      const standing =
        releases.length && reference
          ? standingReleases(
              releases,
              baseHistory(),
              completed.map(({ sha }) => sha),
              (item) => coversFullRun(run, repo, item.id, reference.id),
            )
          : [];
      for (const item of standing)
        completed.push({
          id: item.id,
          ...(isId(item.run_attempt) ? { attempt: item.run_attempt } : {}),
          kind: 'release',
          sha: item.head_sha,
          created: item.created_at,
          updated: item.updated_at,
          conclusion: 'success',
        });
      listedRuns = completed;
      activeAttempts = active;
      settledVerdicts.clear();
      return completed;
    },
    record,
    signals: () => {
      const sources = config.sources;
      const listed: SignalRun[] = [];
      const ci = { repo, base, workflow: project.workflow };
      const valid = (item: CIRun) =>
        item &&
        isId(item.id) &&
        item.path === `.github/workflows/${project.workflow}` &&
        SHA.test(item.head_sha) &&
        item.status === 'completed' &&
        typeof item.conclusion === 'string' &&
        Number.isFinite(Date.parse(item.created_at)) &&
        Number.isFinite(Date.parse(item.updated_at));
      const signal = (
        source: SignalRun['source'],
        item: CIRun,
        draft?: number,
      ): SignalRun => ({
        source,
        id: item.id,
        ...(isId(item.run_attempt) ? { attempt: item.run_attempt } : {}),
        sha: item.head_sha,
        created: item.created_at,
        updated: item.updated_at,
        conclusion: item.conclusion!,
        ...(source === 'queue' ? { branch: item.head_branch } : {}),
        ...(draft === undefined ? {} : { draft }),
      });
      if (sources?.push) {
        const pushed = mainCIRuns(run, ci, 'push');
        if (!pushed) return null;
        for (const item of pushed)
          if (
            valid(item) &&
            (item.conclusion === 'success' || RED.has(item.conclusion!))
          )
            listed.push(signal('push', item));
      }
      if (sources?.queue && queueEngine.kind !== 'none') {
        // Only a red draft can name a test. A project's CI may cancel the
        // rest of a draft once a job failed, so a cancelled draft is read too.
        for (const status of QUEUE_RED) {
          const query = new URLSearchParams({
            event: 'pull_request',
            status,
            ...(queueEngine.bot ? { actor: queueEngine.bot } : {}),
            per_page: '100',
          });
          const runs = actionData<{
            workflow_runs: (CIRun & {
              head_repository?: { full_name?: string } | null;
              pull_requests?: {
                number?: number;
                head?: { ref?: string };
                base?: { ref?: string };
              }[];
            })[];
          }>(
            run,
            repo,
            `workflows/${project.workflow}/runs?${query}`,
          )?.workflow_runs;
          if (!Array.isArray(runs)) return null;
          for (const item of runs) {
            if (
              !valid(item) ||
              item.conclusion !== status ||
              item.event !== 'pull_request' ||
              typeof item.head_branch !== 'string' ||
              !queueEngine.isDraft({ branch: item.head_branch }) ||
              item.head_repository?.full_name !== repo
            )
              continue;
            // A closed draft's run no longer names it: draftOf looks it up.
            const draft = (item.pull_requests ?? []).find(
              (pull) =>
                isId(pull?.number) &&
                pull.head?.ref === item.head_branch &&
                pull.base?.ref === base,
            )?.number;
            listed.push(signal('queue', item, draft));
          }
        }
      }
      return listed;
    },
    signal: signalOne,
    quarantine: () => {
      if (!config.quarantineFile) return [];
      const ref = `refs/remotes/origin/${config.quarantineBranch ?? base}`;
      if (config.quarantineBranch) {
        const fetched = run(
          'git',
          [
            '-C',
            project.checkout,
            'fetch',
            '--no-tags',
            '--no-write-fetch-head',
            'origin',
            `+refs/heads/${config.quarantineBranch}:${ref}`,
          ],
          { timeoutMs: 20_000 },
        );
        if (fetched.code !== 0) return null;
      }
      const listed = run('git', [
        '-C',
        project.checkout,
        'ls-tree',
        '--name-only',
        ref,
        '--',
        config.quarantineFile,
      ]);
      if (listed.code !== 0) return null;
      if (!listed.stdout.trim()) return [];
      const shown = run('git', [
        '-C',
        project.checkout,
        'show',
        `${ref}:${config.quarantineFile}`,
      ]);
      return shown.code === 0 ? quarantineList(shown.stdout) : null;
    },
    openIssues: () => {
      const found = new Map<number, OpenIssue>();
      for (const label of [...project.flakyLabels, project.bugLabel]) {
        let listed;
        try {
          listed = store.list({
            state: 'open',
            label,
            direction: 'desc',
            limit: 300,
          });
        } catch {
          return null;
        }
        for (const task of listed) {
          const number = Number(task.id);
          found.set(number, {
            number,
            title: task.title,
            body: task.body ?? '',
            labels: task.labels,
          });
        }
      }
      return [...found.values()];
    },
    addLabels: (issue, labels) => {
      if (labels.includes(project.mainRedLabel)) ensureLabel();
      try {
        store.update(String(issue), { addLabels: labels });
        return true;
      } catch {
        return false;
      }
    },
    removeLabel: (issue, label) => {
      try {
        store.update(String(issue), { removeLabels: [label] });
        return true;
      } catch (error) {
        // A label someone already took off is gone either way.
        return error instanceof TaskStoreWriteError && error.notFound;
      }
    },
    findStanding: () => {
      let listed;
      try {
        listed = store.list({
          state: 'all',
          label: project.mainRedLabel,
          direction: 'desc',
          limit: 100,
        });
      } catch {
        return undefined;
      }
      const found = listed.find(
        (task) =>
          task.title === STANDING_TITLE &&
          (task.body ?? '').startsWith(STANDING_MARKER),
      );
      return found
        ? {
            number: Number(found.id),
            open: found.state === 'open',
            body: found.body ?? '',
          }
        : null;
    },
    createStanding: (body) => {
      ensureLabel();
      try {
        const created = store.create({
          title: STANDING_TITLE,
          body,
          labels: [project.mainRedLabel, ...project.standingLabels],
        });
        return Number(created.id);
      } catch {
        return null;
      }
    },
    editStanding: (number, body, open) => {
      try {
        store.update(String(number), {
          body,
          state: open ? 'open' : 'closed',
        });
        return true;
      } catch {
        return false;
      }
    },
    comment: (number, body) => {
      try {
        store.comment(String(number), body);
        return true;
      } catch {
        return false;
      }
    },
    runUrl: (id) => `https://github.com/${repo}/actions/runs/${id}`,
  };
}
