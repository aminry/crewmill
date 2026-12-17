// Read Actions evidence from the configured CI workflow. Only its exact main
// Full CI dispatches take release priority. Push CI and background runs retain
// their own identities even when they all test the same SHA.
import type { Runner } from './runner.ts';

export interface CIProject {
  repo: string;
  base: string;
  workflow: string;
}

export interface CIRun {
  id: number;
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

export const isRelease = (run: CIRun) =>
  run.event === 'workflow_dispatch' && run.display_title === 'Full CI';
export const isNightly = (run: CIRun) =>
  run.event === 'schedule' ||
  (run.event === 'workflow_dispatch' &&
    run.display_title === 'Nightly full CI');

export const RELEASE_STATE_UNREADABLE = 'release priority could not be read';

export function releaseHold(runs: CIRun[] | null, frozen: boolean | null) {
  if (frozen === true) return 'Mergify release freeze';
  const active = runs?.find(
    (run) => isRelease(run) && run.status !== 'completed',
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
) {
  const busy = occupiedReleaseRunners(run, repo);
  if (!busy) return 'unavailable';
  if (busy.size === 0) return 'none reported busy';
  const active = actionData<{ workflow_runs: CIRun[] }>(
    run,
    repo,
    'runs?status=in_progress&per_page=100',
  )?.workflow_runs;
  if (!Array.isArray(active)) return 'unavailable';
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
  return holders.join(', ');
}

export function releaseQueueLines(
  run: Runner,
  project: CIProject,
  runs: CIRun[] | null,
  now: Date,
): string[] {
  const cache = new Map<number, CIJob[]>();
  const readJobs = (id: number) => {
    const listed = cache.get(id) ?? jobs(run, project.repo, id);
    cache.set(id, listed);
    return listed;
  };
  let holders: string | undefined;
  const lines: string[] = [];
  for (const release of runs ?? []) {
    if (
      !isRelease(release) ||
      release.status === 'completed' ||
      now.getTime() - Date.parse(release.created_at) <= 600_000
    )
      continue;
    for (const job of readJobs(release.id)) {
      if (
        job?.status !== 'queued' ||
        !isId(job.id) ||
        job.runner_name ||
        isId(job.runner_id)
      )
        continue;
      const waited = now.getTime() - Date.parse(job.created_at);
      if (!Number.isFinite(waited) || waited <= 600_000) continue;
      holders ??= holderList(run, project, readJobs);
      lines.push(
        `ACTION release-runner-wait job:${job.id} queued ${Math.floor(waited / 60_000)} release run:${release.id}, release pool holders: ${holders}`,
      );
    }
  }
  return lines;
}
