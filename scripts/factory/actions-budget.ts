// The Actions budget or artifact quota as one account-level incident.
// When the account's Actions budget stops hosted jobs,
// or its artifact storage quota stops uploads, every run fails at once: Review
// gates, the nightly, the safety net and pushes to main. Each used to reach the
// lead as its own alert, a dozen notices for one owner billing step. A run whose
// only failure is that condition is judged from its failed jobs' annotations;
// its per-run alerts are held and counted in one INCIDENT line, which stays
// until a hosted job starts and an artifact uploads after the last block.
// A run with any other failure still alerts as before.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNoVerdict, isRollUp } from './ci-jobs.ts';
import { withLock } from './lock.ts';
import { ensureRoot, type Paths } from './log.ts';
import type { Runner } from './runner.ts';
import { QUEUE_OUTAGE_COLLECTOR, stamp } from './schema.ts';
import { current, record } from './state.ts';

export type Block = 'budget' | 'quota';

/** What GitHub writes on a job it refuses, or on an upload it refuses. */
const BLOCK_NOTES: readonly [RegExp, Block][] = [
  [
    /^The job was not started because an Actions budget is preventing further use\./,
    'budget',
  ],
  [
    /^The job was not started because recent account payments have failed or your spending limit needs to be increased\./,
    'budget',
  ],
  [/^Failed to CreateArtifact: Artifact storage quota has been hit\./, 'quota'],
];

/**
 * What the artifact actions write when an artifact a blocked job should have
 * uploaded is not there: a consequence of the block, not a failure of its own.
 */
const MISSING_NOTES: readonly RegExp[] = [
  /^No files were found with the provided path: /,
  /^Unable to download artifact\(s\): /,
];

export const blockOf = (message: string): Block | null =>
  BLOCK_NOTES.find(([pattern]) => pattern.test(message))?.[1] ?? null;

/** The owner step that ends the condition, for the lead's notice. */
export const OWNER_STEP =
  'one owner step: GitHub Settings, Billing and licensing, Budgets and alerts (raise the Actions budget, or free artifact storage)';

export const INCIDENT_KIND = 'actions-budget';
/** Short event-log lock wait so a busy log never stretches watch or main-health passes. */
const EVENT_LOCK_MS = 1_000;
const BUDGET_OUTAGE_PREFIX = 'incident:actions-budget-quota-';

/** The project event-log subject published for an automatic Actions budget/quota outage. */
export function budgetIncidentSubject(since: string): string {
  const time = Date.parse(since);
  if (!Number.isFinite(time))
    throw new Error(`invalid Actions budget outage start: ${since}`);
  return `${BUDGET_OUTAGE_PREFIX}${stamp(new Date(time)).toLowerCase().replace(/[-:]/g, '')}`;
}

type OutageEvent =
  | { state: 'open'; since: string }
  | { state: 'resolved'; since: string; until: string }
  | { state: 'resolved'; subject: string; until: string };

/**
 * Mirror the automatic Actions budget/quota outage into the project event log
 * as `collector:actions-budget`. Best-effort: a busy event lock never stops
 * watch, safety-net or main-health passes, and later watch ticks retry.
 */
function publishBudgetIncident(deps: BudgetDeps, outage: OutageEvent): void {
  try {
    const subject =
      'subject' in outage
        ? outage.subject
        : budgetIncidentSubject(outage.since);
    const detected =
      'since' in outage ? stamp(new Date(outage.since)) : undefined;
    const resolvedAt =
      outage.state === 'resolved' ? stamp(new Date(outage.until)) : undefined;
    const outcome = record(
      deps.paths,
      (state) => {
        const existing = state.subjects[subject];
        if (outage.state === 'open') {
          if (existing?.state === 'open' || existing?.state === 'resolved')
            return { skip: `${subject} is already ${existing.state}` };
          return {
            by: `collector:${QUEUE_OUTAGE_COLLECTOR}`,
            op: 'set',
            subject,
            state: 'open',
            title: 'Actions budget or artifact quota',
            fields: {
              severity: 'ci',
              summary:
                'Actions budget or artifact quota blocking GitHub Actions runs',
              detected,
            },
          };
        }
        if (
          existing?.state === 'resolved' &&
          (existing.fields.resolved_at === resolvedAt ||
            (typeof existing.fields.outage_by === 'string' &&
              !existing.fields.outage_by.startsWith('collector:')))
        )
          return { skip: `${subject} is already resolved` };
        // Keep an existing detected time (for example, a lead edit while open).
        const fields: Record<string, unknown> = {
          severity: 'ci',
          summary:
            'Actions budget or artifact quota blocking GitHub Actions runs',
          resolved_at: resolvedAt,
        };
        if (typeof existing?.fields.detected !== 'string' && detected)
          fields.detected = detected;
        return {
          by: `collector:${QUEUE_OUTAGE_COLLECTOR}`,
          op: 'set',
          subject,
          state: 'resolved',
          ...(!existing ? { title: 'Actions budget or artifact quota' } : {}),
          fields,
        };
      },
      { now: () => deps.now, timeoutMs: EVENT_LOCK_MS },
    );
    if (!outcome.written && outcome.refused)
      deps.out?.(
        `Actions budget incident log refused ${subject}: ${outcome.reason}`,
      );
  } catch (error) {
    deps.out?.(
      `Actions budget incident log unavailable: ${String(error).split('\n')[0]}`,
    );
  }
}

export interface BudgetJob {
  id: number;
  name: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  labels?: string[];
  steps?: unknown[];
}

export interface Note {
  annotation_level?: string;
  message?: string;
}

/**
 * `budget`: every failed job was refused by the budget or quota, or failed
 * only because such a job left nothing behind. `mixed`: some job was refused,
 * and another failed for a reason of its own. `none`: no job was refused.
 */
export type Verdict = 'budget' | 'mixed' | 'none';

export interface Judgement {
  verdict: Verdict;
  /** When GitHub last refused a job of the run, for each cause. */
  blocked: Partial<Record<Block, string>>;
  /** The jobs the budget did not start, by name. */
  refused?: string[];
}

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
/** One run's annotation reads: a full run fails in about 20 jobs at most. */
export const NOTE_READS = 40;

/**
 * Whether the runner's own record agrees with a job's refusal texts, which
 * any step could print as an annotation: a job the budget did not start ran
 * no step, and an upload the quota refused failed in an artifact step only.
 */
function refusedByRunner(job: BudgetJob, blocks: readonly Block[]): boolean {
  const steps = Array.isArray(job.steps)
    ? (job.steps as { name?: unknown; conclusion?: unknown }[])
    : null;
  if (!steps) return false;
  if (blocks.includes('budget') && steps.length > 0) return false;
  if (blocks.includes('quota')) {
    const failed = steps.filter((step) => step?.conclusion === 'failure');
    if (
      !failed.length ||
      !failed.every(
        (step) =>
          typeof step.name === 'string' && /upload|artifact/i.test(step.name),
      )
    )
      return false;
  }
  return true;
}

/** Whether a GitHub or factory timestamp is later than another, if any. */
const after = (time: unknown, than: string | undefined): boolean =>
  typeof time === 'string' &&
  Number.isFinite(Date.parse(time)) &&
  (than === undefined || Date.parse(time) > Date.parse(than));

/** The jobs whose failure says something: failed, and not advisory. */
export const failedJobs = (jobs: readonly BudgetJob[]) =>
  jobs.filter(
    (job) =>
      FAILED.has(job.conclusion ?? '') &&
      typeof job.name === 'string' &&
      !isNoVerdict(job.name),
  );

/**
 * The verdict on a run from its latest jobs, reading the annotations of each
 * failed one; null when a read failed or the run has too many failed jobs.
 * `consequence` names the jobs that only report others (the roll-ups and the
 * evidence job), which fail for what a refused job left out.
 */
export function judgeJobs(
  jobs: readonly BudgetJob[],
  notesOf: (job: BudgetJob) => Note[] | null,
  consequence: (name: string) => boolean,
): Judgement | null {
  const failed = failedJobs(jobs);
  if (failed.length > NOTE_READS) return null;
  const blocked: Partial<Record<Block, string>> = {};
  const unstarted = new Set<string>();
  let refused = 0;
  let other = 0;
  for (const job of failed) {
    const notes = notesOf(job);
    if (!notes) return null;
    const errors = notes
      .filter((note) => note.annotation_level === 'failure')
      .map((note) => (typeof note.message === 'string' ? note.message : ''));
    const blocks = errors.map(blockOf);
    if (
      errors.length &&
      blocks.every((block) => block !== null) &&
      refusedByRunner(job, blocks as Block[])
    ) {
      refused++;
      if (blocks.includes('budget')) unstarted.add(job.name);
      // Kept as a timestamp the factory writes: it reaches the status text.
      const time = Date.parse(job.completed_at ?? job.started_at ?? '');
      const at = Number.isFinite(time) ? new Date(time).toISOString() : null;
      for (const block of blocks)
        if (at && after(at, blocked[block!])) blocked[block!] = at;
      continue;
    }
    // Missing artifacts, beside refusals the runner's record agrees with.
    const named = blocks.filter((block) => block !== null);
    const missing =
      errors.length > 0 &&
      errors.every(
        (message, index) =>
          blocks[index] !== null ||
          MISSING_NOTES.some((pattern) => pattern.test(message)),
      ) &&
      (!named.length || refusedByRunner(job, named));
    if (!missing && !consequence(job.name)) other++;
  }
  return {
    verdict: !refused ? 'none' : other ? 'mixed' : 'budget',
    blocked,
    ...(unstarted.size ? { refused: [...unstarted].sort() } : {}),
  };
}

/** The latest jobs of a run, every page; null when GitHub does not answer. */
export function runJobs(
  run: Runner,
  repo: string,
  id: number,
): BudgetJob[] | null {
  const all: BudgetJob[] = [];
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
      all.push(...(value.jobs as BudgetJob[]));
      if (all.length >= value.total_count || !value.jobs.length) return all;
    } catch {
      return null;
    }
  }
  return null;
}

/** A job's annotations; null when GitHub does not answer. */
export function jobNotes(
  run: Runner,
  repo: string,
  job: number,
): Note[] | null {
  if (!Number.isSafeInteger(job) || job <= 0) return null;
  const answer = run(
    'gh',
    ['api', `repos/${repo}/check-runs/${job}/annotations?per_page=100`],
    { timeoutMs: 20_000 },
  );
  if (answer.code !== 0) return null;
  try {
    const value: unknown = JSON.parse(answer.stdout);
    return Array.isArray(value) ? (value as Note[]) : null;
  } catch {
    return null;
  }
}

/** Judge a run whose jobs are already listed. */
export function judgeListed(
  run: Runner,
  repo: string,
  jobs: readonly BudgetJob[],
  consequence: (name: string) => boolean,
): Judgement | null {
  return judgeJobs(jobs, (job) => jobNotes(run, repo, job.id), consequence);
}

/** The jobs that fail only for what others left out, by name. */
export const consequenceOf =
  (evidenceJob?: string) =>
  (name: string): boolean =>
    isRollUp(name) || (evidenceJob !== undefined && name === evidenceJob);

// The incident and the judgements, kept between watch ticks.

/**
 * A judged run's jobs are listed again after this: a re-run can change it.
 * Its annotations are read again only when its failed jobs changed.
 */
const JUDGED_MS = 30 * 60_000;
/** A judgement is forgotten after this. */
const KEPT_MS = 7 * 24 * 3_600_000;
/** How often an open incident looks for its recovery. */
const RECOVERY_MS = 10 * 60_000;
/** Alert keys an incident keeps; the count goes on past it. */
const HELD_KEPT = 200;
/** Later runs of the blocked workflow whose jobs are read for a new start. */
const RECOVERY_RUNS = 5;

export interface Incident {
  since: string;
  /** When GitHub last refused a job or an upload, for each cause seen. */
  blocked: Partial<Record<Block, string>>;
  /**
   * The run of the latest budget block and the jobs it did not start: when
   * one of them starts in a later run of its workflow, the budget lets work
   * run again.
   */
  budgetRun?: number;
  budgetJobs?: string[];
  /** The held alerts (kind and subject), newest last. */
  held: string[];
  count: number;
  checked?: number;
}

/** A kept judgement, with the failed jobs it was made from. */
interface Judged extends Judgement {
  at: number;
  jobs: number[];
}

const judged = ({ verdict, blocked, refused }: Judged): Judgement => ({
  verdict,
  blocked,
  ...(refused ? { refused } : {}),
});

export interface BudgetState {
  runs: Record<string, Judged>;
  incident?: Incident;
  /** The last incident that ended: a block from before this is a past one. */
  recovered?: string;
  /** Recent outage windows for queue wait accounting after recovery. */
  outages?: { since: string; until: string }[];
}

const stateFile = (root: string) => join(root, 'actions-budget.json');
const lockFile = (root: string) => join(root, 'actions-budget.lock');

export function readBudget(root: string): BudgetState {
  try {
    const value = JSON.parse(
      readFileSync(stateFile(root), 'utf8'),
    ) as BudgetState;
    if (value && typeof value.runs === 'object' && value.runs) return value;
  } catch {
    // None yet, or unreadable: start again.
  }
  return { runs: {} };
}

function saveBudget(root: string, state: BudgetState) {
  const file = stateFile(root);
  writeFileSync(file + '.new', JSON.stringify(state), { mode: 0o600 });
  renameSync(file + '.new', file);
}

/** A block no later than the last recovery belongs to the incident it ended. */
const fresh = (state: BudgetState, judgement: Judgement) =>
  Object.values(judgement.blocked).some((at) => after(at, state.recovered));

/** Open the incident, or extend it, with what a judged run showed. */
function observe(
  state: BudgetState,
  judgement: Judgement,
  now: Date,
  run: number,
) {
  if (!fresh(state, judgement)) return;
  const incident = (state.incident ??= {
    since: now.toISOString(),
    blocked: {},
    held: [],
    count: 0,
  });
  for (const [block, at] of Object.entries(judgement.blocked) as [
    Block,
    string,
  ][])
    if (after(at, incident.blocked[block])) {
      incident.blocked[block] = at;
      if (block === 'budget') {
        incident.budgetRun = run;
        incident.budgetJobs = judgement.refused ?? [];
      }
    }
}

export interface BudgetDeps {
  paths: Paths;
  run: Runner;
  repo: string;
  now: Date;
  /** The jobs that only report others (consequenceOf). */
  consequence: (name: string) => boolean;
  out?: (line: string) => void;
}

/**
 * The verdict on one run, from the kept judgement while it is fresh; null when
 * it cannot be read, so its alert goes out as before. Every judged run that a
 * block reached opens or extends the incident.
 */
export function judgeRun(deps: BudgetDeps, id: number): Judgement | null {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return guarded(deps, null, () => judgeLocked(deps, id));
}

/**
 * A busy lock or an unwritable state never stops the watch, the safety net or
 * main health: the run is then judged as before, and its alert goes out.
 */
function guarded<T>(deps: BudgetDeps, fallback: T, body: () => T): T {
  try {
    return body();
  } catch (error) {
    deps.out?.(
      `Actions budget state unavailable: ${String(error).split('\n')[0]}`,
    );
    return fallback;
  }
}

/**
 * GitHub is read outside the lock, which is held only to read, merge and save
 * the state: a run with many failed jobs takes dozens of reads, and another
 * watch waiting on the lock for them would give up and send the alert.
 */
function judgeLocked(deps: BudgetDeps, id: number): Judgement | null {
  ensureRoot(deps.paths);
  const lock = lockFile(deps.paths.root);
  const at = deps.now.getTime();
  const kept = withLock(
    lock,
    () => readBudget(deps.paths.root).runs[String(id)],
  );
  if (kept && at - kept.at < JUDGED_MS && at >= kept.at) return judged(kept);
  const jobs = runJobs(deps.run, deps.repo, id);
  if (!jobs) return null;
  const failed = failedJobs(jobs)
    .map((job) => job.id)
    .sort((a, b) => a - b);
  const same =
    kept &&
    Array.isArray(kept.jobs) &&
    kept.jobs.length === failed.length &&
    kept.jobs.every((job, index) => job === failed[index]);
  const judgement = same
    ? judged(kept)
    : judgeListed(deps.run, deps.repo, jobs, deps.consequence);
  if (!judgement) return null;
  const opened = withLock(lock, () => {
    const state = readBudget(deps.paths.root);
    const had = state.incident !== undefined;
    state.runs[String(id)] = { ...judgement, at, jobs: failed };
    observe(state, judgement, deps.now, id);
    saveBudget(deps.paths.root, state);
    return !had && state.incident ? state.incident.since : null;
  });
  if (opened) publishBudgetIncident(deps, { state: 'open', since: opened });
  return judgement;
}

/**
 * Count a held alert in the open incident, once per alert; one from a block
 * an earlier incident already ended is held without counting. False when the
 * state cannot be read or written, and the alert then goes out as before.
 */
export function countHeld(
  deps: BudgetDeps,
  key: string,
  judgement: Judgement,
): boolean {
  return guarded(deps, false, () => {
    ensureRoot(deps.paths);
    countLocked(deps, key, judgement);
    return true;
  });
}

function countLocked(deps: BudgetDeps, key: string, judgement: Judgement) {
  withLock(lockFile(deps.paths.root), () => {
    const state = readBudget(deps.paths.root);
    const incident = state.incident;
    // Held on every tick while it is listed: counted, and logged, once.
    if (!incident || !fresh(state, judgement) || incident.held.includes(key))
      return;
    incident.held = [...incident.held, key].slice(-HELD_KEPT);
    incident.count++;
    deps.out?.(`held in the Actions budget incident: ${key}`);
    saveBudget(deps.paths.root, state);
  });
}

/** Hold a run's alert when its only failure is the budget or quota. */
export function holdRun(deps: BudgetDeps, kind: string, id: number): boolean {
  const judgement = judgeRun(deps, id);
  return (
    judgement?.verdict === 'budget' &&
    countHeld(deps, `${kind} run:${id}`, judgement)
  );
}

const RUN_LINE =
  /^(?:ACTION|INCIDENT) (review-gates-red|nightly-red|main-push-red) run:([1-9]\d{0,15}) /;

/**
 * The watch evidence without the alerts of runs whose only failure is the
 * budget or quota. A held nightly takes its `nightly-new-failure` lines with
 * it, and a held push to main its revert.
 */
export function holdBudgetAlerts<
  Evidence extends {
    main: { lines: string[]; failures: { databaseId: number }[] };
    reviewGates: string[];
    nightly: string[];
  },
>(evidence: Evidence, hold: (kind: string, id: number) => boolean): Evidence {
  const held = new Set<number>();
  const keep = (line: string) => {
    const match = RUN_LINE.exec(line);
    if (!match) return true;
    const id = Number(match[2]);
    if (!hold(match[1]!, id)) return true;
    held.add(id);
    return false;
  };
  const reviewGates = evidence.reviewGates.filter(keep);
  const mainLines = evidence.main.lines.filter(keep);
  // A nightly's class lines carry no run: they are the one red nightly's, so
  // they go with it.
  const nightly = evidence.nightly.filter(
    (line) => !line.startsWith('ACTION nightly-red ') || keep(line),
  );
  const nightlyHeld = nightly.length < evidence.nightly.length;
  return {
    ...evidence,
    reviewGates,
    main: {
      ...evidence.main,
      lines: mainLines,
      failures: evidence.main.failures.filter(
        (failure) => !held.has(failure.databaseId),
      ),
    },
    nightly: nightly.filter(
      (line) => !nightlyHeld || !line.startsWith('ACTION nightly-new-failure '),
    ),
  };
}

interface Artifact {
  created_at?: unknown;
}

interface ListedRun {
  id?: unknown;
  created_at?: unknown;
  conclusion?: unknown;
  workflow_id?: unknown;
}

/**
 * Whether work GitHub refused works again: for a budget block, a job it did
 * not start has started in a later run of the same workflow that succeeded or
 * failed (on whatever runner the project now gives it), or when that run is
 * not known or can no longer be read, a job on a GitHub-hosted runner started
 * after it; for a quota block, an artifact was created after it. Null when
 * GitHub does not answer.
 */
function recovered(
  deps: BudgetDeps,
  { blocked, budgetRun, budgetJobs }: Incident,
): boolean | null {
  const read = <T>(path: string): T | null => {
    const answer = deps.run('gh', ['api', path], { timeoutMs: 20_000 });
    if (answer.code !== 0) return null;
    try {
      return JSON.parse(answer.stdout) as T;
    } catch {
      return null;
    }
  };
  if (blocked.quota) {
    const listed = read<{ artifacts?: Artifact[] }>(
      `repos/${deps.repo}/actions/artifacts?per_page=1`,
    );
    if (!Array.isArray(listed?.artifacts)) return null;
    const newest = listed.artifacts[0]?.created_at;
    if (!after(newest, blocked.quota)) return false;
  }
  if (blocked.budget) {
    const since = blocked.budget;
    const blockedRun =
      budgetRun === undefined
        ? null
        : read<ListedRun>(`repos/${deps.repo}/actions/runs/${budgetRun}`);
    const workflow = blockedRun?.workflow_id;
    const runs =
      typeof workflow === 'number' && Number.isSafeInteger(workflow)
        ? `repos/${deps.repo}/actions/workflows/${workflow}/runs`
        : `repos/${deps.repo}/actions/runs`;
    // Only runs that ran something: a workflow can start a skipped run every
    // few seconds (one per comment, say), and those would fill any page.
    const listed: ListedRun[] = [];
    for (const status of ['success', 'failure']) {
      const page = read<{ workflow_runs?: ListedRun[] }>(
        `${runs}?per_page=20&status=${status}`,
      );
      if (!Array.isArray(page?.workflow_runs)) return null;
      listed.push(...page.workflow_runs);
    }
    const later = listed
      .filter(
        (item) =>
          after(item.created_at, since) &&
          typeof item.id === 'number' &&
          Number.isSafeInteger(item.id),
      )
      // Newest first; the filter left only readable times.
      .sort(
        (a, b) =>
          Date.parse(b.created_at as string) -
          Date.parse(a.created_at as string),
      )
      .slice(0, RECOVERY_RUNS);
    const names = new Set(blockedRun ? (budgetJobs ?? []) : []);
    const again = (job: BudgetJob) =>
      Array.isArray(job.steps) &&
      job.steps.length > 0 &&
      after(job.started_at, since) &&
      (names.size
        ? names.has(job.name)
        : Array.isArray(job.labels) &&
          job.labels.length > 0 &&
          !job.labels.includes('self-hosted'));
    const started = later.some((item) =>
      (runJobs(deps.run, deps.repo, item.id as number) ?? []).some(again),
    );
    if (!started) return false;
  }
  return true;
}

/**
 * The incident's line for the lead while it is open, after checking, at most
 * every RECOVERY_MS, whether it has ended. Also reconciles any orphaned open
 * `collector:actions-budget` event-log incident when `actions-budget.json` is
 * missing, unreadable, or no longer tracks it.
 */
export function budgetIncidentLines(deps: BudgetDeps): string[] {
  if (!existsSync(stateFile(deps.paths.root)) && !existsSync(deps.paths.log))
    return [];
  return guarded(deps, [], () => incidentLocked(deps));
}

function incidentLocked(deps: BudgetDeps): string[] {
  const hasState = existsSync(stateFile(deps.paths.root));
  const lock = lockFile(deps.paths.root);
  const at = deps.now.getTime();
  let lines: string[] = [];
  let openSince: string | null = null;
  let recoveredAt: string | null = null;
  let outages: { since: string; until: string }[] = [];

  if (hasState) {
    // The check is claimed under the lock, so two watches do not both make it,
    // and made outside it.
    const due = withLock(lock, () => {
      const state = readBudget(deps.paths.root);
      // Old judgements are dropped whether or not an incident is open.
      state.runs = Object.fromEntries(
        Object.entries(state.runs).filter(([, kept]) => at - kept.at < KEPT_MS),
      );
      const incident = state.incident;
      const check = !!incident && at - (incident.checked ?? 0) >= RECOVERY_MS;
      if (check) incident.checked = at;
      saveBudget(deps.paths.root, state);
      return check ? structuredClone(incident!) : null;
    });
    const ended = due && recovered(deps, due) === true;
    ({ lines, openSince, recoveredAt, outages } = withLock(lock, () => {
      const state = readBudget(deps.paths.root);
      const incident = state.incident;
      // A block seen while the check ran is newer than its evidence.
      const same =
        incident &&
        due &&
        incident.since === due.since &&
        (['budget', 'quota'] as const).every(
          (block) => incident.blocked[block] === due.blocked[block],
        );
      if (ended && same) {
        state.recovered = deps.now.toISOString();
        state.outages = [
          ...(state.outages ?? []).filter(
            ({ until }) => at - Date.parse(until) < KEPT_MS,
          ),
          { since: incident.since, until: state.recovered },
        ];
        delete state.incident;
        saveBudget(deps.paths.root, state);
        deps.out?.(
          `The Actions budget or artifact quota incident ended: ${incident.count} alerts were held since ${incident.since}.`,
        );
      }
      const open = state.incident;
      const savedOutages = [...(state.outages ?? [])];
      const lastRecovered = state.recovered ?? null;
      if (!open)
        return {
          lines: [] as string[],
          openSince: null,
          recoveredAt: lastRecovered,
          outages: savedOutages,
        };
      // The state word stays `open`: a second cause joining is not a new
      // message for the lead (the owner step names both fixes).
      const causes = (['budget', 'quota'] as const).filter(
        (block) => open.blocked[block],
      );
      return {
        lines: [
          `INCIDENT ${INCIDENT_KIND} github:actions open ${open.count} alerts held since ${open.since}, causes ${causes.join(' and ')}`,
        ],
        openSince: open.since,
        recoveredAt: lastRecovered,
        outages: savedOutages,
      };
    }));
  }

  let subjects: Record<
    string,
    { state: string | null; fields: Record<string, unknown> }
  > = {};
  if (openSince || outages.length || existsSync(deps.paths.log)) {
    try {
      subjects = current(deps.paths).subjects;
    } catch {
      // Fall through to best-effort publish below.
    }
  }
  const activeSubject =
    openSince && Number.isFinite(Date.parse(openSince))
      ? budgetIncidentSubject(openSince)
      : null;
  if (openSince && activeSubject) {
    const existing = subjects[activeSubject];
    if (existing?.state !== 'open' && existing?.state !== 'resolved')
      publishBudgetIncident(deps, { state: 'open', since: openSince });
  }
  const resolvedSubjects = new Set<string>();
  for (const outage of outages) {
    if (
      !Number.isFinite(Date.parse(outage.since)) ||
      !Number.isFinite(Date.parse(outage.until))
    )
      continue;
    const subject = budgetIncidentSubject(outage.since);
    resolvedSubjects.add(subject);
    const existing = subjects[subject];
    const resolvedAt = stamp(new Date(outage.until));
    if (
      existing?.state !== 'resolved' ||
      (existing.fields.resolved_at !== resolvedAt &&
        (typeof existing.fields.outage_by !== 'string' ||
          existing.fields.outage_by.startsWith('collector:')))
    )
      publishBudgetIncident(deps, {
        state: 'resolved',
        since: outage.since,
        until: outage.until,
      });
  }
  // Fail safe if actions-budget.json was lost, unreadable, or an outage aged
  // past KEPT_MS: close any orphaned open collector:actions-budget incident so
  // it cannot keep discounting queue waits forever.
  const collectorBy = `collector:${QUEUE_OUTAGE_COLLECTOR}`;
  const recoveredMs = recoveredAt ? Date.parse(recoveredAt) : NaN;
  for (const [key, subject] of Object.entries(subjects)) {
    if (
      !key.startsWith(BUDGET_OUTAGE_PREFIX) ||
      key === activeSubject ||
      resolvedSubjects.has(key) ||
      subject.state !== 'open' ||
      subject.fields.outage_by !== collectorBy
    )
      continue;
    const detectedMs =
      typeof subject.fields.detected === 'string'
        ? Date.parse(subject.fields.detected)
        : NaN;
    const until =
      Number.isFinite(recoveredMs) &&
      (!Number.isFinite(detectedMs) || recoveredMs >= detectedMs)
        ? recoveredAt!
        : deps.now.toISOString();
    publishBudgetIncident(deps, { state: 'resolved', subject: key, until });
  }
  return lines;
}

/** `crewmill status`: the open incident, or nothing. */
export function budgetStatusLine(root: string): string | null {
  const incident = readBudget(root).incident;
  if (!incident) return null;
  const causes = [
    ...(incident.blocked.budget
      ? [`Actions budget (last refused ${incident.blocked.budget})`]
      : []),
    ...(incident.blocked.quota
      ? [`artifact quota (last refused ${incident.blocked.quota})`]
      : []),
  ];
  return `Actions budget incident: open since ${incident.since}: ${causes.join(', ')}; ${incident.count} per-run alerts held; ${OWNER_STEP}`;
}
