import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Collector } from './collect.ts';
import { rateProblem } from './collectors/github.ts';
import { ensureRoot } from './log.ts';
import { validId } from './main-safety-github.ts';
import { BROWSER_REPORT_JOBS, PRODUCT } from './project.ts';
import { namedByTitle } from './queue-members.ts';
import { json, type Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';

export const QUEUE_WINDOW_MS = 6 * 60 * 60_000;
const REFRESH_MS = 10 * 60_000;
// Include runs created before the window that may have finished inside it.
// Mergify closes queue drafts that have waited on checks for two hours.
const RUN_WINDOW_MS = QUEUE_WINDOW_MS + 2 * 60 * 60_000;
const FAILED = new Set([
  'failure',
  'timed_out',
  'startup_failure',
  'action_required',
]);
const CACHE_VERSION = 2;
const FINISHED = new Set([
  ...FAILED,
  'success',
  'cancelled',
  'skipped',
  'neutral',
]);
const cachePath = (root: string) => join(root, 'queue-runs.json');

type QueueResult = 'failed' | 'cancelled' | 'unknown';

export interface QueueRuns {
  version: typeof CACHE_VERSION;
  at: string;
  complete: boolean;
  runs: {
    at: string;
    result: QueueResult;
    checkedAttempt?: string;
    /** How many pull requests the draft checked, from its title: 2 or more is a batch. */
    checked?: number;
  }[];
}

/** Root failures of the runs, and how many of them were batch drafts. */
export function rootFailures(runs: QueueRuns['runs']) {
  const failed = runs.filter(({ result }) => result === 'failed');
  return {
    failed: failed.length,
    batches: failed.filter(({ checked }) => (checked ?? 0) > 1).length,
  };
}

/** The desk can read queue outcomes without making a GitHub request. */
export function readQueueRuns(root: string): QueueRuns | null {
  try {
    const saved = JSON.parse(
      readFileSync(cachePath(root), 'utf8'),
    ) as Partial<QueueRuns>;
    if (
      saved.version !== CACHE_VERSION ||
      typeof saved.at !== 'string' ||
      !Number.isFinite(Date.parse(saved.at)) ||
      typeof saved.complete !== 'boolean' ||
      !Array.isArray(saved.runs)
    )
      return null;
    const runs = saved.runs.filter(
      (row) =>
        typeof row?.at === 'string' &&
        Number.isFinite(Date.parse(row.at)) &&
        (row.result === 'failed' ||
          row.result === 'cancelled' ||
          row.result === 'unknown') &&
        (row.checked === undefined ||
          (Number.isSafeInteger(row.checked) && row.checked > 0)),
    );
    return {
      version: CACHE_VERSION,
      at: saved.at,
      complete:
        saved.complete &&
        runs.length === saved.runs.length &&
        runs.every(({ result }) => result !== 'unknown'),
      runs,
    };
  } catch {
    return null;
  }
}

interface JobEvidence {
  name?: unknown;
  conclusion?: unknown;
  steps?: unknown;
}

interface AttemptJobs {
  total_count?: unknown;
  jobs?: (JobEvidence | null)[];
}

// The Actions jobs API exposes display names and steps, not workflow job IDs
// or needs. Match the steps that propagate specific producers in ci.yml.
const paths = /^(?:Prepare CI placement|Classify changed paths)$/;
const checks = /^checks-(?:worker|program|real-stack|static|web)(?: \(\d+\))?$/;
const chromium = /^Local stack browser tests(?: \(shard \d+\))?$/;
const otherBrowsers = /^Local stack browser tests \((?:webkit|firefox) /;
const credentialFree = /^Credential-free browser suite$/;
// The project's browser report jobs (`product.browserReportJobs`).
const browserReports = BROWSER_REPORT_JOBS;

const propagatedSteps = new Map<string, ReadonlyMap<string, RegExp[]>>([
  ['checks', new Map([['Report the required checks', [paths, checks]]])],
  [
    'Local browser tests',
    new Map([
      ['Report the required browser check', [paths, credentialFree, chromium]],
    ]),
  ],
  [
    'criterion-coverage',
    new Map([
      ['Require a report from every shard', [chromium]],
      [
        'Require a report from every WebKit shard',
        [/^Local stack browser tests \(webkit /],
      ],
    ]),
  ],
  [
    'Full-run criterion coverage',
    new Map([
      [
        'Require a report from every shard',
        [chromium, otherBrowsers, credentialFree, ...browserReports],
      ],
    ]),
  ],
  [
    'CI result',
    new Map([
      [
        "Report the run's result",
        [
          paths,
          checks,
          chromium,
          otherBrowsers,
          credentialFree,
          ...browserReports,
          /^(?:checks|checks-fast|Local browser tests|Local stack state|criterion-coverage|Full-run criterion coverage|Merge visual baselines and diffs|draft: verify locally)$/,
        ],
      ],
    ]),
  ],
]);

/** Classify a cancelled CI attempt from its attempt-specific jobs response. */
export function classifyCancelledQueueAttempt(
  response: AttemptJobs | null,
): QueueResult {
  if (!Array.isArray(response?.jobs)) return 'unknown';
  const jobs = response.jobs;
  const incompleteJobs =
    jobs.length === 0 ||
    response.total_count !== jobs.length ||
    jobs.some(
      (job) =>
        typeof job?.name !== 'string' ||
        typeof job.conclusion !== 'string' ||
        !FINISHED.has(job.conclusion),
    );

  let incomplete = incompleteJobs;
  for (const job of jobs) {
    if (typeof job?.conclusion !== 'string' || !FAILED.has(job.conclusion))
      continue;
    if (typeof job.name !== 'string') {
      incomplete = true;
      continue;
    }
    const steps = propagatedSteps.get(job.name);
    if (!steps || job.conclusion !== 'failure') return 'failed';

    const jobSteps: (JobEvidence | null)[] = Array.isArray(job.steps)
      ? job.steps
      : [];
    if (
      jobSteps.some(
        (step) =>
          typeof step?.conclusion !== 'string' ||
          !FINISHED.has(step.conclusion),
      )
    )
      incomplete = true;
    const failedSteps = jobSteps.filter(
      (step): step is JobEvidence =>
        typeof step?.conclusion === 'string' && FAILED.has(step.conclusion),
    );
    if (!failedSteps.length) incomplete = true;
    for (const step of failedSteps) {
      if (typeof step.name !== 'string') {
        incomplete = true;
        continue;
      }
      const producers = steps.get(step.name);
      if (!producers || step.conclusion !== 'failure') return 'failed';
      const inputs = jobs.filter((input) =>
        producers.some(
          (pattern) =>
            typeof input?.name === 'string' && pattern.test(input.name),
        ),
      );
      if (inputs.some((input) => input?.conclusion === 'cancelled')) continue;
      if (
        incompleteJobs ||
        !inputs.length ||
        inputs.some((input) => FAILED.has(String(input?.conclusion)))
      ) {
        incomplete = true;
        continue;
      }
      return 'failed';
    }
  }
  return incomplete ? 'unknown' : 'cancelled';
}

function cancelledOutcome(
  run: Runner,
  id: number,
  attempt: number,
): QueueResult {
  try {
    return classifyCancelledQueueAttempt(
      json<AttemptJobs | null>(run, 'gh', [
        'api',
        `repos/${PRODUCT.repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`,
      ]),
    );
  } catch {
    return 'unknown';
  }
}

/** The queue draft rollup drops cancellations. Read the CI workflow outcomes. */
export const queueRuns: Collector = {
  name: 'queue-runs',
  collect({ paths, run, now }) {
    const previous = readQueueRuns(paths.root);
    if (previous && now.getTime() - Date.parse(previous.at) < REFRESH_MS)
      return { observations: [] };
    const skipped = rateProblem(run);
    if (skipped) return { skipped, observations: [] };

    const since = new Date(now.getTime() - RUN_WINDOW_MS).toISOString();
    const params = new URLSearchParams({
      actor: PRODUCT.mergeQueue.bot,
      event: 'pull_request',
      status: 'completed',
      created: `>=${since}`,
      per_page: '100',
    });
    const response = json<{
      total_count?: unknown;
      workflow_runs?: unknown;
    } | null>(run, 'gh', [
      'api',
      `repos/${PRODUCT.repo}/actions/workflows/${PRODUCT.workflows.ci}/runs?${params}`,
    ]);
    if (!Array.isArray(response?.workflow_runs))
      return {
        skipped: 'GitHub returned no usable queue CI run list',
        observations: [],
      };

    const runs: ({
      id?: unknown;
      run_attempt?: unknown;
      head_branch?: unknown;
      display_title?: unknown;
      updated_at?: unknown;
      conclusion?: unknown;
    } | null)[] = response.workflow_runs;
    let complete =
      Number.isSafeInteger(response.total_count) &&
      response.total_count === runs.length;
    const results: QueueRuns['runs'] = [];
    // Completed attempts keep their job conclusions across collector refreshes.
    const checked = new Map(
      previous?.runs.flatMap(({ checkedAttempt, result }) =>
        checkedAttempt && result !== 'unknown'
          ? [[checkedAttempt, result] as const]
          : [],
      ),
    );
    for (const row of runs) {
      if (typeof row?.head_branch !== 'string') {
        complete = false;
        continue;
      }
      if (!row.head_branch.startsWith(PRODUCT.mergeQueue.branchPrefix))
        continue;
      if (
        typeof row.updated_at !== 'string' ||
        typeof row.conclusion !== 'string'
      ) {
        complete = false;
        continue;
      }
      const at = Date.parse(row.updated_at);
      if (!Number.isFinite(at) || at > now.getTime()) {
        complete = false;
        continue;
      }
      // The run carries its draft's title, which names the members it checked.
      const named =
        typeof row.display_title === 'string'
          ? namedByTitle(row.display_title).length
          : 0;
      const members = named ? { checked: named } : {};
      if (FAILED.has(row.conclusion))
        results.push({ at: row.updated_at, result: 'failed', ...members });
      if (row.conclusion !== 'cancelled') continue;
      if (!validId(row.id) || !validId(row.run_attempt)) {
        complete = false;
        continue;
      }
      // The watcher cancels the workflow after a job fails. Inspect that exact
      // attempt so a later retry cannot change the result of this lookup.
      const checkedAttempt = `${row.id}/${row.run_attempt}`;
      const result =
        checked.get(checkedAttempt) ??
        cancelledOutcome(run, row.id, row.run_attempt);
      if (result === 'unknown') complete = false;
      results.push({ at: row.updated_at, result, checkedAttempt, ...members });
    }
    const cache: QueueRuns = {
      version: CACHE_VERSION,
      at: now.toISOString(),
      complete,
      runs: results,
    };
    ensureRoot(paths);
    writePrivate(cachePath(paths.root), JSON.stringify(cache));
    return { observations: [] };
  },
};
