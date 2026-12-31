// GitHub installation HTTP 403 API rate limit detection, burst alert grouping
// for Review gates runs, and bounded backoff retry tracking.
// Matches the fail-closed pattern in actions-budget.ts: any non-403 failure,
// mixed failure, unreadable job/annotation/log, or unavailable state leaves the
// normal per-run alert in place and refuses automatic retries.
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

/** Bounded read cap for job logs when annotations only hold an exit-code wrapper. */
export const MAX_LOG_BYTES = 1024 * 1024;
/** Bounded tail window inspected inside a job log. */
export const MAX_LOG_TAIL_CHARS = 65_536;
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
const PRIMARY_INSTALLATION_LIMIT =
  /\bAPI rate limit exceeded for installation ID \d+\b/i;
const SECONDARY_OR_API_LIMIT =
  /\b(?:you have exceeded a secondary rate limit|secondary rate limit|API rate limit exceeded|installation\b[^.\r\n]{0,60}\brate[- ]limit|rate[- ]limit\b[^.\r\n]{0,60}\binstallation)\b/i;

/** Log lines that prove a genuine test, lint, typecheck, or build failure. */
const REAL_FAILURE_PATTERNS: readonly RegExp[] = [
  /^FAIL\s+\S/,
  /^\s*(?:Test Files|Tests)\s+\d+\s+failed\b/,
  /^Tests:\s+\d+\s+failed\b/,
  /^\s*[×✕✗]\s/,
  /\bAssertionError\b/,
  /\berror TS\d{4,5}:/,
  /^\s*\d+:\d+\s+error\s+/,
  /\bCode style issues found\b/i,
];

/** Lines that look like test diffs or stack traces rather than live API errors. */
const TEST_DIFF_OR_TRACE =
  /^\s*(?:Expected|Received|[-+]\s|expect\(|at\s+\S+:\d+)/;

const cleanLine = (line: string) =>
  line.slice(0, 2048).replace(ANSI, '').trim().replace(LOG_TIMESTAMP, '');

/**
 * Whether a single error line or annotation strictly names a GitHub
 * installation API rate limit (HTTP 403).
 */
export function isInstallationRateLimitText(text: string): boolean {
  const clean = cleanLine(text);
  if (!clean) return false;
  if (NON_403_HTTP.test(clean) && !HAS_HTTP_403.test(clean)) return false;
  return (
    PRIMARY_INSTALLATION_LIMIT.test(clean) ||
    (SECONDARY_OR_API_LIMIT.test(clean) && HAS_HTTP_403.test(clean))
  );
}

/**
 * Whether a bounded job log shows strictly a GitHub installation HTTP 403 rate
 * limit, with no conflicting real test, lint, typecheck, or review-gate error.
 */
export function isStrictInstallationRateLimitLog(log: string): boolean {
  if (!log) return false;
  const tail =
    log.length > MAX_LOG_TAIL_CHARS ? log.slice(-MAX_LOG_TAIL_CHARS) : log;
  const rawLines = tail.split(/\r?\n/);
  if (
    log.length > MAX_LOG_TAIL_CHARS &&
    log.at(-MAX_LOG_TAIL_CHARS - 1) !== '\n'
  )
    rawLines.shift();
  const lines = rawLines.map(cleanLine);

  const hasAdjacent403 = (index: number): boolean => {
    const start = Math.max(0, index - 5);
    const end = Math.min(lines.length - 1, index + 5);
    for (let i = start; i <= end; i++) {
      if (TEST_DIFF_OR_TRACE.test(lines[i]!)) continue;
      if (HAS_HTTP_403.test(lines[i]!)) return true;
    }
    return false;
  };

  let matched = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) continue;
    const isErrorAnnotation = line.startsWith('##[error]');
    const body = isErrorAnnotation
      ? line.slice('##[error]'.length).trim()
      : line;

    // Disqualify any real test, lint, typecheck, or style failure.
    if (REAL_FAILURE_PATTERNS.some((pattern) => pattern.test(body)))
      return false;

    // A review-gates script error that is NOT an installation 403 rate limit
    // is a genuine failure (e.g. invalid args, base moved, non-403 HTTP error).
    if (
      /^review-gates-(?:check|publish):\s/i.test(body) &&
      !isInstallationRateLimitText(body)
    )
      return false;

    const lineMatchesRateLimit =
      !TEST_DIFF_OR_TRACE.test(body) &&
      (isInstallationRateLimitText(body) ||
        (SECONDARY_OR_API_LIMIT.test(body) &&
          !NON_403_HTTP.test(body) &&
          hasAdjacent403(i)));

    if (lineMatchesRateLimit) {
      matched = true;
      continue;
    }

    // Any ##[error] line other than a rate-limit error or generic exit wrapper
    // disqualifies the job (fail-closed).
    if (
      isErrorAnnotation &&
      body &&
      !EXIT_CODE_NOTE.test(body) &&
      !COMMAND_EXIT_WRAPPER.test(body)
    )
      return false;
  }
  return matched;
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

    const allAllowedNotes = errors.every(
      (message) =>
        isInstallationRateLimitText(message) || EXIT_CODE_NOTE.test(message),
    );
    if (!allAllowedNotes) {
      if (!consequence(job.name)) other++;
      continue;
    }
    if (errors.some(isInstallationRateLimitText)) {
      matched++;
      recordBlockedAt(job);
      continue;
    }
    // Consequence / roll-up jobs with only a generic exit-code annotation do
    // not count as independent failures when another job failed on 403.
    if (consequence(job.name)) continue;

    // Annotations had no explicit failure text (only exit-code wrapper or
    // empty): inspect the bounded job log fail-closed.
    const log = logOf(job);
    if (log === null) return null;
    if (isStrictInstallationRateLimitLog(log)) {
      matched++;
      recordBlockedAt(job);
    } else {
      other++;
    }
  }

  return {
    verdict: !matched ? 'none' : other ? 'mixed' : 'rate-limit',
    ...(blockedAt ? { blockedAt } : {}),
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

/** Bounded job log; null when unreadable or truncated. */
function fetchJobLog(run: Runner, repo: string, job: number): string | null {
  if (!Number.isSafeInteger(job) || job <= 0) return null;
  const answer = jobLog(run, repo, job, MAX_LOG_BYTES);
  if (answer.code !== 0 || answer.truncated) return null;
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

const judgedOf = ({ verdict, blockedAt }: JudgedEntry): RateLimitJudgement => ({
  verdict,
  ...(blockedAt ? { blockedAt } : {}),
});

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
 */
export function judgeReviewGatesRateLimit(
  deps: RateLimitDeps,
  id: number,
  observe = true,
): RateLimitJudgement | null {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return guarded(deps, null, () => {
    ensureRoot(deps.paths);
    const lock = burstLockFile(deps.paths.root);
    const at = deps.now.getTime();
    const kept = withLock(
      lock,
      () => readRateLimitBurst(deps.paths.root).runs[String(id)],
    );
    if (kept && at - kept.at < JUDGED_MS && at >= kept.at) {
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

    withLock(lock, () => {
      const state = readRateLimitBurst(deps.paths.root);
      state.runs[String(id)] = { ...judgement, at, jobs: failed };
      if (observe) observeBurst(state, judgement, deps.now, id);
      saveRateLimitBurst(deps.paths.root, state);
    });
    return judgement;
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
 * Record one installation HTTP 403 retry for `(key, head)`. Resets the count
 * when `head` changes. Returns null if the retry ledger is unreadable or
 * cannot be written.
 */
export function recordRateLimitRetry(
  paths: Paths,
  key: string,
  input: { head: string; at: string; runId?: number },
): RateLimitRetryEntry | null {
  try {
    ensureRoot(paths);
    return withLock(retryLockFile(paths.root), () => {
      const { book, unreadable } = readRetryBook(paths.root);
      if (unreadable) return null;
      const prior = book[key];
      const count = prior && prior.head === input.head ? prior.count + 1 : 1;
      const next: RateLimitRetryEntry = {
        head: input.head,
        count,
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
