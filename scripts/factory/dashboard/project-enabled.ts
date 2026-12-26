// Whether the project a dashboard child process loaded is still the one the
// installation's registry enables: a process started for a project answers
// nothing once the project is disabled or moved. It gates every operation of
// the answer and chat processes, both of which write for the owner.
import type { Paths } from '../log.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';
import { projectCheckout, projectHome, readRegistry } from '../projects.ts';

export function projectStillEnabled(
  installation: string,
  repository: string,
  paths: Paths,
  env: NodeJS.ProcessEnv = process.env,
  productDir: string = PRODUCT_DIR,
) {
  const registry = readRegistry(installation);
  const id = env.FACTORY_PROJECT_ID;
  if (!registry) return !id;
  const entry = registry.projects.find((one) => one.id === id);
  return Boolean(
    entry?.enabled &&
    entry.repo.toLowerCase() === repository &&
    projectHome(installation, entry) === paths.root &&
    projectCheckout(installation, entry) === productDir,
  );
}
