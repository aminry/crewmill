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

/** A contract target with the registry id it was made from. */
export interface ProjectTarget {
  /** The project's id in the registry, which names it on this Mac only. */
  id: string;
  target: ContractTarget;
}

export function projectTargets(
  registry: Registry | null,
  root: string,
  factoryRepo: string,
  originOf: (checkout: string) => string | null,
): ProjectTarget[] {
  if (!registry) return [];
  const targets: ProjectTarget[] = [];
  for (const entry of enabledProjects(registry)) {
    if (entry.repo.toLowerCase() === factoryRepo.toLowerCase()) continue;
    const checkout = projectCheckout(root, entry);
    // A project without a checkout still gets its number, and fails to fetch.
    const url =
      (existsSync(checkout) ? originOf(checkout) : null) ??
      `https://github.com/${entry.repo}.git`;
    targets.push({
      id: entry.id,
      target: {
        context: `Contract: project ${targets.length + 1}`,
        repo: entry.repo,
        url,
      },
    });
  }
  return targets;
}

export function targetsOf(
  registry: Registry | null,
  root: string,
  factoryRepo: string,
  originOf: (checkout: string) => string | null,
): ContractTarget[] {
  return projectTargets(registry, root, factoryRepo, originOf).map(
    ({ target }) => target,
  );
}

export function contractTargets(
  run: Runner,
  factoryRepo: string,
  env: NodeJS.ProcessEnv = process.env,
): ContractTarget[] {
  return installationTargets(run, factoryRepo, env).map(
    ({ target }) => target,
  );
}

/** The installation's targets with their ids (`crewmill contract local`). */
export function installationTargets(
  run: Runner,
  factoryRepo: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectTarget[] {
  const root = installationRoot(env);
  return projectTargets(readRegistry(root), root, factoryRepo, (checkout) => {
    const result = run('git', ['-C', checkout, 'remote', 'get-url', 'origin']);
    return result.code === 0 && result.stdout.trim()
      ? result.stdout.trim()
      : null;
  });
}
