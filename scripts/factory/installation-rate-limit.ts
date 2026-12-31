// GitHub installation HTTP 403 API rate limit detection, burst alert grouping
// for Review gates runs, and bounded backoff retry tracking.
// Matches the fail-closed pattern in actions-budget.ts: any non-403 failure,
// mixed failure, multiple failed steps, unreadable/truncated log, or
// unavailable state leaves the normal per-run alert in place and refuses
// automatic retries.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNoVerdict, isRollUp } from './ci-jobs.ts';
import { jobLog } from './job-log.ts';
import { withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import type { Runner } from './runner.ts';

export const RATE_LIMIT_KIND = 'review-gates-rate-limit';
export const RATE_LIMIT_HINT =
  'GitHub Actions GITHUB_TOKEN hit the installation HTTP 403 rate limit across Review gates runs; per-run review-gates-red alerts are held until a subsequent Review gates run succeeds.';

/** Bounded read cap for job logs (logs over this limit fail closed). */
export const MAX_LOG_BYTES = 1024 * 1024;
/** Timeout for each bounded job log API read. */
export const LOG_TIMEOUT_MS = 20_000;
/** Maximum failed jobs inspected per run (matches actions-budget.ts). */
export const RATE_LIMIT_NOTE_READS = 40;

/** Bounded exponential backoff for installation HTTP 403 retries: 5m, 10m, 20m. */
export const RATE_LIMIT_BACKOFF_BASE_MS = 5 * 60_000;
export const RATE_LIMIT_BACKOFF_MAX_MS = 20 * 60_000;
/** Maximum automatic/403 retries per head before stopping. */
export const RATE_LIMIT_MAX_RETRIES = 3;

export function rateLimitBackoffMs(priorRetries: number): number {
  const step = Math.max(0, Math.floor(priorRetries));
  return Math.min(
    RATE_LIMIT_BACKOFF_BASE_MS * 2 ** step,
    RATE_LIMIT_BACKOFF_MAX_MS,
  );
}

export interface RateLimitJob {
  id: number;
  name: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  steps?: unknown[];
}

export interface RateLimitNote {
  annotation_level?: string;
  message?: string;
}

export interface ReviewGatesTarget {
  prNumber?: number;
  headSha?: string;
}

/**
 * `rate-limit`: every non-consequence failed job failed strictly because of a
 * GitHub installation API rate limit (HTTP 403). `mixed`: some failed job hit
 * installation HTTP 403 and another non-consequence job failed for another
 * reason. `none`: no failed job matched installation HTTP 403.
 */
export type RateLimitVerdict = 'rate-limit' | 'mixed' | 'none';

export interface RateLimitJudgement {
  verdict: RateLimitVerdict;
  /** Latest timestamp of a 403-failed job in this run, when GitHub gave one. */
  blockedAt?: string;
  /** Pull request / head reliably identified from the run's failed job logs. */
  target?: ReviewGatesTarget;
}

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
const EXIT_CODE_NOTE = /^Process completed with exit code \d+\.$/;
const COMMAND_EXIT_WRAPPER =
  /^(?:error:?\s*)?(?:(?:ELIFECYCLE|the)\s+)?(?:command|process|script|step|job|operation|action)\b.*\b(?:failed|exited|completed|finished)\b.*\b(?:exit )?(?:code|status)\s*:?\s*-?\d+/i;
const ANSI = /\p{Cc}\[[\d;]*m/gu;
const LOG_TIMESTAMP =
  /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?\s+/;

const HAS_HTTP_403 =
  /(?:\bHTTP(?:\/[\d.]+)?\s+403\b|\b403\s+Forbidden\b|"status"\s*:\s*"?403"?|\bstatus(?:Code)?\s*[:=]\s*403\b|\(403\))/i;
const NON_403_HTTP = /\bHTTP(?:\/[\d.]+)?\s+(?!403\b)[1-5]\d{2}\b/i;
const USER_RATE_LIMIT = /\b(?:for user(?:\s+ID\s+\d+)?|user rate limit)\b/i;
const PRIMARY_INSTALLATION_LIMIT =
  /\bAPI rate limit exceeded for installation(?:\s+ID\s+\d+)?\b/i;
// review-gates-check.ts truncates gh stderr to 160 chars, cutting off "(HTTP 403)"
// on GitHub's full secondary rate-limit sentence.
const REVIEW_GATES_SECONDARY_LIMIT =
  /^review-gates-check:\s+\S+:\s+gh:\s+You have exceeded a secondary rate limit\./i;
const SECONDARY_OR_API_LIMIT =
  /\b(?:you have exceeded a secondary rate limit|secondary rate limit|API rate limit exceeded|installation\b[^.\r\n]{0,60}\brate[- ]limit|rate[- ]limit\b[^.\r\n]{0,60}\binstallation)\b/i;

/** Log lines that prove a genuine test, lint, typecheck, or build failure. */
const REAL_FAILURE_PATTERNS: readonly RegExp[] = [
  /^FAIL\s+\S/,
  /^\s*(?:Test Files|Tests)\s+[1-9]\d*\s+failed\b/,
  /^Tests:\s+[1-9]\d*\s+failed\b/,
  /^\s*[1-9]\d*\s+failed\b/,
  /^FAILED\s+\S/,
  /^=+\s+[1-9]\d*\s+failed\b/,
  /^---\s+FAIL:\s+\S/,
  /^not ok(?:\s+\d+\b|\s+-\s)/,
  /^\s*[×✕✗✖]\s/,
  /\bAssertionError\b/,
  /\berror TS\d{4,5}:/,
  /^\s*\d+:\d+\s+error\s+/,
  /\bCode style issues found\b/i,
];

/** Lines that look like test diffs or stack traces rather than live API errors. */
const TEST_DIFF_OR_TRACE =
  /^\s*(?:Expected|Received|[-+]\s|expect\(|at\s+\S+:\d+)/;

/** Trailing JSON/HTTP metadata or group markers that can follow the rate-limit line before exit. */
const TRAILING_METADATA =
  /^(?:##\[(?:endgroup|debug)\]|[\s{}[\],]+$|"documentation_url"\s*:|"status"\s*:\s*"?403"?\s*,?$|status(?:Code)?\s*[:=]\s*403\b)/i;

const cleanLine = (line: string) =>
  line.slice(0, 2048).replace(ANSI, '').trim().replace(LOG_TIMESTAMP, '');

/**
 * Whether a single error line or annotation strictly names a GitHub
 * installation API rate limit (HTTP 403). Rejects user-ID rate limits and
 * non-403 HTTP errors.
 */
export function isInstallationRateLimitText(text: string): boolean {
  const clean = cleanLine(text);
  if (!clean) return false;
  if (USER_RATE_LIMIT.test(clean)) return false;
  if (NON_403_HTTP.test(clean) && !HAS_HTTP_403.test(clean)) return false;
  return (
    PRIMARY_INSTALLATION_LIMIT.test(clean) ||
    REVIEW_GATES_SECONDARY_LIMIT.test(clean) ||
    (SECONDARY_OR_API_LIMIT.test(clean) && HAS_HTTP_403.test(clean))
  );
}

/**
 * Whether a bounded job log shows strictly a GitHub installation HTTP 403 rate
 * limit. Requires positive evidence: the rate-limit error must be the failing
 * step's own error (either the sole `##[error]` line or the last substantive
 * output line immediately before the sole `##[error]` exit error), with no
 * oversized/cut log and no conflicting failure diagnostics anywhere in the log.
 */
export function isStrictInstallationRateLimitLog(log: string): boolean {
  if (!log || log.length > MAX_LOG_BYTES) return false;
  const lines = log.split(/\r?\n/).map(cleanLine);

  const hasAdjacent403 = (index: number): boolean => {
    const start = Math.max(0, index - 5);
    const end = Math.min(lines.length - 1, index + 5);
    for (let i = start; i <= end; i++) {
      if (TEST_DIFF_OR_TRACE.test(lines[i]!)) continue;
      if (HAS_HTTP_403.test(lines[i]!)) return true;
    }
    return false;
  };

  const isRateLimitLine = (index: number, body: string): boolean => {
    if (!body || TEST_DIFF_OR_TRACE.test(body)) return false;
    if (isInstallationRateLimitText(body)) return true;
    return (
      SECONDARY_OR_API_LIMIT.test(body) &&
      !USER_RATE_LIMIT.test(body) &&
      !NON_403_HTTP.test(body) &&
      hasAdjacent403(index)
    );
  };

  const exitErrorIndices: number[] = [];
  const directRateLimitErrorIndices: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) continue;
    const isErrorAnnotation = line.startsWith('##[error]');
    const body = isErrorAnnotation
      ? line.slice('##[error]'.length).trim()
      : line;

    // Disqualify any real test, lint, typecheck, or style failure anywhere in the log.
    if (REAL_FAILURE_PATTERNS.some((pattern) => pattern.test(body)))
      return false;

    // A review-gates script error that is not an installation 403 rate limit is
    // a genuine failure (e.g. invalid args, base moved, non-403 HTTP error).
    if (
      /^review-gates-(?:check|publish):\s/i.test(body) &&
      !isInstallationRateLimitText(body)
    )
      return false;

    if (!isErrorAnnotation) continue;
    if (!body) return false;
    if (isRateLimitLine(i, body)) {
      directRateLimitErrorIndices.push(i);
    } else if (EXIT_CODE_NOTE.test(body) || COMMAND_EXIT_WRAPPER.test(body)) {
      exitErrorIndices.push(i);
    } else {
      // Any other ##[error] line disqualifies the job (fail-closed).
      return false;
    }
  }

  // Must have a failing-step ##[error] anchor; more than one exit error means
  // multiple steps failed.
  if (exitErrorIndices.length > 1) return false;
  if (exitErrorIndices.length === 0 && directRateLimitErrorIndices.length === 0)
    return false;

  // Case 1: Action emitted ##[error] with the rate-limit text directly and no
  // shell exit-code error occurred.
  if (exitErrorIndices.length === 0) return true;

  // Case 2: Standard run step exited with ##[error]Process completed with exit
  // code N (including when an earlier step also emitted a ##[error] rate
  // limit). Positive evidence: the last substantive output line immediately
  // before the exit error must itself be the installation HTTP 403 rate-limit
  // error.
  const exitIndex = exitErrorIndices[0]!;
  if (directRateLimitErrorIndices.some((idx) => idx > exitIndex)) return false;
  for (let i = exitIndex - 1; i >= 0; i--) {
    const raw = lines[i]!;
    if (!raw) continue;
    const line = raw.startsWith('##[error]')
      ? raw.slice('##[error]'.length).trim()
      : raw;
    if (
      !line ||
      TRAILING_METADATA.test(line) ||
      COMMAND_EXIT_WRAPPER.test(line) ||
      EXIT_CODE_NOTE.test(line)
    )
      continue;
    return isRateLimitLine(i, line);
  }
  return false;
}

/**
 * Extract the pull request number and/or head SHA reliably identified by a
 * Review gates job log (or annotation). Returns an empty object when none can
 * be identified or when conflicting IDs appear (fail-closed).
 */
export function extractReviewGatesTarget(text: string): ReviewGatesTarget {
  const prs = new Set<number>();
  const shas = new Set<string>();
  const addPr = (raw: string | undefined) => {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) prs.add(n);
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = cleanLine(rawLine);
    if (!line) continue;
    const body = line.startsWith('##[error]')
      ? line.slice('##[error]'.length).trim()
      : line;
    const envPr = /^(?:PR|NUMBER):\s+([1-9]\d{0,8})$/.exec(body);
    if (envPr) addPr(envPr[1]);
    const checkPr =
      /^review-gates-check:\s+(?:pulls|issues)\/([1-9]\d{0,8})(?:\/|:)/.exec(
        body,
      );
    if (checkPr) addPr(checkPr[1]);
    const publishPr =
      /^review-gates-publish:.*\bpull request ([1-9]\d{0,8})\b/.exec(body);
    if (publishPr) addPr(publishPr[1]);
    const envSha = /^(?:HEAD_SHA|HEAD):\s+([0-9a-f]{40})$/.exec(body);
    if (envSha) shas.add(envSha[1]!);
  }
  if (prs.size > 1 || shas.size > 1) return {};
  const [prNumber] = prs;
  const [headSha] = shas;
  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
  };
}

function mergeTargets(
  targets: readonly ReviewGatesTarget[],
): ReviewGatesTarget | undefined {
  const prs = new Set<number>();
  const shas = new Set<string>();
  for (const target of targets) {
    if (target.prNumber !== undefined) prs.add(target.prNumber);
    if (target.headSha !== undefined) shas.add(target.headSha);
  }
  if (prs.size > 1 || shas.size > 1) return undefined;
  const [prNumber] = prs;
  const [headSha] = shas;
  if (prNumber === undefined && headSha === undefined) return undefined;
  return {
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
  };
}

/** Whether a Review gates run's extracted target reliably matches `(pr, head)`. */
export function reviewGatesTargetMatches(
  target: ReviewGatesTarget | undefined,
  pr: number,
  head: string,
): boolean {
  if (!target) return false;
  if (target.prNumber !== undefined) {
    if (target.prNumber !== pr) return false;
    return target.headSha === undefined || target.headSha === head;
  }
  if (target.headSha !== undefined) return target.headSha === head;
  return false;
}

const after = (time: unknown, than: string | undefined): boolean =>
  typeof time === 'string' &&
  Number.isFinite(Date.parse(time)) &&
  (than === undefined || Date.parse(time) > Date.parse(than));

export const failedRateLimitJobs = (jobs: readonly RateLimitJob[]) =>
  jobs.filter(
    (job) =>
      FAILED.has(job.conclusion ?? '') &&
      typeof job.name === 'string' &&
      !isNoVerdict(job.name),
  );

function hasExactlyOneFailedStep(job: RateLimitJob): boolean {
  if (!Array.isArray(job.steps)) return false;
  let failed = 0;
  for (const step of job.steps) {
    if (
      step !== null &&
      typeof step === 'object' &&
      FAILED.has(String((step as { conclusion?: unknown }).conclusion ?? ''))
    )
      failed++;
  }
  return failed === 1;
}

/**
 * Pure fail-closed judgement of a run from its latest jobs, failure
 * annotations, and bounded job logs. Returns null when jobs exceed the read
 * limit or any required annotation or log read is unavailable.
 */
export function judgeInstallationRateLimitJobs(
  jobs: readonly RateLimitJob[],
  notesOf: (job: RateLimitJob) => RateLimitNote[] | null,
  logOf: (job: RateLimitJob) => string | null,
  consequence: (name: string) => boolean = isRollUp,
): RateLimitJudgement | null {
  const failed = failedRateLimitJobs(jobs);
  if (failed.length > RATE_LIMIT_NOTE_READS) return null;
  let matched = 0;
  let other = 0;
  let blockedAt: string | undefined;
  const targets: ReviewGatesTarget[] = [];

  const recordBlockedAt = (job: RateLimitJob) => {
    const time = Date.parse(job.completed_at ?? job.started_at ?? '');
    if (!Number.isFinite(time)) return;
    const iso = new Date(time).toISOString();
    if (after(iso, blockedAt)) blockedAt = iso;
  };

  for (const job of failed) {
    const notes = notesOf(job);
    if (!notes) return null;
    const errors = notes
      .filter((note) => note.annotation_level === 'failure')
      .map((note) => (typeof note.message === 'string' ? note.message : ''));

    for (const message of errors) {
      const target = extractReviewGatesTarget(message);
      if (target.prNumber !== undefined || target.headSha !== undefined)
        targets.push(target);
    }

    const allAllowedNotes = errors.every(
      (message) =>
        isInstallationRateLimitText(message) || EXIT_CODE_NOTE.test(message),
    );
    if (!allAllowedNotes) {
      if (!consequence(job.name)) other++;
      continue;
    }

    // Consequence / roll-up jobs with only a generic exit-code annotation do
    // not count as independent failures when another job failed on 403.
    if (consequence(job.name) && !errors.some(isInstallationRateLimitText))
      continue;

    // Require exactly one failed step on every non-consequence job so a failed
    // test step followed by a rate-limited always() step never counts as 403.
    if (!hasExactlyOneFailedStep(job)) {
      other++;
      continue;
    }

    // Only trust annotations without reading the log when every failure
    // annotation is directly an installation 403 error (no exit-code wrapper
    // from another step or shell command).
    if (errors.length > 0 && errors.every(isInstallationRateLimitText)) {
      matched++;
      recordBlockedAt(job);
      continue;
    }

    // Inspect the bounded job log fail-closed.
    const log = logOf(job);
    if (log === null) return null;
    const logTarget = extractReviewGatesTarget(log);
    if (logTarget.prNumber !== undefined || logTarget.headSha !== undefined)
      targets.push(logTarget);
    if (isStrictInstallationRateLimitLog(log)) {
      matched++;
      recordBlockedAt(job);
    } else {
      other++;
    }
  }

  const target = mergeTargets(targets);
  return {
    verdict: !matched ? 'none' : other ? 'mixed' : 'rate-limit',
    ...(blockedAt ? { blockedAt } : {}),
    ...(target ? { target } : {}),
  };
}

/** Latest jobs of a run (up to 3 pages); null when unreadable. */
function fetchRunJobs(
  run: Runner,
  repo: string,
  id: number,
): RateLimitJob[] | null {
  const all: RateLimitJob[] = [];
  for (let page = 1; page <= 3; page++) {
    const answer = run(
      'gh',
      [
        'api',
        `repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100&page=${page}`,
      ],
      { timeoutMs: 20_000 },
    );
    if (answer.code !== 0) return null;
    try {
      const value = JSON.parse(answer.stdout) as {
        jobs?: unknown;
        total_count?: unknown;
      };
      if (!Array.isArray(value.jobs) || typeof value.total_count !== 'number')
        return null;
      all.push(...(value.jobs as RateLimitJob[]));
      if (all.length >= value.total_count || !value.jobs.length) return all;
    } catch {
      return null;
    }
  }
  return null;
}

/** Job annotations; null when unreadable. */
function fetchJobNotes(
  run: Runner,
  repo: string,
  job: number,
): RateLimitNote[] | null {
  if (!Number.isSafeInteger(job) || job <= 0) return null;
  const answer = run(
    'gh',
    ['api', `repos/${repo}/check-runs/${job}/annotations?per_page=100`],
    { timeoutMs: 20_000 },
  );
  if (answer.code !== 0) return null;
  try {
    const value: unknown = JSON.parse(answer.stdout);
    return Array.isArray(value) ? (value as RateLimitNote[]) : null;
  } catch {
    return null;
  }
}

/** Bounded job log with explicit timeout; null when unreadable, oversized, or truncated. */
function fetchJobLog(run: Runner, repo: string, job: number): string | null {
  if (!Number.isSafeInteger(job) || job <= 0) return null;
  const answer = jobLog(run, repo, job, MAX_LOG_BYTES, LOG_TIMEOUT_MS);
  if (
    answer.code !== 0 ||
    answer.truncated ||
    answer.stdout.length > MAX_LOG_BYTES
  )
    return null;
  return answer.stdout;
}

/** Judge one workflow run directly from GitHub (uncached, fail-closed). */
export function judgeInstallationRateLimitRun(
  run: Runner,
  repo: string,
  id: number,
  consequence: (name: string) => boolean = isRollUp,
): RateLimitJudgement | null {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const jobs = fetchRunJobs(run, repo, id);
  if (!jobs) return null;
  return judgeInstallationRateLimitJobs(
    jobs,
    (job) => fetchJobNotes(run, repo, job.id),
    (job) => fetchJobLog(run, repo, job.id),
    consequence,
  );
}

// Persistent burst grouping state for review-gates-red alerts.

const JUDGED_MS = 30 * 60_000;
const KEPT_MS = 7 * 24 * 3_600_000;
const RECOVERY_MS = 5 * 60_000;
const HELD_KEPT = 200;

export interface RateLimitBurst {
  since: string;
  /** Latest timestamp of a 403-failed Review gates run in this burst. */
  lastBlockedAt: string;
  /** Latest 403-failed Review gates run ID seen in this burst. */
  lastRunId?: number;
  /** Held alert keys (`review-gates-red run:<id>`), newest last. */
  held: string[];
  count: number;
  checked?: number;
}

interface JudgedEntry extends RateLimitJudgement {
  at: number;
  jobs: number[];
  /** Whether target extraction from logs has already been attempted. */
  targetChecked?: boolean;
}

export interface RateLimitState {
  runs: Record<string, JudgedEntry>;
  burst?: RateLimitBurst;
  /** When the previous burst cleared: earlier blocks do not reopen it. */
  recovered?: string;
}

const burstStateFile = (root: string) =>
  join(root, 'review-gates-rate-limit.json');
const burstLockFile = (root: string) =>
  join(root, 'review-gates-rate-limit.lock');

export function readRateLimitBurst(root: string): RateLimitState {
  try {
    const value = JSON.parse(
      readFileSync(burstStateFile(root), 'utf8'),
    ) as RateLimitState;
    if (value && typeof value.runs === 'object' && value.runs) return value;
  } catch {
    // Missing or unreadable: start fresh.
  }
  return { runs: {} };
}

function saveRateLimitBurst(root: string, state: RateLimitState) {
  const file = burstStateFile(root);
  writeFileSync(file + '.new', JSON.stringify(state), { mode: 0o600 });
  renameSync(file + '.new', file);
}

const judgedOf = ({
  verdict,
  blockedAt,
  target,
}: JudgedEntry): RateLimitJudgement => ({
  verdict,
  ...(blockedAt ? { blockedAt } : {}),
  ...(target ? { target } : {}),
});

const isFreshJudgedEntry = (
  kept: JudgedEntry,
  at: number,
  requireTarget: boolean,
): boolean =>
  at - kept.at < JUDGED_MS &&
  at >= kept.at &&
  (!requireTarget || kept.target !== undefined || kept.targetChecked === true);

/**
 * Read a still-fresh cached judgement for one Review gates run without calling
 * GitHub. Returns undefined on a cache miss, expiry, or missing target check.
 */
export function cachedReviewGatesRateLimit(
  deps: Pick<RateLimitDeps, 'paths' | 'now'>,
  id: number,
  options: { requireTarget?: boolean } = {},
): RateLimitJudgement | undefined {
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  const at = deps.now.getTime();
  const kept = readRateLimitBurst(deps.paths.root).runs[String(id)];
  return kept && isFreshJudgedEntry(kept, at, options.requireTarget ?? false)
    ? judgedOf(kept)
    : undefined;
}

const isFreshBlock = (
  state: RateLimitState,
  judgement: RateLimitJudgement,
): boolean =>
  judgement.verdict === 'rate-limit' &&
  (judgement.blockedAt
    ? after(judgement.blockedAt, state.recovered)
    : state.recovered === undefined);

function observeBurst(
  state: RateLimitState,
  judgement: RateLimitJudgement,
  now: Date,
  runId: number,
) {
  if (!isFreshBlock(state, judgement)) return;
  const blockedAt = judgement.blockedAt ?? now.toISOString();
  const burst = (state.burst ??= {
    since: now.toISOString(),
    lastBlockedAt: blockedAt,
    held: [],
    count: 0,
  });
  if (after(blockedAt, burst.lastBlockedAt)) {
    burst.lastBlockedAt = blockedAt;
    burst.lastRunId = runId;
  } else if (burst.lastRunId === undefined) {
    burst.lastRunId = runId;
  }
}

export interface RateLimitDeps {
  paths: Paths;
  run: Runner;
  repo: string;
  workflow: string;
  now: Date;
  out?: (line: string) => void;
}

function guarded<T>(deps: RateLimitDeps, fallback: T, body: () => T): T {
  try {
    return body();
  } catch (error) {
    deps.out?.(
      `Review gates rate-limit state unavailable: ${String(error).split('\n')[0]}`,
    );
    return fallback;
  }
}

/**
 * Cached judgement of one Review gates run. GitHub reads run outside the state
 * lock; a lock or storage error returns null so the per-run alert goes out.
 * When `requireTarget` is true, also reads failed job logs if needed to tie the
 * run reliably to its pull request number or head SHA.
 */
export function judgeReviewGatesRateLimit(
  deps: RateLimitDeps,
  id: number,
  options: { observe?: boolean; requireTarget?: boolean } = {},
): RateLimitJudgement | null {
  const { observe = true, requireTarget = false } = options;
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return guarded(deps, null, () => {
    ensureRoot(deps.paths);
    const lock = burstLockFile(deps.paths.root);
    const at = deps.now.getTime();
    const kept = withLock(
      lock,
      () => readRateLimitBurst(deps.paths.root).runs[String(id)],
    );
    if (kept && isFreshJudgedEntry(kept, at, requireTarget)) {
      if (observe && kept.verdict === 'rate-limit') {
        withLock(lock, () => {
          const state = readRateLimitBurst(deps.paths.root);
          observeBurst(state, judgedOf(kept), deps.now, id);
          saveRateLimitBurst(deps.paths.root, state);
        });
      }
      return judgedOf(kept);
    }

    const jobs = fetchRunJobs(deps.run, deps.repo, id);
    if (!jobs) return null;
    const failed = failedRateLimitJobs(jobs)
      .map((job) => job.id)
      .sort((a, b) => a - b);
    const same =
      kept &&
      Array.isArray(kept.jobs) &&
      kept.jobs.length === failed.length &&
      kept.jobs.every((job, index) => job === failed[index]);
    const judgement = same
      ? judgedOf(kept)
      : judgeInstallationRateLimitJobs(
          jobs,
          (job) => fetchJobNotes(deps.run, deps.repo, job.id),
          (job) => fetchJobLog(deps.run, deps.repo, job.id),
        );
    if (!judgement) return null;

    let target = judgement.target;
    let targetChecked = target !== undefined;
    if (requireTarget && !target && failed.length > 0 && failed.length <= 5) {
      const extracted: ReviewGatesTarget[] = [];
      let allReadable = true;
      for (const jobId of failed) {
        const log = fetchJobLog(deps.run, deps.repo, jobId);
        if (log === null) {
          allReadable = false;
          continue;
        }
        const found = extractReviewGatesTarget(log);
        if (found.prNumber !== undefined || found.headSha !== undefined)
          extracted.push(found);
      }
      target = mergeTargets(extracted);
      targetChecked = allReadable || target !== undefined;
    }
    const finalJudgement: RateLimitJudgement = {
      verdict: judgement.verdict,
      ...(judgement.blockedAt ? { blockedAt: judgement.blockedAt } : {}),
      ...(target ? { target } : {}),
    };

    withLock(lock, () => {
      const state = readRateLimitBurst(deps.paths.root);
      state.runs[String(id)] = {
        ...finalJudgement,
        at,
        jobs: failed,
        ...(targetChecked ? { targetChecked: true } : {}),
      };
      if (observe) observeBurst(state, finalJudgement, deps.now, id);
      saveRateLimitBurst(deps.paths.root, state);
    });
    return finalJudgement;
  });
}

/** Count one held review-gates-red alert in the open burst, once per run ID. */
export function countHeldRateLimit(
  deps: RateLimitDeps,
  key: string,
  judgement: RateLimitJudgement,
): boolean {
  return guarded(deps, false, () => {
    ensureRoot(deps.paths);
    withLock(burstLockFile(deps.paths.root), () => {
      const state = readRateLimitBurst(deps.paths.root);
      const burst = state.burst;
      if (!burst || !isFreshBlock(state, judgement) || burst.held.includes(key))
        return;
      burst.held = [...burst.held, key].slice(-HELD_KEPT);
      burst.count++;
      deps.out?.(`held in the Review gates HTTP 403 rate-limit burst: ${key}`);
      saveRateLimitBurst(deps.paths.root, state);
    });
    return true;
  });
}

/** Hold a review-gates-red alert when its run failed strictly on HTTP 403. */
export function holdReviewGatesRateLimit(
  deps: RateLimitDeps,
  id: number,
): boolean {
  const judgement = judgeReviewGatesRateLimit(deps, id);
  return (
    judgement?.verdict === 'rate-limit' &&
    countHeldRateLimit(deps, `review-gates-red run:${id}`, judgement)
  );
}

const REVIEW_GATES_LINE = /^ACTION review-gates-red run:([1-9]\d{0,15}) /;

/**
 * Filter out per-run review-gates-red lines whose run failed strictly on
 * GitHub installation HTTP 403 rate limit.
 */
export function holdRateLimitAlerts<Evidence extends { reviewGates: string[] }>(
  evidence: Evidence,
  hold: (id: number) => boolean,
): Evidence {
  return {
    ...evidence,
    reviewGates: evidence.reviewGates.filter((line) => {
      const match = REVIEW_GATES_LINE.exec(line);
      if (!match) return true;
      return !hold(Number(match[1]));
    }),
  };
}

interface WorkflowRunSummary {
  id?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  status?: unknown;
  conclusion?: unknown;
}

/**
 * Whether a subsequent Review gates workflow run has succeeded after the last
 * installation HTTP 403 failure. Null when GitHub does not answer.
 */
function reviewGatesRecovered(
  deps: RateLimitDeps,
  burst: RateLimitBurst,
): boolean | null {
  const answer = deps.run(
    'gh',
    [
      'api',
      `repos/${deps.repo}/actions/workflows/${encodeURIComponent(deps.workflow)}/runs?per_page=10&status=success`,
    ],
    { timeoutMs: 20_000 },
  );
  if (answer.code !== 0) return null;
  let runs: WorkflowRunSummary[];
  try {
    const parsed = JSON.parse(answer.stdout) as {
      workflow_runs?: unknown;
    };
    if (!Array.isArray(parsed.workflow_runs)) return null;
    runs = parsed.workflow_runs as WorkflowRunSummary[];
  } catch {
    return null;
  }
  return runs.some((item) => {
    if (
      typeof item.id !== 'number' ||
      !Number.isSafeInteger(item.id) ||
      item.id <= 0
    )
      return false;
    if (burst.lastRunId !== undefined && item.id === burst.lastRunId)
      return false;
    if (item.status !== undefined && item.status !== 'completed') return false;
    if (item.conclusion !== 'success') return false;
    return (
      after(item.created_at, burst.lastBlockedAt) ||
      (burst.lastRunId !== undefined &&
        item.id > burst.lastRunId &&
        after(item.updated_at, burst.lastBlockedAt))
    );
  });
}

/**
 * The grouped alert line for the lead while an installation HTTP 403 burst is
 * open, clearing once a subsequent Review gates run succeeds.
 */
export function rateLimitIncidentLines(deps: RateLimitDeps): string[] {
  if (!existsSync(burstStateFile(deps.paths.root))) return [];
  return guarded(deps, [], () => {
    const lock = burstLockFile(deps.paths.root);
    const at = deps.now.getTime();
    const due = withLock(lock, () => {
      const state = readRateLimitBurst(deps.paths.root);
      state.runs = Object.fromEntries(
        Object.entries(state.runs).filter(([, kept]) => at - kept.at < KEPT_MS),
      );
      const burst = state.burst;
      const check = !!burst && at - (burst.checked ?? 0) >= RECOVERY_MS;
      if (check) burst.checked = at;
      saveRateLimitBurst(deps.paths.root, state);
      return check ? structuredClone(burst!) : null;
    });
    const ended = due && reviewGatesRecovered(deps, due) === true;
    return withLock(lock, () => {
      const state = readRateLimitBurst(deps.paths.root);
      const burst = state.burst;
      const same =
        burst &&
        due &&
        burst.since === due.since &&
        burst.lastBlockedAt === due.lastBlockedAt;
      if (ended && same) {
        state.recovered = deps.now.toISOString();
        delete state.burst;
        saveRateLimitBurst(deps.paths.root, state);
        deps.out?.(
          `The Review gates HTTP 403 rate-limit burst ended: ${burst.count} alerts were held since ${burst.since}.`,
        );
      }
      const open = state.burst;
      if (!open || open.count <= 0) return [];
      const noun = open.count === 1 ? 'alert' : 'alerts';
      return [
        `ACTION ${RATE_LIMIT_KIND} github:installation-403 open ${open.count} review-gates-red ${noun} held since ${open.since}, cause installation-http-403-rate-limit`,
      ];
    });
  });
}

// Shared per-head retry tracking for installation HTTP 403 backoff and cap.

const RETRY_SHA = /^[0-9a-f]{40}$/;

export interface RateLimitRetryEntry {
  head: string;
  count: number;
  lastAt: string;
  lastRunId?: number;
}

type RetryBook = Record<string, RateLimitRetryEntry>;

const retryStateFile = (root: string) => join(root, 'rate-limit-retries.json');
const retryLockFile = (root: string) => join(root, 'rate-limit-retries.lock');

function readRetryBook(root: string): { book: RetryBook; unreadable: boolean } {
  let rawText: string;
  try {
    rawText = readFileSync(retryStateFile(root), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { book: {}, unreadable: false }
      : { book: {}, unreadable: true };
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return { book: {}, unreadable: true };
    const book: RetryBook = {};
    for (const [key, raw] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return { book: {}, unreadable: true };
      const entry = raw as Partial<RateLimitRetryEntry>;
      if (
        typeof entry.head === 'string' &&
        RETRY_SHA.test(entry.head) &&
        typeof entry.count === 'number' &&
        Number.isSafeInteger(entry.count) &&
        entry.count >= 0 &&
        typeof entry.lastAt === 'string' &&
        Number.isFinite(Date.parse(entry.lastAt))
      ) {
        book[key] = {
          head: entry.head,
          count: entry.count,
          lastAt: entry.lastAt,
          ...(typeof entry.lastRunId === 'number' &&
          Number.isSafeInteger(entry.lastRunId) &&
          entry.lastRunId > 0
            ? { lastRunId: entry.lastRunId }
            : {}),
        };
      } else {
        return { book: {}, unreadable: true };
      }
    }
    return { book, unreadable: false };
  } catch {
    return { book: {}, unreadable: true };
  }
}

function saveRetryBook(root: string, book: RetryBook) {
  const file = retryStateFile(root);
  writeFileSync(file + '.new', JSON.stringify(book), { mode: 0o600 });
  renameSync(file + '.new', file);
}

/**
 * Current retry count and last retry timestamp for `(key, head)`. Fails closed
 * (returns count at the retry cap) when an existing retry ledger is unreadable
 * or damaged.
 */
export function readRateLimitRetry(
  root: string,
  key: string,
  head: string,
): { count: number; lastAt?: string; lastRunId?: number; unreadable?: true } {
  const { book, unreadable } = readRetryBook(root);
  if (unreadable) return { count: RATE_LIMIT_MAX_RETRIES, unreadable: true };
  const entry = book[key];
  if (!entry || entry.head !== head) return { count: 0 };
  return {
    count: entry.count,
    lastAt: entry.lastAt,
    ...(entry.lastRunId !== undefined ? { lastRunId: entry.lastRunId } : {}),
  };
}

/**
 * Atomically record one installation HTTP 403 retry for `(key, head)` using
 * compare-and-swap on `expectedCount`, so concurrent callers (such as
 * `request-checks` and `pr-mover`) cannot both claim the same retry slot.
 * Resets the count when `head` changes. Returns null if the retry ledger is
 * unreadable, unwritable, already at the cap, or `expectedCount` is stale.
 */
export function recordRateLimitRetry(
  paths: Paths,
  key: string,
  input: { head: string; at: string; expectedCount: number; runId?: number },
): RateLimitRetryEntry | null {
  try {
    ensureRoot(paths);
    return withLock(retryLockFile(paths.root), () => {
      const { book, unreadable } = readRetryBook(paths.root);
      if (unreadable) return null;
      const prior = book[key];
      const currentCount = prior && prior.head === input.head ? prior.count : 0;
      if (
        currentCount !== input.expectedCount ||
        currentCount >= RATE_LIMIT_MAX_RETRIES
      )
        return null;
      const next: RateLimitRetryEntry = {
        head: input.head,
        count: currentCount + 1,
        lastAt: input.at,
        ...(input.runId !== undefined &&
        Number.isSafeInteger(input.runId) &&
        input.runId > 0
          ? { lastRunId: input.runId }
          : {}),
      };
      book[key] = next;
      saveRetryBook(paths.root, book);
      return next;
    });
  } catch {
    return null;
  }
}

export type RateLimitRetryDecision =
  | { allowed: true }
  | { allowed: false; reason: 'cap' }
  | { allowed: false; reason: 'backoff'; retryAt: string };

/**
 * Enforce both the per-head retry cap and the bounded exponential backoff
 * before allowing another retry for an installation HTTP 403 failure.
 */
export function rateLimitRetryGate(input: {
  count: number;
  lastAt?: string;
  failedAt?: string;
  askedAt?: string;
  nowMs: number;
}): RateLimitRetryDecision {
  if (input.count >= RATE_LIMIT_MAX_RETRIES)
    return { allowed: false, reason: 'cap' };
  const backoffMs = rateLimitBackoffMs(input.count);
  const candidates = [input.failedAt, input.lastAt, input.askedAt]
    .map((value) => (typeof value === 'string' ? Date.parse(value) : NaN))
    .filter(Number.isFinite);
  const sinceMs = candidates.length ? Math.max(...candidates) : NaN;
  if (Number.isFinite(sinceMs) && input.nowMs - sinceMs < backoffMs) {
    return {
      allowed: false,
      reason: 'backoff',
      retryAt: new Date(sinceMs + backoffMs).toISOString(),
    };
  }
  return { allowed: true };
}
