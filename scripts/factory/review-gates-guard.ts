// The merge job's side of the review-gates check (issue 5,
// docs/plans/review-gates-check.md). While the merge queue is on, the job
// posts a queue command only on a head whose `Review gates` check from the
// review-gates app passed, asks the publisher (.github/workflows/
// review-gates.yml) to judge a head again when that check is missing or
// failing on a head the job admits, and refreshes every passing check once the
// queue is frozen or switched off. Each pass it also reads the settings that
// keep the app's key out of every branch's reach (the `review-gates`
// environment and the default branch's ruleset), and admits nothing while
// they are not as the design requires.
import type { CheckRun } from './factory-merge.ts';
import type { GateCheckSettings, RequiredCheck } from './project-types.ts';

const short = (sha: string) => sha.slice(0, 8);

/** A read of `repos/<repo>/<path>`; throws when GitHub does not answer. */
export type GuardApi = <T>(path: string) => T;

/**
 * Why the settings guarding the app's key are not as the design requires, or
 * null: the environment is limited to exactly the base branch and refuses
 * administrators' bypass, and an active ruleset on the default branch keeps
 * its pull-request rule and `required` (Factory CI from GitHub Actions) with
 * no bypass actor. A read GitHub refuses throws, which the pass reports as a
 * fault, not as a changed setting.
 */
export function guardProblem(
  api: GuardApi,
  base: string,
  gate: Pick<GateCheckSettings, 'environment'>,
  required: RequiredCheck,
): string | null {
  const environment = api<{
    can_admins_bypass?: unknown;
    deployment_branch_policy?: {
      protected_branches?: unknown;
      custom_branch_policies?: unknown;
    } | null;
  }>(`environments/${encodeURIComponent(gate.environment)}`);
  if (environment.can_admins_bypass !== false)
    return `administrators may bypass the ${gate.environment} environment`;
  const policy = environment.deployment_branch_policy;
  if (
    !policy ||
    policy.protected_branches !== false ||
    policy.custom_branch_policies !== true
  )
    return `the ${gate.environment} environment is not limited to chosen branches`;
  const branches = api<{
    branch_policies?: { name?: unknown; type?: unknown }[];
  }>(
    `environments/${encodeURIComponent(gate.environment)}/deployment-branch-policies?per_page=100`,
  ).branch_policies;
  if (!Array.isArray(branches))
    throw new Error('deployment-branch-policies: not a list');
  if (
    branches.length !== 1 ||
    branches[0]?.name !== base ||
    (branches[0]?.type ?? 'branch') !== 'branch'
  )
    return `the ${gate.environment} environment's branches are not exactly ${base}`;
  const rulesets = api<
    { id?: unknown; target?: unknown; enforcement?: unknown }[]
  >('rulesets?per_page=100');
  if (!Array.isArray(rulesets)) throw new Error('rulesets: not a list');
  for (const listed of rulesets) {
    if (listed.target !== 'branch' || listed.enforcement !== 'active') continue;
    if (!Number.isSafeInteger(listed.id)) continue;
    const ruleset = api<{
      bypass_actors?: unknown[];
      conditions?: {
        ref_name?: { include?: unknown[]; exclude?: unknown[] };
      } | null;
      rules?: {
        type?: unknown;
        parameters?: {
          required_status_checks?: {
            context?: unknown;
            integration_id?: unknown;
          }[];
        };
      }[];
    }>(`rulesets/${String(listed.id)}`);
    // A ruleset covers the base when it names it in `include` (a pattern there
    // is not counted) and its `exclude` holds only plain refs of other
    // branches: an fnmatch pattern there (`refs/heads/*`) may match the base.
    const names = ['~DEFAULT_BRANCH', '~ALL', `refs/heads/${base}`];
    const refs = ruleset.conditions?.ref_name;
    const include = Array.isArray(refs?.include) ? refs.include : [];
    const exclude = Array.isArray(refs?.exclude) ? refs.exclude : [];
    if (!include.some((ref) => names.includes(String(ref)))) continue;
    if (
      !exclude.every((ref) => {
        const name = String(ref);
        return (
          /^refs\/heads\/[^*?[\]\\{}!]+$/.test(name) && !names.includes(name)
        );
      })
    )
      continue;
    const rules = Array.isArray(ruleset.rules) ? ruleset.rules : [];
    const guards =
      Array.isArray(ruleset.bypass_actors) &&
      ruleset.bypass_actors.length === 0 &&
      rules.some((rule) => rule.type === 'pull_request') &&
      rules.some(
        (rule) =>
          rule.type === 'required_status_checks' &&
          (rule.parameters?.required_status_checks ?? []).some(
            (check) =>
              check.context === required.name &&
              check.integration_id === required.app.id,
          ),
      );
    if (guards) return null;
  }
  return `no active ruleset on ${base} keeps its pull-request rule and ${required.name} with no bypass actor`;
}

/** The latest `Review gates` of the app on `head`, as the merge job reads check runs. */
export function latestGateRun(
  gate: Pick<GateCheckSettings, 'name' | 'app'>,
  runs: readonly CheckRun[],
  head: string,
): CheckRun | undefined {
  return runs
    .filter(
      (run) =>
        run.name === gate.name &&
        run.head_sha === head &&
        run.app?.id === gate.app.id &&
        run.app?.slug === gate.app.slug,
    )
    .sort((a, b) => b.id - a.id)[0];
}

/** Why the head's `Review gates` does not pass, or null. */
export function gateRunProblem(
  gate: Pick<GateCheckSettings, 'name'>,
  latest: CheckRun | undefined,
  head: string,
): string | null {
  if (!latest) return `${gate.name} has not run on ${short(head)}`;
  if (latest.status !== 'completed')
    return `${gate.name} is still running on ${short(head)}`;
  if (latest.conclusion !== 'success')
    return `${gate.name} is ${latest.conclusion ?? 'unknown'} on ${short(head)}`;
  return null;
}

/** The merge job asks the publisher again for one head at most this often. */
export const GATE_DISPATCH_EVERY_MS = 15 * 60_000;

/** Whether a dispatch for `head` is due, given the last one for the pull request. */
export function gateDispatchDue(
  last: { head: string; at: string } | undefined,
  head: string,
  now: Date,
): boolean {
  if (!last || last.head !== head) return true;
  const at = Date.parse(last.at);
  return !Number.isFinite(at) || now.getTime() - at >= GATE_DISPATCH_EVERY_MS;
}

/** The arguments of `gh` that ask the publisher to judge pull request `number` on the base. */
export function gateDispatchArgs(
  repo: string,
  base: string,
  gate: Pick<GateCheckSettings, 'workflow'>,
  number: number,
): string[] {
  return [
    'api',
    '--method',
    'POST',
    `repos/${repo}/actions/workflows/${encodeURIComponent(gate.workflow)}/dispatches`,
    '-f',
    `ref=${base}`,
    '-f',
    `inputs[pr]=${number}`,
  ];
}
