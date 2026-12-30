import { parse } from 'yaml';
import type { GateCheckSettings } from '../project-types.ts';
import type { Runner } from '../runner.ts';
import {
  checkProjectText,
  isPlainObject,
  PROJECT_FILE_PATH,
  readJson,
  readRepoFile,
  validRepo,
} from './github-read.ts';

const SHA = /^[a-f0-9]{40}$/;

function pinsMatch(
  queue: string,
  workflow: string,
  gate: GateCheckSettings,
): boolean {
  const rules: unknown = parse(queue, { schema: 'core' })?.queue_rules;
  const required = 'check-success = @' + gate.app.slug + '/' + gate.name;
  if (
    !Array.isArray(rules) ||
    !rules.length ||
    !rules.every(
      (rule) =>
        Array.isArray(rule?.queue_conditions) &&
        rule.queue_conditions.includes(required),
    )
  )
    return false;

  const publish = parse(workflow, { schema: 'core' })?.jobs?.publish;
  return (
    publish?.environment === gate.environment &&
    Array.isArray(publish.steps) &&
    publish.steps.some((step: unknown) => {
      if (!isPlainObject(step) || !isPlainObject(step.env)) return false;
      return (
        step.run === 'node scripts/ci/review-gates-publish.ts' &&
        step.env.CHECK_NAME === gate.name &&
        step.env.APP_ID === '${{ vars.REVIEW_GATES_APP_ID }}' &&
        step.env.APP_KEY === '${{ secrets.REVIEW_GATES_APP_KEY }}'
      );
    })
  );
}

// A new verdict can supersede an earlier one on the same disposable head.
// Read all runs and require the actual publisher on both observations.
function observed(
  data: unknown,
  gate: GateCheckSettings,
  head: string,
  conclusion: string,
  since: number,
): boolean {
  if (
    !isPlainObject(data) ||
    !Array.isArray(data.check_runs) ||
    data.total_count !== data.check_runs.length
  )
    return false;
  const checks = data.check_runs.filter((run) => run?.name === gate.name);
  return (
    checks.every(
      (run) =>
        run.head_sha === head &&
        run.app?.id === gate.app.id &&
        run.app.slug === gate.app.slug &&
        run.app.permissions?.checks === 'write' &&
        Object.keys(run.app.permissions).every(
          (key) =>
            key === 'checks' ||
            (key === 'metadata' && run.app.permissions.metadata === 'read'),
        ),
    ) &&
    checks.some(
      (run) =>
        run.status === 'completed' &&
        run.conclusion === conclusion &&
        typeof run.completed_at === 'string' &&
        Date.parse(run.completed_at) >= since &&
        Date.parse(run.completed_at) <= Date.now(),
    )
  );
}

/** Read only. A missing pin can also mean an interrupted installation. */
export function publisherProblem(
  run: Runner,
  repo: string,
  passing: string,
  failing: string,
): string | null {
  if (
    !validRepo(repo) ||
    !SHA.test(passing) ||
    !SHA.test(failing) ||
    passing === failing
  )
    return 'supply a repository and two distinct full head SHAs';
  const root = 'repos/' + repo;
  function get(path: string) {
    const result = readJson(run, ['api', path]);
    return result.ok && isPlainObject(result.data) ? result.data : null;
  }
  const main = get(root + '/commits/main')?.sha;
  if (typeof main !== 'string' || !SHA.test(main)) return 'cannot verify main';
  const project = readRepoFile(run, repo, main, PROJECT_FILE_PATH);
  if (project.state !== 'file') return 'cannot read the project on main';
  const config = checkProjectText(project.text, repo, 'main', 'ignore').config;
  const gate = config?.factory.gateCheck;
  if (!gate || config.factory.repo !== repo)
    return 'verify the project App pin and any prior registration manually';
  const environment =
    root + '/environments/' + encodeURIComponent(gate.environment);
  const variable = get(environment + '/variables/REVIEW_GATES_APP_ID');
  const key = get(environment + '/secrets/REVIEW_GATES_APP_KEY');
  if (
    variable?.value !== String(gate.app.id) ||
    key?.name !== 'REVIEW_GATES_APP_KEY' ||
    typeof variable.updated_at !== 'string' ||
    typeof key.updated_at !== 'string'
  )
    return 'check the environment App ID and key metadata';
  // An old check says nothing about a rotated key or a changed App ID.
  const since = Math.max(
    Date.now() - 24 * 60 * 60_000,
    Date.parse(variable.updated_at),
    Date.parse(key.updated_at),
  );
  const queue = readRepoFile(run, repo, main, '.mergify.yml');
  const workflow = readRepoFile(
    run,
    repo,
    main,
    '.github/workflows/' + gate.workflow,
  );
  if (queue.state !== 'file' || workflow.state !== 'file')
    return 'cannot read the queue or workflow';
  try {
    if (!pinsMatch(queue.text, workflow.text, gate))
      return 'queue or workflow pin mismatch';
  } catch {
    return 'cannot parse the queue or workflow';
  }
  for (const [head, conclusion] of [
    [passing, 'success'],
    [failing, 'failure'],
  ] as const) {
    const checks = get(
      root +
        '/commits/' +
        head +
        '/check-runs?filter=all&per_page=100&check_name=' +
        encodeURIComponent(gate.name),
    );
    if (!observed(checks, gate, head, conclusion, since))
      return 'cannot verify the ' + conclusion + ' check source';
  }
  return get(root + '/commits/main')?.sha === main
    ? null
    : 'main moved during verification';
}

export function publisherDoctor(
  run: Runner,
  args: readonly string[],
  out: (line: string) => void,
): number {
  const [repo, passing, failing] = args;
  if (args.length !== 3 || !repo || !passing || !failing) {
    out(
      'usage: crewmill doctor --publisher <owner/repo> <passing-sha> <failing-sha>',
    );
    return 2;
  }
  const problem = publisherProblem(run, repo, passing, failing);
  if (problem) {
    out('Stop for manual repair before registration. ' + problem);
    return 1;
  }
  out('Reuse the existing Review gates App. Both check sources verified.');
  return 0;
}
