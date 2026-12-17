// GitHub evidence and issue writes for main health (main-health.ts).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobLog } from './job-log.ts';
import { checkedSpec, fullTitle } from './main-safety-github.ts';
import {
  STANDING_MARKER,
  STANDING_TITLE,
  type FailedCheck,
  type FailedTest,
  type FullRun,
  type HealthGitHub,
  type OpenIssue,
  type Quarantined,
  type RunKind,
  type RunRecord,
} from './main-health.ts';
import { isNightly, isRelease, mainCIRuns, type CIRun } from './release-ci.ts';
import type { Runner } from './runner.ts';

/**
 * The line the full-run coverage job logs with what failed, also read by the
 * safety net. A test carries its name (`test`) when the report named one.
 */
export const TESTS_MARKER = 'MAIN_SAFETY_SPECS';
/** The per-test browser report a full run uploads (product issue 4881). */
export const REPORT_ARTIFACT = 'full-run-test-report';
export const REPORT_FILE = 'full-run-tests.json';
const MAX_REPORT_BYTES = 2_000_000;
const MAX_TESTS = 200;
const MAX_PAYLOAD = 200_000;
/** A log that cannot be read a day after the run is given up on. */
const LOG_WAIT_MS = 24 * 3_600_000;
const RED = new Set(['failure', 'timed_out', 'startup_failure']);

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
}

interface Job {
  id: number;
  name: string;
  conclusion: string | null;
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

export function reportListed(text: string): Listed | null {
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
  return {
    tests: listed,
    whole: failed.length <= MAX_TESTS && listed.length === failed.length,
  };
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
  return tests.every(
    (entry: Partial<Quarantined> | null) =>
      typeof entry?.file === 'string' &&
      typeof entry.expires === 'string' &&
      /^\d{4}-\d\d-\d\d$/.test(entry.expires) &&
      optional(entry.project) &&
      optional(entry.title),
  )
    ? (tests as Quarantined[])
    : null;
}

export function healthGitHub(
  run: Runner,
  project: HealthProject,
  config: HealthConfig,
  now: Date,
): HealthGitHub {
  const { repo, base } = project;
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
   * The report's failures: undefined when the run has none, null to try again.
   * `tests: null` is a report that is there and cannot be used: the log line
   * stands in, and the run is not whole.
   */
  function report(
    id: number,
  ): { tests: FailedTest[] | null; whole: boolean } | null | undefined {
    const listed = api<{
      artifacts: {
        name: string;
        expired: boolean;
        size_in_bytes: number;
      }[];
    }>([`repos/${repo}/actions/runs/${id}/artifacts?name=${REPORT_ARTIFACT}`]);
    if (!Array.isArray(listed?.artifacts)) return null;
    const artifact = listed.artifacts.find(
      (one) => one.name === REPORT_ARTIFACT && !one.expired,
    );
    if (!artifact) return undefined;
    // Too big to read: the log line stands in, and the run is not whole.
    if (artifact.size_in_bytes > MAX_REPORT_BYTES)
      return { tests: null, whole: false };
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
      if (got.code !== 0) return null;
      // A report that is there and cannot be read hides browser failures.
      return (
        reportListed(readFileSync(join(dir, REPORT_FILE), 'utf8')) ?? {
          tests: null,
          whole: false,
        }
      );
    } catch {
      return { tests: null, whole: false };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function record(full: FullRun): RunRecord | null {
    const listed = jobs(full.id);
    if (!listed) return null;
    const evidence = listed.find((job) => job.name === config.evidenceJob);
    const empty = { ...full, tests: [], checks: [] };
    if (full.conclusion === 'success')
      return {
        ...empty,
        verdict: evidence?.conclusion === 'success' ? 'green' : 'skip',
      };
    const checks: FailedCheck[] = listed.flatMap((job) =>
      (job.steps ?? [])
        .filter(
          (step) =>
            step.conclusion === 'failure' &&
            config.checkSteps.includes(step.name),
        )
        .map((step) => ({ job: job.name, step: step.name })),
    );
    let tests: FailedTest[] = [];
    let readAll = false;
    let unread = false;
    if (evidence && evidence.conclusion !== 'skipped') {
      const log = jobLog(run, repo, evidence.id);
      const browser = report(full.id);
      // What the jobs showed stands meanwhile, and the run is read again.
      unread =
        (log.code !== 0 || browser === null) &&
        now.getTime() - Date.parse(full.updated) < LOG_WAIT_MS;
      const marker = log.code === 0 ? markerTests(log.stdout) : null;
      const logged = marker?.tests ?? [];
      // The report names every browser test. The log line adds the unit
      // suites, and stands alone for a run without a report.
      tests = browser?.tests
        ? [...logged.filter((test) => !test.project), ...browser.tests]
        : logged;
      readAll =
        !unread &&
        marker !== null &&
        marker.whole &&
        (browser === undefined || (browser !== null && browser.whole));
    }
    return {
      ...empty,
      verdict: 'red',
      tests,
      checks,
      whole: readAll && explained(listed, evidence),
      ...(unread ? { unread: true } : {}),
    };
  }

  /**
   * Whether every failed job is one whose failures the lists above name: the
   * evidence job passed (every shard reported), and each other failed job
   * failed only in a test-run step of the project's `testSteps`.
   */
  function explained(listed: Job[], evidence: Job | undefined): boolean {
    const testSteps = config.testSteps ?? [];
    if (!testSteps.length || evidence?.conclusion !== 'success') return false;
    return listed
      .filter(
        (job) => job.conclusion !== 'success' && job.conclusion !== 'skipped',
      )
      .every((job) => {
        const failed = (job.steps ?? []).filter(
          (step) => step.conclusion === 'failure',
        );
        return (
          job.conclusion === 'failure' &&
          failed.length > 0 &&
          failed.every((step) =>
            testSteps.some((prefix) => step.name.startsWith(prefix)),
          )
        );
      });
  }

  function issues(query: string[]): OpenIssue[] | null {
    const answer = read([
      'issue',
      'list',
      '-R',
      repo,
      ...query,
      '--json',
      'number,title,body,labels,state',
    ]);
    if (answer.code !== 0) return null;
    try {
      return (
        JSON.parse(answer.stdout) as (Omit<OpenIssue, 'labels'> & {
          labels: { name: string }[];
          state: string;
        })[]
      ).map(({ number, title, body, labels, state }) => ({
        number,
        title,
        body,
        state,
        labels: labels.map(({ name }) => name),
      }));
    } catch {
      return null;
    }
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

  return {
    runs: () => {
      const ci = { repo, base, workflow: project.workflow };
      const dispatched = mainCIRuns(run, ci, 'workflow_dispatch');
      const scheduled = mainCIRuns(run, ci, 'schedule');
      if (!dispatched || !scheduled) return null;
      return [...dispatched, ...scheduled].flatMap((item) => {
        const kind = kindOf(item);
        const { conclusion } = item;
        return kind &&
          item.status === 'completed' &&
          conclusion &&
          (conclusion === 'success' || RED.has(conclusion))
          ? [
              {
                id: item.id,
                kind,
                sha: item.head_sha,
                created: item.created_at,
                updated: item.updated_at,
                conclusion,
              },
            ]
          : [];
      });
    },
    record,
    quarantine: () => {
      if (!config.quarantineFile) return [];
      const ref = `refs/remotes/origin/${base}`;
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
        const list = issues([
          '--state',
          'open',
          '--label',
          label,
          '--limit',
          '300',
        ]);
        if (!list) return null;
        for (const issue of list) found.set(issue.number, issue);
      }
      return [...found.values()];
    },
    addLabels: (issue, labels) => {
      if (labels.includes(project.mainRedLabel)) ensureLabel();
      return write(
        'POST',
        `issues/${issue}/labels`,
        ...labels.map((label) => `labels[]=${label}`),
      );
    },
    removeLabel: (issue, label) => {
      const answer = read([
        'api',
        '-X',
        'DELETE',
        `repos/${repo}/issues/${issue}/labels/${encodeURIComponent(label)}`,
      ]);
      // A label someone already took off is gone either way.
      return answer.code === 0 || answer.stderr.includes('HTTP 404');
    },
    findStanding: () => {
      const list = issues([
        '--state',
        'all',
        '--label',
        project.mainRedLabel,
        '--limit',
        '100',
      ]) as (OpenIssue & { state: string })[] | null;
      if (!list) return undefined;
      const found = list.find(
        (issue) =>
          issue.title === STANDING_TITLE &&
          issue.body.startsWith(STANDING_MARKER),
      );
      return found
        ? {
            number: found.number,
            open: found.state.toUpperCase() === 'OPEN',
            body: found.body,
          }
        : null;
    },
    createStanding: (body) => {
      ensureLabel();
      const created = api<{ number: number }>([
        '-X',
        'POST',
        `repos/${repo}/issues`,
        '-f',
        `title=${STANDING_TITLE}`,
        '-f',
        `body=${body}`,
        ...[project.mainRedLabel, ...project.standingLabels].flatMap(
          (label) => ['-f', `labels[]=${label}`],
        ),
      ]);
      return created?.number ?? null;
    },
    editStanding: (number, body, open) =>
      write(
        'PATCH',
        `issues/${number}`,
        `body=${body}`,
        `state=${open ? 'open' : 'closed'}`,
      ),
    comment: (number, body) =>
      write('POST', `issues/${number}/comments`, `body=${body}`),
    runUrl: (id) => `https://github.com/${repo}/actions/runs/${id}`,
  };
}
