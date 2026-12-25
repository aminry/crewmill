// Flag `queued` and `in_progress` workflow runs with an unassigned `queued` job
// waiting over an hour whose runs-on labels no online runner of the repository
// (or its owner) carries (issues 306, 10). Fits the shared GitHub API budget:
// two run-list calls per pass (`status=queued` and `status=in_progress`), each
// filtered server-side with `created<=now-1h` (and skipping runs whose latest
// attempt started within the hour), at most one runners read per repository
// (and owner when applicable) per pass only when a candidate job exceeds an
// hour, and per-run job reads cached for 30 minutes in `queued-runner-watch.json`
// (re-read on `queued` -> `in_progress` transitions or before alerting from an
// unconfirmed cached `in_progress` entry) capped at MAX_JOB_READS_PER_PASS
// uncached job reads per pass across both statuses.
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import { isId } from './release-ci.ts';
import type { Runner } from './runner.ts';
import { isRecord } from './watch-hook.ts';

export const QUEUED_NO_RUNNER_KIND = 'queued-no-runner';
export const QUEUED_THRESHOLD_MS = 60 * 60_000;
export const JOB_CACHE_MS = 30 * 60_000;

/** Cap uncached job reads per 2-minute pass so an outage never drains quota. */
export const MAX_JOB_READS_PER_PASS = 5;
const MAX_RUNNER_PAGES = 5;
const MAX_JOB_PAGES = 3;
const MAX_WORKFLOW_BYTES = 256 * 1024;
const MAX_DISPLAY_LABELS = 8;
const MAX_DISPLAY_LABEL_SETS = 3;

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_PATH = /^\.github\/workflows\/([A-Za-z0-9._-]{1,100}\.ya?ml)$/;
const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SAFE_REF_TOKEN = /^[A-Za-z0-9._/-]{1,80}$/;
const SAFE_WORKFLOW_NAME = /^[A-Za-z0-9 ._-]{1,80}$/;
const SAFE_EVENT = /^[a-z_]{1,40}$/;
const SAFE_SHA = /^[0-9a-f]{40}$/;
const SAFE_CONCURRENCY = /^(?!.*:\/\/)[A-Za-z0-9._:/<>-]{1,120}$/;

/**
 * Standard GitHub-hosted runner image labels. These runners never appear in
 * `/actions/runners`, which lists only self-hosted runners.
 */
const GITHUB_HOSTED_LABEL =
  /^(?:ubuntu-(?:latest|slim|20\.04|22\.04|24\.04|26\.04)(?:-arm)?|macos-(?:latest|13|14|15|16|26)(?:-intel|-large|-xlarge)?|windows-(?:latest|2019|2022|2025|11-arm))$/;

interface QueuedWorkflowRun {
  id: number;
  name?: unknown;
  path?: unknown;
  event?: unknown;
  status?: unknown;
  workflow_id?: unknown;
  run_attempt?: unknown;
  head_branch?: unknown;
  head_sha?: unknown;
  created_at?: unknown;
  run_started_at?: unknown;
  pull_requests?: unknown;
  repository?: {
    owner?: {
      type?: unknown;
    } | null;
  } | null;
}

interface QueuedJob {
  id: number;
  name?: unknown;
  status?: unknown;
  created_at?: unknown;
  runner_id?: unknown;
  runner_name?: unknown;
  labels?: unknown;
}

export interface CachedQueuedJob {
  id: number;
  name: string | null;
  createdAt: string | null;
  labels: string[];
}

type WatchRunStatus = 'queued' | 'in_progress';

interface CachedRunJobs {
  at: number;
  status?: WatchRunStatus;
  confirmedUnmatched?: boolean;
  jobs: CachedQueuedJob[];
}

type JobCache = Record<string, CachedRunJobs>;

interface RunnerRegistration {
  status?: unknown;
  labels?: unknown;
}

interface WorkflowDocument {
  concurrency?: unknown;
  jobs?: Record<string, { name?: unknown; concurrency?: unknown } | undefined>;
}

type ErrorKind = 'not_found' | 'forbidden' | 'transient';

type GhResult<T> = { ok: true; data: T } | { ok: false; kind: ErrorKind };

type RunnersRead =
  | { ok: true; runners: Set<string>[] }
  | { ok: false; kind: 'forbidden' | 'transient' };

export interface QueuedRunnerOptions {
  run: Runner;
  repo: string;
  now: Date;
  /** Trusted default-branch checkout (PRODUCT_DIR) for concurrency groups. */
  checkoutDir?: string;
  /** Project factory home for caching inspected queued-run jobs across ticks. */
  stateDir?: string;
}

export interface QueuedRunnerResult {
  lines: string[];
  /** True when a transient GitHub read failed so existing alerts are preserved. */
  incomplete: boolean;
}

function parseTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function classifyError(result: {
  code: number;
  stdout: string;
  stderr: string;
}): ErrorKind {
  // Rate-limit 403s are transient, never permanent permission refusals.
  if (/rate limit/i.test(result.stderr) || /rate limit/i.test(result.stdout))
    return 'transient';
  if (/HTTP 404\b/.test(result.stderr)) return 'not_found';
  if (/HTTP 403\b/.test(result.stderr)) return 'forbidden';
  try {
    const parsed = JSON.parse(result.stdout) as {
      status?: unknown;
      message?: unknown;
    };
    if (parsed?.status === '404' || parsed?.message === 'Not Found')
      return 'not_found';
    if (parsed?.status === '403') return 'forbidden';
  } catch {
    // Non-JSON error output is treated as transient.
  }
  return 'transient';
}

function ghJson<T>(run: Runner, path: string): GhResult<T> {
  const result = run('gh', ['api', path], { timeoutMs: 15_000 });
  if (result.code !== 0) return { ok: false, kind: classifyError(result) };
  try {
    return { ok: true, data: JSON.parse(result.stdout) as T };
  } catch {
    return { ok: false, kind: 'transient' };
  }
}

export function readPaged<Item>(
  run: Runner,
  endpoint: string,
  options: {
    baseQuery: string;
    field: string;
    maxPages: number;
    allowNotFound?: boolean;
  },
):
  { ok: true; items: Item[] } | { ok: false; kind: 'forbidden' | 'transient' } {
  const collected: Item[] = [];
  for (let page = 1; page <= options.maxPages; page++) {
    const query =
      page === 1 ? options.baseQuery : `${options.baseQuery}&page=${page}`;
    const response = ghJson<Record<string, unknown>>(
      run,
      `${endpoint}?${query}`,
    );
    if (!response.ok) {
      if (options.allowNotFound && response.kind === 'not_found' && page === 1)
        return { ok: true, items: [] };
      if (response.kind === 'forbidden' && page === 1)
        return { ok: false, kind: 'forbidden' };
      return { ok: false, kind: 'transient' };
    }
    const pageItems = response.data[options.field];
    if (!Array.isArray(pageItems)) return { ok: false, kind: 'transient' };
    collected.push(...(pageItems as Item[]));
    const totalCount = response.data.total_count;
    const total =
      totalCount === undefined
        ? pageItems.length < 100
          ? collected.length
          : null
        : typeof totalCount === 'number' &&
            Number.isSafeInteger(totalCount) &&
            totalCount >= 0
          ? totalCount
          : null;
    if (total === null) return { ok: false, kind: 'transient' };
    if (collected.length >= total || pageItems.length === 0) {
      return collected.length >= total
        ? { ok: true, items: collected }
        : { ok: false, kind: 'transient' };
    }
  }
  return { ok: false, kind: 'transient' };
}

function extractOnlineRunnerLabels(
  registrations: readonly RunnerRegistration[],
): Set<string>[] {
  const online: Set<string>[] = [];
  for (const registration of registrations) {
    if (!isRecord(registration) || registration.status !== 'online') continue;
    if (!Array.isArray(registration.labels)) continue;
    const labels = new Set<string>();
    for (const entry of registration.labels) {
      if (isRecord(entry) && typeof entry.name === 'string' && entry.name)
        labels.add(entry.name.toLowerCase());
    }
    online.push(labels);
  }
  return online;
}

/**
 * Read online self-hosted runners from a repository or organization endpoint.
 * Distinguishes a permanent HTTP 403 permission refusal from transient errors.
 */
function readOnlineRunners(
  run: Runner,
  endpoint: string,
  allowNotFound: boolean,
): RunnersRead {
  const paged = readPaged<RunnerRegistration>(run, endpoint, {
    baseQuery: 'per_page=100',
    field: 'runners',
    maxPages: MAX_RUNNER_PAGES,
    allowNotFound,
  });
  if (!paged.ok) return paged;
  return { ok: true, runners: extractOnlineRunnerLabels(paged.items) };
}

function normalizeQueuedJobs(jobs: readonly QueuedJob[]): CachedQueuedJob[] {
  const queued: CachedQueuedJob[] = [];
  for (const job of jobs) {
    if (
      !isRecord(job) ||
      job.status !== 'queued' ||
      !isId(job.id) ||
      job.runner_name ||
      isId(job.runner_id) ||
      !Array.isArray(job.labels)
    )
      continue;
    const labels = job.labels
      .filter((label): label is string => typeof label === 'string')
      .map((label) => label.trim())
      .filter((label) => label.length > 0);
    if (!labels.length) continue;
    queued.push({
      id: job.id,
      name: typeof job.name === 'string' ? job.name : null,
      createdAt: typeof job.created_at === 'string' ? job.created_at : null,
      labels,
    });
  }
  return queued;
}

export function readLatestJobs(
  run: Runner,
  repo: string,
  runId: number,
): CachedQueuedJob[] | null {
  const paged = readPaged<QueuedJob>(
    run,
    `repos/${repo}/actions/runs/${runId}/jobs`,
    {
      baseQuery: 'filter=latest&per_page=100',
      field: 'jobs',
      maxPages: MAX_JOB_PAGES,
    },
  );
  return paged.ok ? normalizeQueuedJobs(paged.items) : null;
}

const cacheFile = (stateDir: string) =>
  join(stateDir, 'queued-runner-watch.json');

function validCachedJob(value: unknown): value is CachedQueuedJob {
  return (
    isRecord(value) &&
    isId(value.id) &&
    (value.name === null || typeof value.name === 'string') &&
    (value.createdAt === null || typeof value.createdAt === 'string') &&
    Array.isArray(value.labels) &&
    value.labels.every((label) => typeof label === 'string' && label.length > 0)
  );
}

function readJobCache(stateDir: string | undefined): JobCache {
  if (!stateDir) return {};
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(cacheFile(stateDir), 'utf8'),
    );
    if (!isRecord(parsed)) return {};
    const valid: JobCache = {};
    for (const [key, entry] of Object.entries(parsed)) {
      if (
        !/^[1-9]\d*:[1-9]\d*$/.test(key) ||
        !isRecord(entry) ||
        typeof entry.at !== 'number' ||
        !Number.isFinite(entry.at) ||
        !Array.isArray(entry.jobs) ||
        !entry.jobs.every(validCachedJob)
      )
        continue;
      if (
        entry.status !== undefined &&
        entry.status !== 'queued' &&
        entry.status !== 'in_progress'
      )
        continue;
      if (
        entry.confirmedUnmatched !== undefined &&
        typeof entry.confirmedUnmatched !== 'boolean'
      )
        continue;
      valid[key] = {
        at: entry.at,
        ...(entry.status !== undefined ? { status: entry.status } : {}),
        ...(entry.confirmedUnmatched ? { confirmedUnmatched: true } : {}),
        jobs: entry.jobs,
      };
    }
    return valid;
  } catch {
    return {};
  }
}

function saveJobCache(stateDir: string | undefined, cache: JobCache): void {
  if (!stateDir) return;
  try {
    const file = cacheFile(stateDir);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // An unwritable cache never stops the watch pass.
  }
}

export function isGitHubHostedLabels(labels: readonly string[]): boolean {
  return (
    labels.length === 1 && GITHUB_HOSTED_LABEL.test(labels[0]!.toLowerCase())
  );
}

export function matchesOnlineRunner(
  required: readonly string[],
  onlineRunners: readonly ReadonlySet<string>[],
): boolean {
  const needed = required.map((label) => label.toLowerCase());
  return onlineRunners.some((runner) =>
    needed.every((label) => runner.has(label)),
  );
}

function workflowFileOf(path: unknown): string | null {
  if (typeof path !== 'string') return null;
  const match = WORKFLOW_PATH.exec(path);
  if (!match) return null;
  const file = match[1]!;
  return file.includes('..') ? null : file;
}

function workflowDisplayOf(run: QueuedWorkflowRun): string {
  const file = workflowFileOf(run.path);
  if (file) return file;
  if (isId(run.workflow_id)) return `workflow:${run.workflow_id}`;
  return 'unknown';
}

function readWorkflowDoc(
  checkoutDir: string,
  workflowFile: string,
  cache: Map<string, WorkflowDocument | null>,
): WorkflowDocument | null {
  if (cache.has(workflowFile)) return cache.get(workflowFile) ?? null;
  const workflowsRoot = resolve(checkoutDir, '.github', 'workflows');
  const filePath = resolve(workflowsRoot, workflowFile);
  if (!filePath.startsWith(workflowsRoot + sep)) {
    cache.set(workflowFile, null);
    return null;
  }
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size > MAX_WORKFLOW_BYTES) {
      cache.set(workflowFile, null);
      return null;
    }
    const parsed: unknown = parse(readFileSync(filePath, 'utf8'));
    const doc = isRecord(parsed) ? (parsed as WorkflowDocument) : null;
    cache.set(workflowFile, doc);
    return doc;
  } catch {
    cache.set(workflowFile, null);
    return null;
  }
}

function extractConcurrencyTemplate(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (isRecord(value) && typeof value.group === 'string') {
    const trimmed = value.group.trim();
    return trimmed || null;
  }
  return null;
}

function findJobConcurrency(
  doc: WorkflowDocument,
  jobName: string | null,
): string | null {
  if (!jobName || !isRecord(doc.jobs)) return null;
  for (const [key, job] of Object.entries(doc.jobs)) {
    if (!isRecord(job)) continue;
    const declaredName = typeof job.name === 'string' ? job.name : undefined;
    if (declaredName === jobName || key === jobName) {
      return extractConcurrencyTemplate(job.concurrency);
    }
  }
  for (const [key, job] of Object.entries(doc.jobs)) {
    if (!isRecord(job)) continue;
    if (jobName.startsWith(`${key} (`)) {
      return extractConcurrencyTemplate(job.concurrency);
    }
  }
  return null;
}

function firstPullRequestNumber(run: QueuedWorkflowRun): number | undefined {
  if (!Array.isArray(run.pull_requests)) return undefined;
  for (const item of run.pull_requests) {
    if (isRecord(item) && isId(item.number)) return item.number;
  }
  return undefined;
}

function resolveExpression(
  expr: string,
  repo: string,
  run: QueuedWorkflowRun,
  workflowFile: string,
): string {
  const event =
    typeof run.event === 'string' && SAFE_EVENT.test(run.event)
      ? run.event
      : undefined;
  const prNumber = firstPullRequestNumber(run);
  const isPullEvent =
    event === 'pull_request' || event === 'pull_request_target';
  const headBranch =
    typeof run.head_branch === 'string' && SAFE_REF_TOKEN.test(run.head_branch)
      ? run.head_branch
      : undefined;
  const workflowName =
    typeof run.name === 'string' && SAFE_WORKFLOW_NAME.test(run.name)
      ? run.name.trim().replace(/\s+/g, '-')
      : workflowFile;
  const headSha =
    typeof run.head_sha === 'string' && SAFE_SHA.test(run.head_sha)
      ? run.head_sha
      : undefined;
  const ref =
    isPullEvent && prNumber !== undefined
      ? `refs/pull/${prNumber}/merge`
      : headBranch
        ? `refs/heads/${headBranch}`
        : undefined;
  const refName =
    isPullEvent && prNumber !== undefined ? `${prNumber}/merge` : headBranch;

  const lookup = (term: string): string | undefined => {
    const literal = /^'([^']*)'$/.exec(term);
    if (literal) return literal[1]!;
    switch (term) {
      case 'github.workflow':
        return workflowName;
      case 'github.ref':
        return ref;
      case 'github.ref_name':
        return refName;
      case 'github.head_ref':
        return isPullEvent ? headBranch : '';
      case 'github.event.pull_request.number':
      case 'github.event.number':
        return prNumber !== undefined
          ? String(prNumber)
          : isPullEvent
            ? undefined
            : '';
      case 'github.run_id':
        return String(run.id);
      case 'github.sha':
        return headSha;
      case 'github.event_name':
        return event;
      case 'github.repository':
        return repo;
      default:
        if (
          term.startsWith('inputs.') &&
          event !== undefined &&
          event !== 'workflow_dispatch' &&
          event !== 'workflow_call'
        )
          return '';
        return undefined;
    }
  };

  for (const rawTerm of expr.split('||')) {
    const term = rawTerm.trim();
    if (!term) continue;
    const value = lookup(term);
    if (value === undefined) return '<dynamic>';
    if (value !== '') return value;
  }
  return '<dynamic>';
}

function resolveConcurrencyGroup(
  checkoutDir: string | undefined,
  repo: string,
  run: QueuedWorkflowRun,
  unmatchedJobs: readonly CachedQueuedJob[],
  cache: Map<string, WorkflowDocument | null>,
): string {
  const workflowFile = workflowFileOf(run.path);
  if (!checkoutDir || !workflowFile) return 'unknown';
  const doc = readWorkflowDoc(checkoutDir, workflowFile, cache);
  if (!doc) return 'unknown';
  let template: string | null = null;
  for (const job of unmatchedJobs) {
    template = findJobConcurrency(doc, job.name);
    if (template) break;
  }
  template ??= extractConcurrencyTemplate(doc.concurrency);
  if (!template) return 'none';
  const resolved = template
    .replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr: string) =>
      resolveExpression(expr, repo, run, workflowFile),
    )
    .trim()
    .replace(/\s+/g, '-');
  const clipped = resolved.slice(0, 120);
  return SAFE_CONCURRENCY.test(clipped) ? clipped : 'unknown';
}

function formatLabelSet(labels: readonly string[]): string {
  const safe = labels.map((label) =>
    SAFE_LABEL.test(label) ? label : 'invalid-label',
  );
  if (safe.length <= MAX_DISPLAY_LABELS) return safe.join(',');
  return `${safe.slice(0, MAX_DISPLAY_LABELS).join(',')},+${safe.length - MAX_DISPLAY_LABELS}`;
}

function formatUnmatchedLabels(
  labelSets: readonly (readonly string[])[],
): string {
  const unique = [...new Set(labelSets.map(formatLabelSet))];
  if (unique.length <= MAX_DISPLAY_LABEL_SETS) return unique.join(';');
  return `${unique.slice(0, MAX_DISPLAY_LABEL_SETS).join(';')};+${unique.length - MAX_DISPLAY_LABEL_SETS}`;
}

function runsEndpoint(repo: string, status: WatchRunStatus, now: Date): string {
  const cutoff = new Date(now.getTime() - QUEUED_THRESHOLD_MS)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');
  const query = new URLSearchParams({
    status,
    per_page: '100',
    created: `<=${cutoff}`,
  });
  return `repos/${repo}/actions/runs?${query}`;
}

export function queuedRunsEndpoint(repo: string, now: Date): string {
  return runsEndpoint(repo, 'queued', now);
}

export function inProgressRunsEndpoint(repo: string, now: Date): string {
  return runsEndpoint(repo, 'in_progress', now);
}

/**
 * Inspect `queued` and `in_progress` workflow runs of `repo` older than one
 * hour and report each run with an unassigned `queued` job waiting over an
 * hour whose `runs-on` labels no online repository or owner runner carries.
 */
export function queuedRunnerWatch({
  run,
  repo,
  now,
  checkoutDir,
  stateDir,
}: QueuedRunnerOptions): QueuedRunnerResult {
  if (!REPO_PATTERN.test(repo)) return { lines: [], incomplete: true };
  const owner = repo.split('/')[0]!;

  const queuedListed = ghJson<{
    total_count?: unknown;
    workflow_runs?: unknown;
  }>(run, queuedRunsEndpoint(repo, now));
  if (!queuedListed.ok || !Array.isArray(queuedListed.data.workflow_runs))
    return { lines: [], incomplete: true };

  const inProgressListed = ghJson<{
    total_count?: unknown;
    workflow_runs?: unknown;
  }>(run, inProgressRunsEndpoint(repo, now));
  if (
    !inProgressListed.ok ||
    !Array.isArray(inProgressListed.data.workflow_runs)
  )
    return { lines: [], incomplete: true };

  const truncatedRuns =
    (typeof queuedListed.data.total_count === 'number' &&
      queuedListed.data.workflow_runs.length < queuedListed.data.total_count) ||
    (typeof inProgressListed.data.total_count === 'number' &&
      inProgressListed.data.workflow_runs.length <
        inProgressListed.data.total_count);

  const nowMs = now.getTime();
  const staleById = new Map<
    number,
    {
      run: QueuedWorkflowRun;
      status: WatchRunStatus;
      queuedAt: number;
      key: string;
    }
  >();
  const collectRuns = (items: readonly unknown[], expected: WatchRunStatus) => {
    for (const item of items) {
      if (!isRecord(item) || !isId(item.id) || item.status !== expected)
        continue;
      const queuedAt =
        parseTime(item.run_started_at) ?? parseTime(item.created_at);
      if (queuedAt === null || nowMs - queuedAt <= QUEUED_THRESHOLD_MS) {
        staleById.delete(item.id);
        continue;
      }
      const attempt = isId(item.run_attempt) ? item.run_attempt : 1;
      staleById.set(item.id, {
        run: item as unknown as QueuedWorkflowRun,
        status: expected,
        queuedAt,
        key: `${item.id}:${attempt}`,
      });
    }
  };
  collectRuns(queuedListed.data.workflow_runs, 'queued');
  collectRuns(inProgressListed.data.workflow_runs, 'in_progress');
  const staleRuns = [...staleById.values()];

  const jobCache = readJobCache(stateDir);
  let cacheChanged = false;
  if (!truncatedRuns) {
    const activeKeys = new Set(staleRuns.map((entry) => entry.key));
    for (const key of Object.keys(jobCache)) {
      if (!activeKeys.has(key)) {
        delete jobCache[key];
        cacheChanged = true;
      }
    }
  }
  for (const [key, entry] of Object.entries(jobCache)) {
    if (entry.at > nowMs || nowMs - entry.at >= JOB_CACHE_MS) {
      delete jobCache[key];
      cacheChanged = true;
    }
  }

  if (!staleRuns.length) {
    if (cacheChanged) saveJobCache(stateDir, jobCache);
    return { lines: [], incomplete: truncatedRuns };
  }

  staleRuns.sort((a, b) => a.queuedAt - b.queuedAt);

  let incomplete = truncatedRuns;
  let repoRunners: RunnersRead | undefined;
  let ownerRunners: RunnersRead | undefined;
  let uncachedJobReads = 0;
  const workflowCache = new Map<string, WorkflowDocument | null>();
  const lines: string[] = [];

  const getRepoRunners = (): RunnersRead => {
    if (repoRunners === undefined) {
      repoRunners = readOnlineRunners(
        run,
        `repos/${repo}/actions/runners`,
        false,
      );
      if (!repoRunners.ok && repoRunners.kind === 'transient')
        incomplete = true;
    }
    return repoRunners;
  };

  const getOwnerRunners = (ownerType: unknown): RunnersRead => {
    if (ownerType === 'User') return { ok: true, runners: [] };
    if (ownerRunners === undefined) {
      ownerRunners = readOnlineRunners(
        run,
        `orgs/${owner}/actions/runners`,
        true,
      );
      if (!ownerRunners.ok && ownerRunners.kind === 'transient')
        incomplete = true;
    }
    return ownerRunners;
  };

  const evaluateRunJobs = (
    workflowRun: QueuedWorkflowRun,
    runStatus: WatchRunStatus,
    queuedAt: number,
    jobs: readonly CachedQueuedJob[],
  ) => {
    const unmatchedJobs: CachedQueuedJob[] = [];
    const unmatchedLabelSets: string[][] = [];
    let maxWaitMs = 0;
    let ownerRunnersUnreadable = false;
    let transientRunnerError = false;
    let repoRunnersForbidden = false;

    for (const job of jobs) {
      const jobQueuedAt =
        runStatus === 'in_progress'
          ? parseTime(job.createdAt)
          : (parseTime(job.createdAt) ?? queuedAt);
      if (jobQueuedAt === null) continue;
      const waitedMs = nowMs - jobQueuedAt;
      if (waitedMs <= QUEUED_THRESHOLD_MS) continue;
      if (!job.labels.length || isGitHubHostedLabels(job.labels)) continue;

      const repoOnline = getRepoRunners();
      if (!repoOnline.ok) {
        if (repoOnline.kind === 'forbidden') repoRunnersForbidden = true;
        else transientRunnerError = true;
        break;
      }
      if (matchesOnlineRunner(job.labels, repoOnline.runners)) continue;

      const ownerOnline = getOwnerRunners(workflowRun.repository?.owner?.type);
      if (!ownerOnline.ok) {
        if (ownerOnline.kind === 'transient') {
          transientRunnerError = true;
          continue;
        }
        ownerRunnersUnreadable = true;
      } else if (matchesOnlineRunner(job.labels, ownerOnline.runners)) {
        continue;
      }

      unmatchedJobs.push(job);
      unmatchedLabelSets.push(job.labels);
      if (waitedMs > maxWaitMs) maxWaitMs = waitedMs;
    }

    return {
      unmatchedJobs,
      unmatchedLabelSets,
      maxWaitMs,
      ownerRunnersUnreadable,
      transientRunnerError,
      repoRunnersForbidden,
    };
  };

  for (const {
    run: workflowRun,
    status: runStatus,
    queuedAt,
    key,
  } of staleRuns) {
    let jobs: CachedQueuedJob[];
    let fromCache = false;
    const cached = jobCache[key];
    const cacheUsable =
      cached !== undefined &&
      (cached.status ?? 'queued') === runStatus &&
      nowMs - cached.at < JOB_CACHE_MS &&
      cached.at <= nowMs;
    if (cacheUsable) {
      jobs = cached.jobs;
      fromCache = true;
    } else {
      if (uncachedJobReads >= MAX_JOB_READS_PER_PASS) {
        incomplete = true;
        continue;
      }
      uncachedJobReads++;
      const read = readLatestJobs(run, repo, workflowRun.id);
      if (!read) {
        incomplete = true;
        continue;
      }
      jobs = read;
      jobCache[key] = { at: nowMs, status: runStatus, jobs };
      cacheChanged = true;
    }

    let evaluation = evaluateRunJobs(workflowRun, runStatus, queuedAt, jobs);

    // Before alerting from a cached in_progress entry that was not already
    // confirmed unmatched (for example a job just crossed 1h, or a matching
    // runner came online and later went offline), re-read jobs once so an
    // already-started job never raises a false alert.
    if (
      fromCache &&
      runStatus === 'in_progress' &&
      !cached?.confirmedUnmatched &&
      (evaluation.unmatchedJobs.length > 0 || evaluation.repoRunnersForbidden)
    ) {
      if (uncachedJobReads >= MAX_JOB_READS_PER_PASS) {
        incomplete = true;
        continue;
      }
      uncachedJobReads++;
      const fresh = readLatestJobs(run, repo, workflowRun.id);
      if (!fresh) {
        incomplete = true;
        continue;
      }
      jobs = fresh;
      jobCache[key] = { at: nowMs, status: runStatus, jobs };
      cacheChanged = true;
      evaluation = evaluateRunJobs(workflowRun, runStatus, queuedAt, jobs);
    }

    if (evaluation.repoRunnersForbidden) {
      lines.push(
        `ACTION ${QUEUED_NO_RUNNER_KIND} repo:${repo} runners-unreadable 0 https://github.com/${repo}/actions`,
      );
      break;
    }
    if (evaluation.transientRunnerError && !evaluation.unmatchedJobs.length) {
      if (repoRunners && !repoRunners.ok && repoRunners.kind === 'transient')
        break;
      continue;
    }

    if (runStatus === 'in_progress') {
      const confirmed = evaluation.unmatchedJobs.length > 0;
      const entry = jobCache[key];
      if (entry && Boolean(entry.confirmedUnmatched) !== confirmed) {
        if (confirmed) entry.confirmedUnmatched = true;
        else delete entry.confirmedUnmatched;
        cacheChanged = true;
      }
    }

    if (!evaluation.unmatchedJobs.length) continue;

    const waitedMin = Math.floor(evaluation.maxWaitMs / 60_000);
    const workflow = workflowDisplayOf(workflowRun);
    const labelsText = formatUnmatchedLabels(evaluation.unmatchedLabelSets);
    const concurrency = resolveConcurrencyGroup(
      checkoutDir,
      repo,
      workflowRun,
      evaluation.unmatchedJobs,
      workflowCache,
    );
    const link = `https://github.com/${repo}/actions/runs/${workflowRun.id}`;
    const ownerNote = evaluation.ownerRunnersUnreadable
      ? ' owner-runners:unreadable'
      : '';
    lines.push(
      `ACTION ${QUEUED_NO_RUNNER_KIND} run:${workflowRun.id} unmatched ${waitedMin} repo:${repo} workflow:${workflow} labels:${labelsText} concurrency:${concurrency}${ownerNote} ${link}`,
    );
  }

  if (cacheChanged) saveJobCache(stateDir, jobCache);
  return { lines, incomplete };
}
