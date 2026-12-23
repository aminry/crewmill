// Which projects' contract suites the factory's own pull requests run against
// (contract-runs.ts): every other enabled project of the installation, in the
// registry's priority order, each fetched from its own checkout's origin. The
// order names the public status, `Contract: project <n>`, so nothing public
// carries a project's name.
import { existsSync } from 'node:fs';
import type { ContractTarget } from './contract-runs.ts';
import {
  enabledProjects,
  installationRoot,
  projectCheckout,
  readRegistry,
  type Registry,
} from './projects.ts';
import type { Runner } from './runner.ts';

export function targetsOf(
  registry: Registry | null,
  root: string,
  factoryRepo: string,
  originOf: (checkout: string) => string | null,
): ContractTarget[] {
  if (!registry) return [];
  const targets: ContractTarget[] = [];
  for (const entry of enabledProjects(registry)) {
    if (entry.repo.toLowerCase() === factoryRepo.toLowerCase()) continue;
    const checkout = projectCheckout(root, entry);
    // A project without a checkout still gets its number, and fails to fetch.
    const url =
      (existsSync(checkout) ? originOf(checkout) : null) ??
      `https://github.com/${entry.repo}.git`;
    targets.push({
      context: `Contract: project ${targets.length + 1}`,
      repo: entry.repo,
      url,
    });
  }
  return targets;
}

export function contractTargets(
  run: Runner,
  factoryRepo: string,
  env: NodeJS.ProcessEnv = process.env,
): ContractTarget[] {
  const root = installationRoot(env);
  return targetsOf(readRegistry(root), root, factoryRepo, (checkout) => {
    const result = run('git', ['-C', checkout, 'remote', 'get-url', 'origin']);
    return result.code === 0 && result.stdout.trim()
      ? result.stdout.trim()
      : null;
  });
}
