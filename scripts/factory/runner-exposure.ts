// What keeps a fork's code off the factory's self-hosted runners: a public
// repository may have no self-hosted runner registered, since a fork's pull
// request runs the workflow file from its own branch and can name any label,
// and GitHub must ask a person before it runs any outside contributor's
// workflow (docs/contributing/ci.md, "What CI runs"). Neither is in a file the
// factory can test, so `crewmill doctor` reads both from GitHub for each
// repository the installation serves.
import { json, type Runner } from './runner.ts';

/** The fork-PR approval policy that asks before every outside contributor's run. */
export const FORK_APPROVAL = 'all_external_contributors';

export interface ExposureReport {
  ok: boolean;
  lines: string[];
}

/** Check each distinct repository; any one it cannot read counts as exposed. */
export function checkRunnerExposure(
  run: Runner,
  repositories: string[],
  missingIdentity?: string,
): ExposureReport {
  const lines: string[] = [];
  let ok = true;
  const seen = new Set<string>();
  for (const repository of repositories) {
    const key = repository.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const at = `repos/${repository}`;
    try {
      const { private: hidden } = json<{ private?: unknown }>(run, 'gh', [
        'api',
        at,
      ]);
      if (hidden === true) {
        lines.push(`runner exposure ${repository}: private, not checked`);
        continue;
      }
      if (hidden !== false) throw new Error('visibility unknown');
      if (key === missingIdentity?.toLowerCase())
        lines.push(
          `commit identity ${repository}: WARNING public repository without commitIdentity set`,
        );
      const problems: string[] = [];
      const { total_count: runners } = json<{ total_count?: unknown }>(
        run,
        'gh',
        ['api', `${at}/actions/runners?per_page=1`],
      );
      if (typeof runners !== 'number') throw new Error('runner count unknown');
      if (runners > 0)
        problems.push(
          `${runners} self-hosted runner(s) registered, which a fork's pull request can name`,
        );
      const { approval_policy: policy } = json<{ approval_policy?: unknown }>(
        run,
        'gh',
        ['api', `${at}/actions/permissions/fork-pr-contributor-approval`],
      );
      if (policy !== FORK_APPROVAL)
        problems.push(
          `fork pull request approval is ${typeof policy === 'string' ? policy : 'unknown'}, not ${FORK_APPROVAL}`,
        );
      if (problems.length === 0) {
        lines.push(
          `runner exposure ${repository}: public, no self-hosted runner, approval ${FORK_APPROVAL}`,
        );
      } else {
        ok = false;
        lines.push(
          `runner exposure ${repository}: ALERT public, ${problems.join('; ')}`,
        );
      }
    } catch (error) {
      ok = false;
      lines.push(
        `runner exposure ${repository}: ALERT could not check (${(error as Error).message})`,
      );
    }
  }
  return { ok, lines };
}
