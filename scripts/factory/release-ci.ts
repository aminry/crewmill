// Read Actions evidence from the configured CI workflow. Only its exact
// Full CI dispatches take release priority, on the base or a release branch. Push CI and background runs retain
// their own identities even when they all test the same SHA.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Runner } from './runner.ts';

export interface CIProject {
  repo: string;
  base: string;
  workflow: string;
}

export interface CIRun {
  id: number;
  run_attempt?: number;
  event: string;
  path: string;
  head_branch: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  display_title: string;
  created_at: string;
  updated_at: string;
}

export const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const commit = /^[a-f0-9]{40}$/u;

export function actionData<T>(
  run: Runner,
  repo: string,
  path: string,
): T | null {
  const result = run('gh', ['api', `repos/${repo}/actions/${path}`], {
    timeoutMs: 10_000,
  });
  if (result.code !== 0) return null;
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    return null;
  }
}

export function mainCIRuns(run: Runner, project: CIProject, event: string) {
  const { repo, base, workflow } = project;
  const query = new URLSearchParams({ branch: base, event, per_page: '100' });
  const runs = actionData<{ workflow_runs: CIRun[] }>(
    run,
    repo,
    `workflows/${workflow}/runs?${query}`,
  )?.workflow_runs;
  if (!Array.isArray(runs)) return null;
  return runs.filter(
    (item) =>
      item &&
      isId(item.id) &&
      item.path === `.github/workflows/${workflow}` &&
      item.event === event &&
      item.head_branch === base &&
      commit.test(item.head_sha) &&
      typeof item.status === 'string' &&
      Number.isFinite(Date.parse(item.created_at)) &&
      Number.isFinite(Date.parse(item.updated_at)),
  );
}

/**
 * The release-candidate dispatches (`isReleaseCandidate`) of the CI workflow still running on a branch other
 * than the base: a release branch's run takes the same priority as one on
 * the base. The 2026-12-20 release run on a release branch was not seen, and
 * a safety net started beside it. Null when the runs cannot be read.
 */
export function releaseBranchRuns(run: Runner, project: CIProject) {
  const { repo, base, workflow } = project;
  const query = new URLSearchParams({
    event: 'workflow_dispatch',
    per_page: '100',
  });
  const runs = actionData<{ workflow_runs: CIRun[] }>(
    run,
    repo,
    `workflows/${workflow}/runs?${query}`,
  )?.workflow_runs;
  if (!Array.isArray(runs)) return null;
  return runs.filter(
    (item) =>
      item &&
      isId(item.id) &&
      item.path === `.github/workflows/${workflow}` &&
      typeof item.head_branch === 'string' &&
      item.head_branch !== base &&
      typeof item.status === 'string' &&
      item.status !== 'completed' &&
      isReleaseCandidate(item),
  );
}

/**
 * The green `Full CI` dispatches on a release branch or tag (`release/N`,
 * `release-N`): a release's full run, a superset of the safety net. A caller
 * counts one as a green full run for its head commit only once it has checked
 * that the commit is on the base. A red or cancelled release run says nothing
 * about the base, so only green ones are listed. Null when the runs cannot be
 * read. One Actions read.
 */
export function greenReleaseRuns(run: Runner, project: CIProject) {
  const { repo, base, workflow } = project;
  const query = new URLSearchParams({
    event: 'workflow_dispatch',
    status: 'success',
    per_page: '100',
  });
  const runs = actionData<{ workflow_runs: CIRun[] }>(
    run,
    repo,
    `workflows/${workflow}/runs?${query}`,
  )?.workflow_runs;
  if (!Array.isArray(runs)) return null;
  return runs.filter(
    (item) =>
      item &&
      isId(item.id) &&
      item.path === `.github/workflows/${workflow}` &&
      isRelease(item) &&
      typeof item.head_branch === 'string' &&
      item.head_branch !== base &&
      RELEASE_REF.test(item.head_branch) &&
      commit.test(item.head_sha) &&
      item.status === 'completed' &&
      item.conclusion === 'success' &&
      Number.isFinite(Date.parse(item.created_at)) &&
      Number.isFinite(Date.parse(item.updated_at)),
  );
}

/** A job's lane: its name without a shard suffix (`checks-real-stack (2)`). */
const lane = (name: string) => name.replace(/ \(\d+\)$/u, '');

/** The lanes with a successful job in a run, or null when its whole job list cannot be read. */
function passedLanes(run: Runner, repo: string, id: number) {
  const listed = actionData<{
    total_count: number;
    jobs: { name: string; conclusion: string | null }[];
  }>(run, repo, `runs/${id}/jobs?filter=latest&per_page=100`);
  if (!Array.isArray(listed?.jobs) || listed.total_count !== listed.jobs.length)
    return null;
  return new Set(
    listed.jobs
      .filter(
        (job) => typeof job?.name === 'string' && job.conclusion === 'success',
      )
      .map((job) => lane(job.name)),
  );
}

/**
 * Whether a release run passed every lane a green full run of the base
 * passed: a release dispatch can skip lanes the safety net runs (a release
 * Full CI skips `checks-real-stack`, which the safety net dispatches with
 * `real-stack=true`), and then it is no green full run. False when either job
 * list cannot be read whole, or the reference passed no lane. Two Actions reads.
 */
export function coversFullRun(
  run: Runner,
  repo: string,
  release: number,
  reference: number,
): boolean {
  const required = passedLanes(run, repo, reference);
  if (!required?.size) return false;
  const passed = passedLanes(run, repo, release);
  return !!passed && [...required].every((name) => passed.has(name));
}

/**
 * The release runs that can stand for a green full run of the base: a commit
 * at or after the newest commit any other full run tested (`newest`, a
 * position in the base's first-parent history, newest first), so an older
 * commit that passes late says nothing about the base now; and every lane the
 * reference green full run passed (`covers`).
 */
export function standingReleases<T extends { head_sha: string }>(
  releases: T[],
  history: readonly string[],
  others: readonly string[],
  covers: (release: T) => boolean,
): T[] {
  const position = new Map(history.map((sha, index) => [sha, index]));
  const newest = Math.min(
    Number.POSITIVE_INFINITY,
    ...others.flatMap((sha) => (position.has(sha) ? [position.get(sha)!] : [])),
  );
  return releases.filter((release) => {
    const at = position.get(release.head_sha);
    return at !== undefined && at <= newest && covers(release);
  });
}

/**
 * The base's dispatches and the release branches' active Full CI runs, for
 * `releaseHold`; null when either cannot be read. `dispatches` is the base's
 * list when the caller already read it.
 */
export function releaseHoldRuns(
  run: Runner,
  project: CIProject,
  dispatches: CIRun[] | null = mainCIRuns(run, project, 'workflow_dispatch'),
) {
  const branches = dispatches && releaseBranchRuns(run, project);
  return dispatches && branches ? [...dispatches, ...branches] : null;
}

export const isRelease = (run: CIRun) =>
  run.event === 'workflow_dispatch' && run.display_title === 'Full CI';
/** A release branch (`release/N`) or a release tag (`release-N`). */
const RELEASE_REF = /^release[/-]/;
/**
 * A release-candidate run: a `Full CI` dispatch, or any dispatch of the CI
 * workflow on a release branch or tag, whatever its title. The release flow's
 * incremental re-verification dispatches smaller runs under other titles
 * (issue 505, fold-in 7).
 */
export const isReleaseCandidate = (run: CIRun) =>
  isRelease(run) ||
  (run.event === 'workflow_dispatch' &&
    typeof run.head_branch === 'string' &&
    RELEASE_REF.test(run.head_branch));
export const isNightly = (run: CIRun) =>
  run.event === 'schedule' ||
  (run.event === 'workflow_dispatch' &&
    run.display_title === 'Nightly full CI');

export const isSafetyNet = (run: CIRun) =>
  run.event === 'workflow_dispatch' &&
  run.display_title === 'Main CI safety net';

export const RELEASE_STATE_UNREADABLE = 'release priority could not be read';

/**
 * Why a heavy full run of the given kind waits for another: the factory starts
 * at most one heavy full run on the base at a time. A release full run goes
 * first (`releaseHold`), then the main CI safety net, then the nightly, so the
 * nightly waits for an active safety net and the safety net for an active
 * nightly. One installation ran the nightly, the safety net and a release
 * run at once for three and a half hours on 2026-12-20, and pull
 * request checks slowed from 27 to 94 minutes at the 90th percentile. Runs
 * that cannot be read hold nothing here; the release check decides those.
 */
export function heavyRunHold(
  runs: CIRun[] | null,
  kind: 'nightly' | 'safety-net',
): string | null {
  const other = kind === 'nightly' ? isSafetyNet : isNightly;
  const active = runs?.find((run) => other(run) && run.status !== 'completed');
  if (!active) return null;
  return `${kind === 'nightly' ? 'main CI safety net' : 'nightly full CI'} run ${active.id} is active`;
}

/**
 * A run of the CI workflow on the base, from a push or a dispatch, still
 * queued or in progress for the commit a new full run would test. The safety
 * net dispatched a second full run on 2026-12-21 for a commit whose push run
 * had queued half an hour before. Runs that cannot be read hold nothing here.
 */
export function headRunHold(
  runs: CIRun[] | null,
  head: string | undefined,
): string | null {
  if (!head) return null;
  const active = runs?.find(
    (run) => run.head_sha === head && run.status !== 'completed',
  );
  return active
    ? `${active.event} run ${active.id} is ${active.status} for ${head.slice(0, 9)}`
    : null;
}

/** The file a project's release tool keeps while a release is open. */
export const RELEASE_WINDOW_FILE = 'release-window.json';
/** However its file reads, a window holds at most this long after it was last written. */
export const RELEASE_WINDOW_MAX_MS = 12 * 60 * 60_000;
/** A window file written further in the future than this holds nothing. */
const RELEASE_WINDOW_SKEW_MS = 10 * 60_000;

/**
 * Why the full runs wait for an open release window, or null: the project's
 * release tool writes `release-window.json` in the factory home (name, branch,
 * opened, expires) on cut and refreshes it on each step until deploy or
 * `window close` removes it. A safety net started in the gap between two
 * attempts of a release run, and another held a release candidate for over
 * two hours (release 25). The window holds until its `expires`, but never
 * more than RELEASE_WINDOW_MAX_MS after the file was last written, so a
 * forgotten or damaged file cannot hold the safety net for long; a damaged
 * one holds until then too, since the release tool meant a window.
 */
export function releaseWindowHold(root: string, now: Date): string | null {
  const file = join(root, RELEASE_WINDOW_FILE);
  let mtime: number;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    return null;
  }
  // A write time further ahead than clock skew explains is not trusted to
  // extend the hold (as heavy-runs.ts treats a record from the future); a
  // small skew counts from now, so the hold never outlasts 12 hours.
  if (mtime > now.getTime() + RELEASE_WINDOW_SKEW_MS) return null;
  const written = Math.min(mtime, now.getTime());
  const latest = written + RELEASE_WINDOW_MAX_MS;
  if (!(now.getTime() < latest)) return null;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // Present but unreadable (a permission or a directory): the release tool
    // meant a window, so it holds as a damaged file does, below.
  }
  let window: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      window = parsed as Record<string, unknown>;
  } catch {
    // Damaged: held below until the file is RELEASE_WINDOW_MAX_MS old.
  }
  const expires =
    typeof window?.expires === 'string' ? Date.parse(window.expires) : NaN;
  if (!Number.isFinite(expires))
    return `release window file ${RELEASE_WINDOW_FILE} unreadable (written ${new Date(written).toISOString()})`;
  if (!(now.getTime() < Math.min(expires, latest))) return null;
  const name =
    typeof window?.name === 'string' && /^[\w./-]{1,40}$/.test(window.name)
      ? window.name
      : 'unnamed';
  return `release window ${name} open until ${new Date(Math.min(expires, latest)).toISOString()}`;
}

/** The window hold's reason less its end time, so a refresh of `expires` is the same hold. */
export const releaseWindowKey = (reason: string) =>
  reason.replace(/ open until \S+$/, '').replace(/ \(written \S+\)$/, '');

/**
 * Why the main CI safety net waits for a release: the release tool's open
 * window first, whatever the project declares and with no GitHub read, then,
 * for a project that declares release priority, Mergify's freeze and the
 * active release-candidate runs. `freeze` and `runs` are read only when
 * needed.
 */
export function safetyNetReleaseHold(options: {
  root: string;
  now: Date;
  releasePriority: boolean;
  freeze: () => boolean | null;
  runs: () => CIRun[] | null;
}): string | null {
  const window = releaseWindowHold(options.root, options.now);
  if (window) return window;
  if (!options.releasePriority) return null;
  const frozen = options.freeze();
  return releaseHold(frozen === true ? null : options.runs(), frozen);
}

export function releaseHold(runs: CIRun[] | null, frozen: boolean | null) {
  if (frozen === true) return 'Mergify release freeze';
  const active = runs?.find(
    (run) => isReleaseCandidate(run) && run.status !== 'completed',
  );
  if (active) return `release full CI run ${active.id}`;
  if (frozen === null || runs === null) return RELEASE_STATE_UNREADABLE;
  return null;
}

interface CIJob {
  id: number;
  status: string;
  runner_id: number | null;
  runner_name: string | null;
  created_at: string;
}

function jobs(run: Runner, repo: string, id: number): CIJob[] {
  const listed = actionData<{ jobs: CIJob[] }>(
    run,
    repo,
    `runs/${id}/jobs?filter=latest&per_page=100`,
  )?.jobs;
  return Array.isArray(listed) ? listed : [];
}

interface Registration {
  id: number;
  busy: boolean;
  labels: { name: string }[];
}

function occupiedReleaseRunners(run: Runner, repo: string) {
  const variable = actionData<{ value: string }>(
    run,
    repo,
    'variables/RELEASE_CI_RUNNER',
  );
  try {
    const labels: unknown = JSON.parse(variable?.value ?? '');
    if (
      !Array.isArray(labels) ||
      labels.length === 0 ||
      labels.some((label) => typeof label !== 'string')
    )
      return null;
    const required = labels.map((label: string) => label.toLowerCase());
    const busy = new Set<number>();
    for (let page = 1; page <= 10; page++) {
      const result = actionData<{
        total_count: number;
        runners: Registration[];
      }>(run, repo, `runners?per_page=100&page=${page}`);
      if (!Array.isArray(result?.runners)) return null;
      for (const runner of result.runners) {
        if (
          runner?.busy === true &&
          isId(runner.id) &&
          Array.isArray(runner.labels) &&
          required.every((label) =>
            runner.labels.some(
              (entry) =>
                typeof entry?.name === 'string' &&
                entry.name.toLowerCase() === label,
            ),
          )
        )
          busy.add(runner.id);
      }
      if (page * 100 >= result.total_count) return busy;
    }
  } catch {
    // Send the queue alert even when this repo cannot expose its runner pool.
  }
  return null;
}

function holderList(
  run: Runner,
  { repo, base, workflow }: CIProject,
  readJobs: (id: number) => CIJob[],
): { text: string; holderRuns: Set<number> } {
  const holderRuns = new Set<number>();
  const busy = occupiedReleaseRunners(run, repo);
  if (!busy) return { text: 'unavailable', holderRuns };
  if (busy.size === 0) return { text: 'none reported busy', holderRuns };
  const active = actionData<{ workflow_runs: CIRun[] }>(
    run,
    repo,
    'runs?status=in_progress&per_page=100',
  )?.workflow_runs;
  if (!Array.isArray(active)) return { text: 'unavailable', holderRuns };
  const holders: string[] = [];
  // Bound the extra REST reads to a stalled release, prioritizing base CI.
  const isBaseCI = (item: CIRun) =>
    item.head_branch === base && item.path === `.github/workflows/${workflow}`;
  const candidates = active.filter((item) => item && isId(item.id));
  candidates.sort((a, b) => Number(isBaseCI(b)) - Number(isBaseCI(a)));
  for (const item of candidates.slice(0, 25)) {
    for (const job of readJobs(item.id)) {
      if (
        job?.status !== 'in_progress' ||
        !isId(job.id) ||
        !isId(job.runner_id) ||
        !busy.delete(job.runner_id)
      )
        continue;
      holderRuns.add(item.id);
      let kind = 'other';
      if (isBaseCI(item)) {
        if (isRelease(item)) kind = 'release';
        else if (isNightly(item)) kind = 'nightly';
        else if (item.display_title === 'Main CI safety net')
          kind = 'safety-net';
        else if (item.event === 'push') kind = 'main-push';
      }
      holders.push(
        `${kind} run:${item.id} job:${job.id} runner:${job.runner_id}`,
      );
    }
    if (busy.size === 0) break;
  }
  if (busy.size) holders.push(`${busy.size} busy runner(s) with unknown jobs`);
  return { text: holders.join(', '), holderRuns };
}

export interface ReleaseQueueOptions {
  perRun?: boolean;
  waitMin?: number;
  skipOwnHolders?: boolean;
}

export function releaseQueueLines(
  run: Runner,
  project: CIProject,
  runs: CIRun[] | null,
  now: Date,
  options: ReleaseQueueOptions = {},
): string[] {
  const perRun = options.perRun ?? true;
  const waitMs = (options.waitMin ?? 30) * 60_000;
  const skipOwnHolders = options.skipOwnHolders ?? true;
  const cache = new Map<number, CIJob[]>();
  const readJobs = (id: number) => {
    const listed = cache.get(id) ?? jobs(run, project.repo, id);
    cache.set(id, listed);
    return listed;
  };
  let holders: { text: string; holderRuns: Set<number> } | undefined;
  const lines: string[] = [];
  for (const release of runs ?? []) {
    if (
      !isRelease(release) ||
      release.status === 'completed' ||
      now.getTime() - Date.parse(release.created_at) <= waitMs
    )
      continue;
    const waiting: { id: number; waited: number }[] = [];
    for (const job of readJobs(release.id)) {
      if (
        job?.status !== 'queued' ||
        !isId(job.id) ||
        job.runner_name ||
        isId(job.runner_id)
      )
        continue;
      const waited = now.getTime() - Date.parse(job.created_at);
      if (!Number.isFinite(waited) || waited <= waitMs) continue;
      waiting.push({ id: job.id, waited });
    }
    if (!waiting.length) continue;
    holders ??= holderList(run, project, readJobs);
    if (skipOwnHolders && holders.holderRuns.has(release.id)) continue;
    if (perRun) {
      const longest = Math.max(...waiting.map((job) => job.waited));
      const count = `${waiting.length} ${waiting.length === 1 ? 'job' : 'jobs'}`;
      lines.push(
        `ACTION release-runner-wait run:${release.id} queued ${Math.floor(longest / 60_000)} (${count}), release pool holders: ${holders.text}`,
      );
    } else {
      for (const job of waiting)
        lines.push(
          `ACTION release-runner-wait job:${job.id} queued ${Math.floor(job.waited / 60_000)} release run:${release.id}, release pool holders: ${holders.text}`,
        );
    }
  }
  return lines;
}
