import { dirname, isAbsolute, join, resolve } from 'node:path';
import { checkoutGit, PRODUCT_DIR } from './project-bootstrap.ts';

/** Where the builder worktrees live after the factory product checkout is isolated. */
export function productWorktreeRepository(checkout = PRODUCT_DIR) {
  let root: string;
  try {
    root = checkoutGit(
      checkout,
      'config',
      '--local',
      '--get',
      'crewmill.programRoot',
    ).trim();
  } catch (error) {
    if ((error as { status?: number }).status === 1) return checkout;
    throw new Error(`Could not read crewmill.programRoot in ${checkout}`, {
      cause: error,
    });
  }
  if (!isAbsolute(root))
    throw new Error(`Expected an absolute crewmill.programRoot in ${checkout}`);
  return root;
}

/** Resolve the product's program data independently of the private roster. */
export function checkoutProgramDirectory(
  env: NodeJS.ProcessEnv,
  checkout: string,
  programDir: string,
) {
  if (env.FACTORY_PROGRAM_DIR) return resolve(env.FACTORY_PROGRAM_DIR);
  try {
    const common = checkoutGit(
      productWorktreeRepository(checkout),
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ).trim();
    return join(dirname(common), programDir);
  } catch {
    return null;
  }
}
