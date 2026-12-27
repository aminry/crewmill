// Cancel and re-run Crewmill CI workflow runs whose heavy jobs stay queued on
// the spot-fleet label past a bound, so `route` re-evaluates FLEET_READY and
// can fall back to factory slots (issue 410). Enforces at most one watchdog
// re-run per workflow run in persisted local state.
import { lstatSync, readFileSync } from 'node:fs';
import { rateProblem } from './github-reads.ts';
import { isId } from './release-ci.ts';
import type { Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';
import { isRecord } from './watch-hook.ts';

export const FLEET_WATCHDOG_STATE = 'fleet-watchdog.json';
export const FLEET_STUCK_WAIT_MS = 10 * 60_000;
export const CANCEL_WAIT_LIMIT_MS = 15 * 60_000;
export const STATE_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const MAX_JOB_READS_PER_PASS = 10;
export const MAX_ACTIONS_PER_PASS = 5;
const MAX_JOB_PAGES = 3;

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_FILE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;
const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const RUN_ID_KEY = /^[1-9]\d*$/;
const ATTEMPT_KEY = /^[1-9]\d*:[1-9]\d*$/;
const WATCHDOG_STATES = new Set([
  'cancelling',
  'reran',
  'done',
  'failed',
  'gone',
]);

export type WatchdogRunState =
  'cancelling' | 'reran' | 'done' | 'failed' | 'gone';

export interface WatchdogRunRecord {
  state: WatchdogRunState;
  attempt: number;
  cancelledAt: number;
  reranAt?: number;
  limitLoggedAttempt?: number;
}

export interface FleetWatchdogState {
  version: 1;
  runs: Record<string, WatchdogRunRecord>;
  nonFleetAttempts: Record<string, number>;
}

interface WorkflowRun {
  id: number;
  path?: unknown;
  status?: unknown;
  conclusion?: unknown;
  event?: unknown;
  head_branch?: unknown;
  run_attempt?: unknown;
  created_at?: unknown;
  run_started_at?: unknown;
  head_repository?: { full_name?: unknown } | null;
}

interface WorkflowJob {
  id: number;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  created_at?: unknown;
  runner_id?: unknown;
  runner_name?: unknown;
  labels?: unknown;
}

export interface FleetWatchdogOptions {
  run: Runner;
  repo: string;
  workflow: string;
  fleetLabel: string;
  stateFile: string;
  now?: Date;
  write?: boolean;
  maxWaitMs?: number;
  out?: (line: string) => void;
}

export interface FleetWatchdogResult {
  ok: boolean;
  cancelled: number[];
  reran: number[];
  pendingRerun: number[];
  limitReached: number[];
}

type GhErrorKind = 'not_found' | 'transient';
type GhResult<T> = { ok: true; data: T } | { ok: false; kind: GhErrorKind };

function parseTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function ghJson<T>(run: Runner, path: string): GhResult<T> {
  const result = run('gh', ['api', path], { timeoutMs: 15_000 });
  if (result.code !== 0) {
    if (/HTTP 404\b/.test(result.stderr))
      return { ok: false, kind: 'not_found' };
    try {
      const parsed = JSON.parse(result.stdout) as {
        status?: unknown;
        message?: unknown;
      };
      if (parsed?.status === '404' || parsed?.message === 'Not Found')
        return { ok: false, kind: 'not_found' };
    } catch {
      // Non-JSON error output is treated as transient.
    }
    return { ok: false, kind: 'transient' };
  }
  try {
    return { ok: true, data: JSON.parse(result.stdout) as T };
  } catch {
    return { ok: false, kind: 'transient' };
  }
}

function readAttemptJobs(
  run: Runner,
  repo: string,
  runId: number,
  attempt: number,
): WorkflowJob[] | 'gone' | null {
  const collected: WorkflowJob[] = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const query = page === 1 ? 'per_page=100' : `per_page=100&page=${page}`;
    const response = ghJson<Record<string, unknown>>(
      run,
      `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?${query}`,
    );
    if (!response.ok) return response.kind === 'not_found' ? 'gone' : null;
    if (!Array.isArray(response.data.jobs)) return null;
    const pageJobs = response.data.jobs as WorkflowJob[];
    collected.push(...pageJobs);
    const totalCount = response.data.total_count;
    const total =
      totalCount === undefined
        ? pageJobs.length < 100
          ? collected.length
          : null
        : typeof totalCount === 'number' &&
            Number.isSafeInteger(totalCount) &&
            totalCount >= 0
          ? totalCount
          : null;
    if (total === null) return null;
    if (collected.length >= total || pageJobs.length === 0) {
      return collected.length >= total ? collected : null;
    }
  }
  return null;
}

function isAlreadyCompletedCancel(result: {
  stdout: string;
  stderr: string;
}): boolean {
  const text = `${result.stderr}\n${result.stdout}`;
  return (
    /(?:HTTP 409\b|"status"\s*:\s*"409")/.test(text) && /completed/i.test(text)
  );
}

function isRunStillInProgressRerun(result: {
  stdout: string;
  stderr: string;
}): boolean {
  const text = `${result.stderr}\n${result.stdout}`;
  if (/rate limit/i.test(text)) return false;
  return (
    /(?:HTTP 403\b|HTTP 422\b|"status"\s*:\s*"403"|"status"\s*:\s*"422")/.test(
      text,
    ) &&
    /(?:still in progress|cannot be re-?run|not completed|in_progress|already running)/i.test(
      text,
    )
  );
}

function validRunRecord(value: unknown): value is WatchdogRunRecord {
  if (!isRecord(value)) return false;
  if (typeof value.state !== 'string' || !WATCHDOG_STATES.has(value.state))
    return false;
  if (!isId(value.attempt)) return false;
  if (
    typeof value.cancelledAt !== 'number' ||
    !Number.isFinite(value.cancelledAt)
  )
    return false;
  if (
    value.reranAt !== undefined &&
    (typeof value.reranAt !== 'number' || !Number.isFinite(value.reranAt))
  )
    return false;
  if (value.limitLoggedAttempt !== undefined && !isId(value.limitLoggedAttempt))
    return false;
  return true;
}

type StateRead = { ok: true; state: FleetWatchdogState } | { ok: false };

function readWatchdogState(stateFile: string): StateRead {
  try {
    const stat = lstatSync(stateFile);
    if (!stat.isFile()) return { ok: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        ok: true,
        state: { version: 1, runs: {}, nonFleetAttempts: {} },
      };
    }
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !isRecord(parsed.runs) ||
      !isRecord(parsed.nonFleetAttempts)
    )
      return { ok: false };
    const runs: Record<string, WatchdogRunRecord> = {};
    for (const [key, value] of Object.entries(parsed.runs)) {
      if (!RUN_ID_KEY.test(key) || !validRunRecord(value)) return { ok: false };
      runs[key] = { ...value };
    }
    const nonFleetAttempts: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed.nonFleetAttempts)) {
      if (
        !ATTEMPT_KEY.test(key) ||
        typeof value !== 'number' ||
        !Number.isFinite(value)
      )
        return { ok: false };
      nonFleetAttempts[key] = value;
    }
    return { ok: true, state: { version: 1, runs, nonFleetAttempts } };
  } catch {
    return { ok: false };
  }
}

/**
 * Run IDs this watchdog recently cancelled and is waiting to re-run, so check
 * notice passes do not treat the transient cancellation as a terminal red run.
 */
export function pendingFleetWatchdogRuns(
  stateFile: string,
  nowMs = Date.now(),
): Set<number> {
  const loaded = readWatchdogState(stateFile);
  const pending = new Set<number>();
  if (!loaded.ok) return pending;
  for (const [key, record] of Object.entries(loaded.state.runs)) {
    if (
      record.state === 'cancelling' &&
      record.cancelledAt <= nowMs + 60_000 &&
      nowMs - record.cancelledAt <= CANCEL_WAIT_LIMIT_MS
    ) {
      pending.add(Number(key));
    }
  }
  return pending;
}

function hasLabel(job: WorkflowJob, targetLower: string): boolean {
  return (
    Array.isArray(job.labels) &&
    job.labels.some(
      (label) =>
        typeof label === 'string' && label.trim().toLowerCase() === targetLower,
    )
  );
}

function inspectFleetJobs(
  jobs: readonly WorkflowJob[],
  targetLabel: string,
  nowMs: number,
  maxWaitMs: number,
): {
  hasFleetJob: boolean;
  maxStuckMs: number;
  hasCancelledFleetJob: boolean;
  hasStartedFleetJob: boolean;
} {
  let hasFleetJob = false;
  let maxStuckMs = 0;
  let hasCancelledFleetJob = false;
  let hasStartedFleetJob = false;
  for (const job of jobs) {
    if (!isRecord(job) || !hasLabel(job, targetLabel)) continue;
    hasFleetJob = true;
    const hasRunner =
      isId(job.runner_id) ||
      (typeof job.runner_name === 'string' && job.runner_name.length > 0);
    if (
      !hasRunner &&
      job.status === 'completed' &&
      job.conclusion === 'cancelled'
    ) {
      hasCancelledFleetJob = true;
      continue;
    }
    if (
      hasRunner ||
      job.status === 'in_progress' ||
      (job.status === 'completed' && job.conclusion !== 'cancelled')
    ) {
      hasStartedFleetJob = true;
      continue;
    }
    if (job.status !== 'queued') continue;
    const createdAt = parseTime(job.created_at);
    if (createdAt === null) continue;
    const waitedMs = nowMs - createdAt;
    if (waitedMs > maxWaitMs && waitedMs > maxStuckMs) maxStuckMs = waitedMs;
  }
  return {
    hasFleetJob,
    maxStuckMs,
    hasCancelledFleetJob,
    hasStartedFleetJob,
  };
}

/**
 * Check across all run statuses (queued, in_progress, completed, etc.) whether
 * a newer same-repo workflow run already exists on `branch` for `event`, so a
 * re-run of an older run cannot cancel the newest head's CI in the concurrency
 * group (both `pull_request` and `push`). Returns `null` on a transient GitHub
 * read error so callers fail closed.
 */
function hasNewerRun(
  run: Runner,
  repo: string,
  workflow: string,
  event: 'pull_request' | 'push',
  branch: string,
  runId: number,
): boolean | null {
  const query = new URLSearchParams({
    branch,
    event,
    per_page: '10',
  });
  const response = ghJson<{ workflow_runs?: unknown }>(
    run,
    `repos/${repo}/actions/workflows/${workflow}/runs?${query}`,
  );
  if (!response.ok || !Array.isArray(response.data.workflow_runs)) return null;
  return response.data.workflow_runs.some(
    (entry) =>
      isRecord(entry) &&
      isId(entry.id) &&
      entry.id > runId &&
      isRecord(entry.head_repository) &&
      entry.head_repository.full_name === repo,
  );
}

/**
 * Find Crewmill CI runs with a heavy job stuck queued on `fleetLabel` past
 * `maxWaitMs`, cancel each run, and re-run the whole workflow (at most once
 * per workflow run) so `route` re-evaluates `FLEET_READY`.
 */
export function fleetWatchdog({
  run,
  repo,
  workflow,
  fleetLabel,
  stateFile,
  now = new Date(),
  write = false,
  maxWaitMs = FLEET_STUCK_WAIT_MS,
  out = () => {},
}: FleetWatchdogOptions): FleetWatchdogResult {
  const empty: FleetWatchdogResult = {
    ok: false,
    cancelled: [],
    reran: [],
    pendingRerun: [],
    limitReached: [],
  };
  if (
    !REPO_PATTERN.test(repo) ||
    !WORKFLOW_FILE.test(workflow) ||
    workflow.includes('..') ||
    !SAFE_LABEL.test(fleetLabel) ||
    !Number.isFinite(maxWaitMs) ||
    maxWaitMs <= 0
  ) {
    out('fleet-watchdog: invalid configuration');
    return empty;
  }

  const loaded = readWatchdogState(stateFile);
  if (!loaded.ok) {
    out('fleet-watchdog: state file unreadable; skipping');
    return empty;
  }
  const state = loaded.state;
  const nowMs = now.getTime();
  let dirty = false;
  const save = () => {
    if (!write) return;
    writePrivate(stateFile, JSON.stringify(state, null, 2) + '\n');
    dirty = false;
  };

  const markGone = (id: number, record: WatchdogRunRecord) => {
    record.state = 'gone';
    save();
    out(
      `fleet-watchdog: run ${id} gone, result unknown; ending cancellation wait`,
    );
  };

  let limited: string | undefined;
  try {
    limited = rateProblem(run);
  } catch {
    out('fleet-watchdog: could not verify GitHub quota; will retry');
    return empty;
  }
  if (limited) {
    out(`fleet-watchdog: ${limited}`);
    return { ...empty, ok: true };
  }

  let ok = true;
  const cancelled: number[] = [];
  const reran: number[] = [];
  const pendingRerun: number[] = [];
  const limitReached: number[] = [];
  const expectedPath = `.github/workflows/${workflow}`;
  const targetLabel = fleetLabel.toLowerCase();

  /**
   * Guard every `/rerun` against supersession for both `pull_request` and
   * `push` runs. Returns `true` when it is safe to proceed with `/rerun`, or
   * updates state and returns `false` when superseded, missing a branch name,
   * or unreadable.
   */
  const checkNotSuperseded = (
    runData: WorkflowRun,
    id: number,
    record: WatchdogRunRecord,
  ): boolean => {
    if (runData.event !== 'pull_request' && runData.event !== 'push')
      return true;
    if (
      typeof runData.head_branch !== 'string' ||
      runData.head_branch.length === 0
    ) {
      record.state = 'failed';
      save();
      return false;
    }
    const superseded = hasNewerRun(
      run,
      repo,
      workflow,
      runData.event,
      runData.head_branch,
      id,
    );
    if (superseded === null) {
      ok = false;
      pendingRerun.push(id);
      out(
        `fleet-watchdog: could not verify newer runs for ${id}; deferring re-run`,
      );
      return false;
    }
    if (superseded) {
      record.state = 'done';
      save();
      out(
        `fleet-watchdog: run ${id} superseded by a newer run; skipping re-run`,
      );
      return false;
    }
    return true;
  };

  /**
   * Attempt an immediate `/rerun` right after a successful `/cancel`. When
   * `/rerun` fails with an error not recognized as "still in progress", verify
   * the run's live status before deciding whether cancellation is still
   * underway (`cancelling`) or the re-run genuinely failed (`failed`).
   */
  const attemptImmediateRerun = (
    id: number,
    idKey: string,
    attempt: number,
    cancelledAt: number,
    context: string,
  ) => {
    const rerun = run(
      'gh',
      ['api', `repos/${repo}/actions/runs/${id}/rerun`, '--method', 'POST'],
      { timeoutMs: 15_000 },
    );
    if (rerun.code === 0) {
      state.runs[idKey] = {
        state: 'reran',
        attempt,
        cancelledAt,
        reranAt: nowMs,
      };
      save();
      reran.push(id);
      out(`fleet-watchdog: cancelled and re-ran ${context}`);
      return;
    }
    if (isRunStillInProgressRerun(rerun)) {
      pendingRerun.push(id);
      out(
        `fleet-watchdog: cancelled ${context}; awaiting cancellation before re-run`,
      );
      return;
    }
    const status = ghJson<WorkflowRun>(run, `repos/${repo}/actions/runs/${id}`);
    if (
      status.ok &&
      status.data.id === id &&
      status.data.path === expectedPath
    ) {
      if (status.data.run_attempt !== attempt) {
        state.runs[idKey] = {
          state: 'reran',
          attempt,
          cancelledAt,
          reranAt: nowMs,
        };
        save();
        reran.push(id);
        out(`fleet-watchdog: cancelled and re-ran ${context}`);
        return;
      }
      if (status.data.status !== 'completed') {
        pendingRerun.push(id);
        out(
          `fleet-watchdog: cancelled ${context}; awaiting cancellation before re-run`,
        );
        return;
      }
      // Run is already completed on the same attempt and /rerun failed with an
      // unrecognized or ambiguous error; mark failed so we never double-rerun.
      state.runs[idKey] = {
        state: 'failed',
        attempt,
        cancelledAt,
        reranAt: nowMs,
      };
      save();
      ok = false;
      out(
        `fleet-watchdog: cancelled run ${id} but re-run failed; not retrying automatically`,
      );
      return;
    }
    // Live status could not be confirmed: keep `cancelling` so the next pass
    // inspects the true status without risking a duplicate re-run.
    pendingRerun.push(id);
    ok = false;
    out(
      `fleet-watchdog: cancelled run ${id} and could not confirm re-run status; will check next pass`,
    );
  };

  const listed = ghJson<{ workflow_runs?: unknown }>(
    run,
    `repos/${repo}/actions/workflows/${workflow}/runs?status=in_progress&per_page=100`,
  );
  const activeRuns: WorkflowRun[] = [];
  if (!listed.ok || !Array.isArray(listed.data.workflow_runs)) {
    ok = false;
    out('fleet-watchdog: could not list active CI runs');
  } else {
    for (const item of listed.data.workflow_runs) {
      if (
        !isRecord(item) ||
        !isId(item.id) ||
        !isId(item.run_attempt) ||
        item.status !== 'in_progress' ||
        item.path !== expectedPath ||
        !isRecord(item.head_repository) ||
        item.head_repository.full_name !== repo
      )
        continue;
      activeRuns.push(item as unknown as WorkflowRun);
    }
  }

  // Phase 1: Finish cancelling/re-running any run tracked as `cancelling` from
  // an earlier pass.
  const pendingEntries = Object.entries(state.runs)
    .filter(([, record]) => record.state === 'cancelling')
    .sort(([, a], [, b]) => a.cancelledAt - b.cancelledAt);
  const handledInPhase1 = new Set<number>();
  let jobReads = 0;
  let actions = 0;

  for (const [idKey, record] of pendingEntries) {
    const id = Number(idKey);
    handledInPhase1.add(id);
    if (actions >= MAX_ACTIONS_PER_PASS) {
      pendingRerun.push(id);
      continue;
    }
    const detail = ghJson<WorkflowRun>(run, `repos/${repo}/actions/runs/${id}`);
    if (!detail.ok) {
      if (detail.kind === 'not_found') {
        markGone(id, record);
      } else {
        ok = false;
        pendingRerun.push(id);
      }
      continue;
    }
    const runData = detail.data;
    if (
      runData.id !== id ||
      runData.path !== expectedPath ||
      !isRecord(runData.head_repository) ||
      runData.head_repository.full_name !== repo
    ) {
      record.state = 'failed';
      save();
      continue;
    }
    if (runData.status === 'completed') {
      if (
        runData.conclusion === 'cancelled' &&
        runData.run_attempt === record.attempt
      ) {
        if (!checkNotSuperseded(runData, id, record)) continue;
        actions++;
        if (!write) {
          reran.push(id);
          out(`fleet-watchdog: would re-run cancelled fleet run ${id}`);
          continue;
        }
        // Record before calling GitHub so an ambiguous reply never triggers a
        // second re-run for this workflow run.
        record.state = 'reran';
        record.reranAt = nowMs;
        save();
        const rerun = run(
          'gh',
          ['api', `repos/${repo}/actions/runs/${id}/rerun`, '--method', 'POST'],
          { timeoutMs: 15_000 },
        );
        if (rerun.code === 0) {
          reran.push(id);
          out(`fleet-watchdog: re-ran cancelled fleet run ${id}`);
        } else {
          record.state = 'failed';
          save();
          ok = false;
          out(`fleet-watchdog: re-run failed for cancelled run ${id}`);
        }
      } else {
        record.state = 'done';
        save();
        out(
          `fleet-watchdog: run ${id} completed without cancellation or moved to a new attempt; skipping re-run`,
        );
      }
      continue;
    }
    if (runData.run_attempt !== record.attempt) {
      record.state = 'done';
      save();
    } else if (nowMs - record.cancelledAt > CANCEL_WAIT_LIMIT_MS) {
      record.state = 'failed';
      save();
      ok = false;
      out(
        `fleet-watchdog: run ${id} did not finish cancelling within ${Math.round(CANCEL_WAIT_LIMIT_MS / 60_000)}m`,
      );
    } else if (!write) {
      pendingRerun.push(id);
    } else {
      // Confirm a heavy job is still stuck queued on the fleet label before
      // retrying `/cancel`, so a run that acquired a runner after an earlier
      // failed `/cancel` is left alone.
      if (jobReads >= MAX_JOB_READS_PER_PASS) {
        pendingRerun.push(id);
        continue;
      }
      jobReads++;
      const jobs = readAttemptJobs(run, repo, id, record.attempt);
      if (jobs === 'gone') {
        markGone(id, record);
        continue;
      }
      if (!jobs) {
        ok = false;
        pendingRerun.push(id);
        continue;
      }
      const { maxStuckMs, hasCancelledFleetJob, hasStartedFleetJob } =
        inspectFleetJobs(jobs, targetLabel, nowMs, maxWaitMs);
      if (maxStuckMs === 0) {
        if (!hasCancelledFleetJob && hasStartedFleetJob) {
          record.state = 'done';
          save();
          out(
            `fleet-watchdog: run ${id} is no longer stuck on ${fleetLabel}; skipping cancel retry`,
          );
        } else {
          pendingRerun.push(id);
        }
        continue;
      }
      // Cancelling is idempotent and does not spend the one-re-run limit:
      // re-POST /cancel while still stuck so a transient earlier cancel
      // failure recovers instead of timing out stranded.
      actions++;
      const retryCancel = run(
        'gh',
        ['api', `repos/${repo}/actions/runs/${id}/cancel`, '--method', 'POST'],
        { timeoutMs: 15_000 },
      );
      if (retryCancel.code === 0) {
        cancelled.push(id);
        if (!checkNotSuperseded(runData, id, record)) continue;
        attemptImmediateRerun(
          id,
          idKey,
          record.attempt,
          record.cancelledAt,
          `stuck fleet run ${id}`,
        );
      } else if (isAlreadyCompletedCancel(retryCancel)) {
        pendingRerun.push(id);
      } else {
        ok = false;
        pendingRerun.push(id);
        out(`fleet-watchdog: retry cancel failed for stuck fleet run ${id}`);
      }
    }
  }

  if (!listed.ok || !Array.isArray(listed.data.workflow_runs)) {
    if (dirty) save();
    return { ok, cancelled, reran, pendingRerun, limitReached };
  }

  // Prune stale caches and expired terminal run records.
  const activeAttemptKeys = new Set(
    activeRuns.map((item) => `${item.id}:${item.run_attempt}`),
  );
  const activeRunIds = new Set(activeRuns.map((item) => String(item.id)));
  for (const key of Object.keys(state.nonFleetAttempts)) {
    if (!activeAttemptKeys.has(key)) {
      delete state.nonFleetAttempts[key];
      dirty = true;
    }
  }
  for (const [idKey, record] of Object.entries(state.runs)) {
    if (record.state === 'cancelling' || activeRunIds.has(idKey)) continue;
    const reference = record.reranAt ?? record.cancelledAt;
    if (nowMs - reference > STATE_RETENTION_MS) {
      delete state.runs[idKey];
      dirty = true;
    }
  }

  // Phase 2: Find active runs whose heavy job has waited on `fleetLabel` past
  // `maxWaitMs`. A job cannot have waited longer than its run attempt started.
  const candidates: { run: WorkflowRun; startedAt: number }[] = [];
  for (const item of activeRuns) {
    const startedAt =
      parseTime(item.run_started_at) ?? parseTime(item.created_at);
    if (startedAt === null || nowMs - startedAt <= maxWaitMs) continue;
    candidates.push({ run: item, startedAt });
  }
  candidates.sort((a, b) => a.startedAt - b.startedAt);

  for (const { run: item } of candidates) {
    const idKey = String(item.id);
    const attempt = item.run_attempt as number;
    const attemptKey = `${item.id}:${attempt}`;
    if (
      handledInPhase1.has(item.id) ||
      state.runs[idKey]?.state === 'gone' ||
      state.runs[idKey]?.state === 'cancelling'
    )
      continue;
    if (state.nonFleetAttempts[attemptKey] !== undefined) continue;
    if (jobReads >= MAX_JOB_READS_PER_PASS || actions >= MAX_ACTIONS_PER_PASS)
      break;

    jobReads++;
    const jobs = readAttemptJobs(run, repo, item.id, attempt);
    // Discovery has no pending cancellation. A fresh listing can retry a
    // newly visible attempt whose jobs have yet to appear.
    if (jobs === 'gone') continue;
    if (!jobs) {
      ok = false;
      continue;
    }

    const { hasFleetJob, maxStuckMs } = inspectFleetJobs(
      jobs,
      targetLabel,
      nowMs,
      maxWaitMs,
    );

    if (!hasFleetJob) {
      const routeFinished = jobs.some(
        (job) =>
          isRecord(job) &&
          job.name === 'Select CI runner' &&
          job.status === 'completed',
      );
      const contractProjectsPending = jobs.some(
        (job) =>
          isRecord(job) &&
          job.name === 'Contract projects' &&
          job.status !== 'completed',
      );
      const hasDownstreamJob = jobs.some(
        (job) =>
          isRecord(job) &&
          typeof job.name === 'string' &&
          job.name !== 'Select CI runner' &&
          job.name !== 'Contract projects',
      );
      if (routeFinished && !contractProjectsPending && hasDownstreamJob) {
        state.nonFleetAttempts[attemptKey] = nowMs;
        dirty = true;
      }
      continue;
    }

    if (maxStuckMs === 0) continue;

    const waitedMin = Math.floor(maxStuckMs / 60_000);
    const prior = state.runs[idKey];
    if (prior) {
      limitReached.push(item.id);
      if (prior.limitLoggedAttempt !== attempt) {
        out(
          `fleet-watchdog: run ${item.id} stuck on ${fleetLabel} (${waitedMin}m) but already reached the one-rerun limit`,
        );
        if (write) {
          prior.limitLoggedAttempt = attempt;
          dirty = true;
        }
      }
      continue;
    }

    actions++;
    if (!write) {
      cancelled.push(item.id);
      reran.push(item.id);
      out(
        `fleet-watchdog: would cancel and re-run stuck fleet run ${item.id} (queued ${waitedMin}m on ${fleetLabel})`,
      );
      continue;
    }

    // Persist before cancelling so a crash or ambiguous GitHub reply cannot
    // spend a second re-run on this workflow run.
    const record: WatchdogRunRecord = {
      state: 'cancelling',
      attempt,
      cancelledAt: nowMs,
    };
    state.runs[idKey] = record;
    save();

    const cancel = run(
      'gh',
      [
        'api',
        `repos/${repo}/actions/runs/${item.id}/cancel`,
        '--method',
        'POST',
      ],
      { timeoutMs: 15_000 },
    );
    if (cancel.code !== 0) {
      if (isAlreadyCompletedCancel(cancel)) {
        state.runs[idKey] = {
          state: 'done',
          attempt,
          cancelledAt: nowMs,
        };
        save();
        out(`fleet-watchdog: run ${item.id} completed before cancel`);
      } else {
        ok = false;
        out(`fleet-watchdog: cancel failed for stuck fleet run ${item.id}`);
      }
      continue;
    }
    cancelled.push(item.id);
    if (!checkNotSuperseded(item, item.id, record)) continue;
    attemptImmediateRerun(
      item.id,
      idKey,
      attempt,
      nowMs,
      `stuck fleet run ${item.id} (queued ${waitedMin}m on ${fleetLabel})`,
    );
  }

  if (dirty) save();
  return { ok, cancelled, reran, pendingRerun, limitReached };
}
