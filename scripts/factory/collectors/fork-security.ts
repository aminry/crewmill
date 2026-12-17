import { json, type Runner } from '../runner.ts';

interface Pull {
  number: number;
  privateFork: boolean;
  headRefOid: string;
  labels: { name: string }[];
}

interface Status {
  context: string;
  state: string;
  description?: string;
}

export const FORK_SECURITY_STATUS = 'Private fork security scan';
const description =
  'Security CI cannot run on this private fork. Request G6 review and submit through a branch in the base repository.';

function post(run: Runner, endpoint: string, payload: object): boolean {
  return (
    run('gh', ['api', '-X', 'POST', endpoint, '--input', '-'], {
      input: JSON.stringify(payload),
      timeoutMs: 15_000,
    }).code === 0
  );
}

/** Report absent coverage using the base repository's GitHub metadata only. */
export function reportForkSecurity(
  run: Runner,
  repository: string,
  g6Label: string,
  pulls: Pull[],
): string[] {
  const forks = pulls.filter(
    (pull) =>
      pull.privateFork &&
      Number.isSafeInteger(pull.number) &&
      pull.number > 0 &&
      /^[0-9a-f]{40}$/.test(pull.headRefOid),
  );
  if (!forks.length) return [];

  const repo = `repos/${repository}`;
  try {
    const policy = json<{ run_workflows_from_fork_pull_requests?: boolean }>(
      run,
      'gh',
      ['api', `${repo}/actions/permissions/fork-pr-workflows-private-repos`],
    );
    if (policy.run_workflows_from_fork_pull_requests === true) return [];
    if (policy.run_workflows_from_fork_pull_requests !== false)
      return ['could not establish the private-fork Actions policy'];
  } catch {
    return ['could not read the private-fork Actions policy'];
  }

  const errors: string[] = [];
  const reported = new Set<string>();
  for (const { number, headRefOid: head, labels } of forks) {
    if (
      !labels.some(({ name }) => name === g6Label) &&
      !post(run, `${repo}/issues/${number}/labels`, { labels: [g6Label] })
    )
      errors.push(`#${number}: could not apply the G6 label`);

    if (reported.has(head)) continue;
    try {
      const summary = json<{ statuses: Status[]; total_count: number }>(
        run,
        'gh',
        ['api', `${repo}/commits/${head}/status?per_page=100`],
      );
      const status = summary.statuses.find(
        ({ context }) => context === FORK_SECURITY_STATUS,
      );
      if (!status && summary.total_count > summary.statuses.length) {
        errors.push(`#${number}: could not read the complete security status`);
        continue;
      }
      if (
        (status?.state === 'failure' && status.description === description) ||
        post(run, `${repo}/statuses/${head}`, {
          state: 'failure',
          context: FORK_SECURITY_STATUS,
          description,
        })
      )
        reported.add(head);
      else errors.push(`#${number}: could not publish the security status`);
    } catch {
      errors.push(`#${number}: could not read the head's security status`);
    }
  }
  return errors;
}
