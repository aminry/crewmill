// Runner pools (issue 3, rules 6 and 7): how long a pull request head's CI
// jobs have waited for a self-hosted runner, and how many runners of their
// pool are free. A pool is the set of registered runners that carry every
// `runs-on` label of a job; GitHub-hosted labels are no pool, and a job whose
// labels no online runner carries is `queued-no-runner`'s
// (queued-runner-watch.ts), not a capacity wait.
//
// Two readers use it: the watch's capacity line (rule 7, `runnerPoolWatch`),
// which tells a pull request's owner once per head and pool that its job
// waits on a full shared pool, and the task check-in's diagnosis (rule 6,
// recycle.ts), which names such a wait in its one line.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FactoryState } from './fold.ts';
import {
  isGitHubHostedLabels,
  readLatestJobs,
  readPaged,
  type CachedQueuedJob,
} from './queued-runner-watch.ts';
import { isId } from './release-ci.ts';
import type { Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';
import { isRecord } from './watch-hook.ts';

export const RUNNER_POOL_WAIT_KIND = 'runner-pool-wait';
/** How long one head's queued jobs and one repository's runners are reused before a read. */
export const POOL_CACHE_MS = 5 * 60_000;
/** At most this many heads are read from GitHub in one watch pass. */
export const POOL_HEADS_PER_PASS = 3;
/** At most this many unfinished runs of one head are read for their jobs. */
const RUNS_PER_HEAD = 5;
const MAX_RUNNER_PAGES = 5;

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** The minutes a job may wait for a runner of its pool, from the project's notice settings. */
export interface PoolLimits {
  /** Any pool's limit; 0 never tells. */
  defaultMin: number;
  /** A pool's own limit by one of its labels (lower case); the smallest that applies wins. */
  byLabel: Readonly<Record<string, number>>;
}

/** A job's limit in milliseconds, or null when its pool is never told. */
export function poolLimitMs(
  labels: readonly string[],
  limits: PoolLimits,
): number | null {
  const own = labels
    .map((label) => limits.byLabel[label.toLowerCase()])
    .filter((min): min is number => typeof min === 'number');
  const min = own.length ? Math.min(...own) : limits.defaultMin;
  return min > 0 ? min * 60_000 : null;
}

/** The smallest limit any pool has, or null when no pool is ever told. */
export function smallestLimitMs(limits: PoolLimits): number | null {
  const all = [limits.defaultMin, ...Object.values(limits.byLabel)].filter(
    (min) => min > 0,
  );
  return all.length ? Math.min(...all) * 60_000 : null;
}

/** One queued job past its pool's limit while every runner of the pool is busy. */
export interface PoolWait {
  runId: number;
  jobId: number;
  job: string | null;
  /** The job's `runs-on` labels, as GitHub lists them. */
  labels: string[];
  waitedMs: number;
  /** Online runners that carry every label, and how many of them are not busy (always 0 here). */
  total: number;
  free: number;
  /** The organisation's runners could not be read: the pool may be larger. */
  orgUnreadable?: true;
}

/** A queued job of one of a head's runs, with no runner yet. */
interface HeadJob extends CachedQueuedJob {
  runId: number;
}

/** An online registered runner: its labels (lower case) and whether a job holds it. */
interface PoolRunner {
  labels: Set<string>;
  busy: boolean;
}

type Read<T> = { ok: true; value: T } | { ok: false };

/** The queued jobs of a head's unfinished runs, or not ok when a read failed. */
function readHeadJobs(
  run: Runner,
  repo: string,
  head: string,
): Read<HeadJob[]> {
  const listed = readPaged<Record<string, unknown>>(
    run,
    `repos/${repo}/actions/runs`,
    {
      baseQuery: `head_sha=${head}&per_page=100`,
      field: 'workflow_runs',
      maxPages: 1,
    },
  );
  if (!listed.ok) return { ok: false };
  const open = listed.items
    .filter(
      (item) =>
        isRecord(item) &&
        isId(item.id) &&
        item.head_sha === head &&
        item.status !== 'completed',
    )
    .slice(0, RUNS_PER_HEAD);
  const jobs: HeadJob[] = [];
  for (const item of open) {
    const runId = item.id as number;
    const queued = readLatestJobs(run, repo, runId);
    if (!queued) return { ok: false };
    for (const job of queued)
      if (!isGitHubHostedLabels(job.labels)) jobs.push({ ...job, runId });
  }
  return { ok: true, value: jobs };
}

/**
 * The online runners a job of `repo` can run on: the repository's own and,
 * for an organisation's repository, the organisation's. Not ok when a read
 * failed or is refused: a pool it cannot see is no capacity fact.
 */
function readPoolRunners(run: Runner, repo: string): Read<PoolRead> {
  const runners: PoolRunner[] = [];
  let orgUnreadable = false;
  const owner = repo.split('/')[0]!;
  for (const [endpoint, optional] of [
    [`repos/${repo}/actions/runners`, false],
    [`orgs/${owner}/actions/runners`, true],
  ] as const) {
    const paged = readPaged<Record<string, unknown>>(run, endpoint, {
      baseQuery: 'per_page=100',
      field: 'runners',
      maxPages: MAX_RUNNER_PAGES,
      allowNotFound: optional,
    });
    if (!paged.ok) {
      // A refused organisation list leaves the repository's runners, and
      // the line says the pool may be larger (as queued-no-runner does).
      if (optional && paged.kind === 'forbidden') {
        orgUnreadable = true;
        continue;
      }
      return { ok: false };
    }
    for (const one of paged.items) {
      if (!isRecord(one) || one.status !== 'online') continue;
      if (!Array.isArray(one.labels)) continue;
      const labels = new Set<string>();
      for (const entry of one.labels)
        if (isRecord(entry) && typeof entry.name === 'string' && entry.name)
          labels.add(entry.name.toLowerCase());
      runners.push({ labels, busy: one.busy === true });
    }
  }
  return { ok: true, value: { runners, orgUnreadable } };
}

/** The runners a read found, and whether the organisation's were refused. */
interface PoolRead {
  runners: PoolRunner[];
  orgUnreadable: boolean;
}

/** The jobs past their pool's limit whose every runner is busy. */
function poolWaits(
  jobs: readonly HeadJob[],
  { runners, orgUnreadable }: PoolRead,
  now: number,
  limits: PoolLimits,
): PoolWait[] {
  const waits: PoolWait[] = [];
  for (const job of jobs) {
    const limit = poolLimitMs(job.labels, limits);
    const waitedMs = now - Date.parse(job.createdAt ?? '');
    if (limit === null || !Number.isFinite(waitedMs) || waitedMs < limit)
      continue;
    const needed = job.labels.map((label) => label.toLowerCase());
    const pool = runners.filter((runner) =>
      needed.every((label) => runner.labels.has(label)),
    );
    const free = pool.filter((runner) => !runner.busy).length;
    // No runner at all is queued-no-runner's; a free one is no capacity wait.
    if (!pool.length || free > 0) continue;
    waits.push({
      runId: job.runId,
      jobId: job.id,
      job: job.name,
      labels: job.labels,
      waitedMs,
      total: pool.length,
      free,
      ...(orgUnreadable ? { orgUnreadable: true as const } : {}),
    });
  }
  return waits.sort((a, b) => b.waitedMs - a.waitedMs);
}

/** Whether any job of the list could be past a limit now, so the runners are worth a read. */
const anyDue = (jobs: readonly HeadJob[], now: number, limits: PoolLimits) =>
  jobs.some((job) => {
    const limit = poolLimitMs(job.labels, limits);
    return limit !== null && now - Date.parse(job.createdAt ?? '') >= limit;
  });

/**
 * A head's capacity waits, read now: its jobs queued past their pool's limit
 * on a pool with no free runner. Null when GitHub could not be read.
 */
export function headPoolWaits(
  run: Runner,
  repo: string,
  head: string,
  now: Date,
  limits: PoolLimits,
): PoolWait[] | null {
  if (!REPO.test(repo) || !SHA.test(head)) return null;
  const jobs = readHeadJobs(run, repo, head);
  if (!jobs.ok) return null;
  if (!anyDue(jobs.value, now.getTime(), limits)) return [];
  const runners = readPoolRunners(run, repo);
  if (!runners.ok) return null;
  return poolWaits(jobs.value, runners.value, now.getTime(), limits);
}

/** A pool's name in a line: its labels, lower case, safe characters only. */
export function poolName(labels: readonly string[]): string {
  return labels
    .map((label) => label.toLowerCase())
    .map((label) => (SAFE_LABEL.test(label) ? label : 'invalid-label'))
    .slice(0, 8)
    .join(',');
}

/** "waiting 43 min on runner pool self-hosted,shop-fleet-light: 0 of 2 runners free" */
export function poolWaitText(wait: PoolWait): string {
  return `waiting ${Math.floor(wait.waitedMs / 60_000)} min on runner pool ${poolName(wait.labels)}: ${wait.free} of ${wait.total} runner${wait.total === 1 ? '' : 's'} free${wait.orgUnreadable ? " (the organisation's runners could not be read)" : ''}`;
}

interface PoolCache {
  heads: Record<string, { at: number; jobs: HeadJob[] }>;
  runners?: {
    at: number;
    runners: { labels: string[]; busy: boolean }[];
    orgUnreadable: boolean;
  };
}

const cacheFile = (root: string) => join(root, 'runner-pool-watch.json');

function validJob(value: unknown): value is HeadJob {
  return (
    isRecord(value) &&
    isId(value.id) &&
    isId(value.runId) &&
    (value.name === null || typeof value.name === 'string') &&
    (value.createdAt === null || typeof value.createdAt === 'string') &&
    Array.isArray(value.labels) &&
    value.labels.every((label) => typeof label === 'string' && label !== '')
  );
}

function readCache(root: string | undefined, now: number): PoolCache {
  const cache: PoolCache = { heads: {} };
  if (!root) return cache;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(cacheFile(root), 'utf8'));
  } catch {
    return cache;
  }
  if (!isRecord(raw)) return cache;
  const fresh = (at: unknown): at is number =>
    typeof at === 'number' && at <= now && now - at < POOL_CACHE_MS;
  if (isRecord(raw.heads))
    for (const [head, entry] of Object.entries(raw.heads))
      if (
        SHA.test(head) &&
        isRecord(entry) &&
        fresh(entry.at) &&
        Array.isArray(entry.jobs) &&
        entry.jobs.every(validJob)
      )
        cache.heads[head] = { at: entry.at, jobs: entry.jobs };
  const runners = raw.runners;
  if (
    isRecord(runners) &&
    fresh(runners.at) &&
    Array.isArray(runners.runners) &&
    runners.runners.every(
      (one) =>
        isRecord(one) &&
        typeof one.busy === 'boolean' &&
        Array.isArray(one.labels) &&
        one.labels.every((label) => typeof label === 'string'),
    )
  )
    cache.runners = {
      at: runners.at,
      runners: runners.runners as { labels: string[]; busy: boolean }[],
      orgUnreadable: runners.orgUnreadable === true,
    };
  return cache;
}

export interface PoolWatchOptions {
  run: Runner;
  repo: string;
  state: FactoryState;
  now: Date;
  limits: PoolLimits;
  /** When the factory first saw each open pull request's head (pr-mover.json), by number. */
  headSince: (number: string, head: string) => string | undefined;
  /** The factory home, for the reads reused across passes; none reads every time. */
  root?: string;
}

export interface PoolWatchResult {
  lines: string[];
  /** True when a read failed or was put off, so open alerts are kept. */
  incomplete: boolean;
}

/**
 * Rule 7: each open pull request whose head's checks are pending and whose
 * job has waited past its pool's limit while the pool has no free runner
 * gets one capacity line for its owner:
 * `ACTION runner-pool-wait pr:<n> <head>:<pool> <minutes> free:<free>/<total> job:<id>`,
 * ending ` org-runners:unreadable` when the organisation's runners were refused.
 * Only heads the factory has seen for at least the smallest limit are read,
 * at most POOL_HEADS_PER_PASS of them a pass, each reused for POOL_CACHE_MS.
 */
export function runnerPoolWatch(options: PoolWatchOptions): PoolWatchResult {
  const { run, repo, state, limits } = options;
  const now = options.now.getTime();
  const smallest = smallestLimitMs(limits);
  if (smallest === null || !REPO.test(repo))
    return { lines: [], incomplete: false };
  const cache = readCache(options.root, now);
  const before = JSON.stringify(cache);
  let incomplete = false;
  let reads = 0;
  const due: { number: string; head: string; jobs: HeadJob[] }[] = [];
  const subjects = Object.entries(state.subjects)
    .flatMap(([key, subject]) => {
      const number = /^pr:([1-9]\d{0,9})$/.exec(key)?.[1];
      return number && subject ? [[number, subject] as const] : [];
    })
    .sort(([a], [b]) => Number(a) - Number(b));
  for (const [number, subject] of subjects) {
    const head = subject.sha;
    if (
      subject.kind !== 'pr' ||
      subject.state === 'landed' ||
      subject.state === 'closed' ||
      typeof head !== 'string' ||
      !SHA.test(head) ||
      subject.fields.ci !== 'pending'
    )
      continue;
    const since = Date.parse(options.headSince(number, head) ?? '');
    if (!Number.isFinite(since) || now - since < smallest) continue;
    let jobs = cache.heads[head]?.jobs;
    if (!jobs) {
      if (reads >= POOL_HEADS_PER_PASS) {
        incomplete = true;
        continue;
      }
      reads += 1;
      const read = readHeadJobs(run, repo, head);
      if (!read.ok) {
        incomplete = true;
        continue;
      }
      jobs = read.value;
      cache.heads[head] = { at: now, jobs };
    }
    if (anyDue(jobs, now, limits)) due.push({ number, head, jobs });
  }
  const lines: string[] = [];
  if (due.length) {
    let runners: PoolRead | undefined = cache.runners && {
      runners: cache.runners.runners.map(({ labels, busy }) => ({
        labels: new Set(labels),
        busy,
      })),
      orgUnreadable: cache.runners.orgUnreadable,
    };
    if (!runners) {
      const read = readPoolRunners(run, repo);
      if (read.ok) {
        runners = read.value;
        cache.runners = {
          at: now,
          runners: runners.runners.map(({ labels, busy }) => ({
            labels: [...labels],
            busy,
          })),
          orgUnreadable: runners.orgUnreadable,
        };
      } else incomplete = true;
    }
    for (const { number, head, jobs } of runners ? due : []) {
      const seen = new Set<string>();
      for (const wait of poolWaits(jobs, runners!, now, limits)) {
        const pool = poolName(wait.labels);
        if (seen.has(pool)) continue;
        seen.add(pool);
        lines.push(
          `ACTION ${RUNNER_POOL_WAIT_KIND} pr:${number} ${head}:${pool} ${Math.floor(wait.waitedMs / 60_000)} free:${wait.free}/${wait.total} job:${wait.jobId}${wait.orgUnreadable ? ' org-runners:unreadable' : ''}`,
        );
      }
    }
  }
  if (options.root && JSON.stringify(cache) !== before)
    try {
      writePrivate(cacheFile(options.root), JSON.stringify(cache) + '\n');
    } catch {
      // An unwritable cache never stops the watch pass.
    }
  return { lines, incomplete };
}
