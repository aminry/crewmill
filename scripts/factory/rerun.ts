export interface RunPage {
  total_count?: number;
  workflow_runs: {
    id: number;
    head_branch: string;
    head_repository: { full_name: string } | null;
    conclusion: string | null;
  }[];
}

interface RunIdentity {
  repo: string;
  workflow: string;
  event: string;
  branch: string;
  runId: number;
}

/**
 * A rerun keeps its id but can displace a waiting run even across heads.
 * Read the branch immediately before spending the retry. An incomplete
 * lookup throws so the next pass can try again.
 */
export function rerunPath(
  api: (path: string) => RunPage,
  log: (message: string) => void,
  { repo, workflow, event, branch, runId }: RunIdentity,
  target: 'all' | 'failed' | { job: number },
): string | null {
  if (!branch || !repo || !event) throw new Error('missing rerun identity');
  const query = new URLSearchParams({ branch, event, per_page: '100' });
  const seen = new Set<number>();
  // Filtered GitHub searches expose at most 1,000 results.
  for (let page = 1; page <= 10; page++) {
    if (page > 1) query.set('page', String(page));
    const { workflow_runs: runs, total_count: total } = api(
      `actions/workflows/${workflow}/runs?${query}`,
    );
    if (!Array.isArray(runs)) break;
    for (const run of runs) {
      if (!Number.isSafeInteger(run.id) || run.id <= 0 || seen.has(run.id))
        throw new Error('invalid workflow run listing');
      seen.add(run.id);
      if (run.id <= runId || run.conclusion === 'skipped') continue;
      if (!run.head_branch || !run.head_repository?.full_name)
        throw new Error('missing workflow run head');
      if (
        run.head_branch === branch &&
        run.head_repository.full_name === repo
      ) {
        log(`run ${runId} superseded by newer run ${run.id}; skipping rerun`);
        return null;
      }
    }
    if (total === seen.size || (total === undefined && runs.length < 100)) {
      if (typeof target === 'object') return `actions/jobs/${target.job}/rerun`;
      return target === 'failed'
        ? `actions/runs/${runId}/rerun-failed-jobs`
        : `actions/runs/${runId}/rerun`;
    }
    if (runs.length !== 100) break;
  }
  throw new Error(`incomplete workflow runs before rerunning ${runId}`);
}
