// Where an installation's project checkout may go: the checkout `install.sh`
// takes as FACTORY_PRODUCT_REPO and keeps as the installation's program root
// (`crewmill.programRoot`), which holds the program folder (handovers) and the
// builders' worktrees. Setup's `installation` step and `crewmill onboard --new`
// both refuse a place by these rules. The module reads no product checkout, so
// `crewmill onboard` can load it for a project that is not set up yet.
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { followed, readInstallations } from './installation-registry.ts';
import { defaultInstallationHome } from './installations-command.ts';

/** A checkout path as given (`~/` is the user's home) made absolute, or null when it is not absolute. */
export function checkoutPath(value: unknown, userHome: string): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const text = value.trim();
  const path =
    text === '~' || text.startsWith('~/')
      ? join(userHome, text.slice(1))
      : text;
  return isAbsolute(path) ? resolve(path) : null;
}

const inside = (path: string, folder: string) =>
  path === folder ||
  path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

export interface CheckoutPlaceRules {
  userHome: string;
  /** The factory scratch root, whose sweep refuses a root that holds the program's checkout (scratch.ts). */
  scratch: string;
  /** Installation homes, whose product checkout each update cleans. */
  homes: string[];
}

/**
 * Why a path cannot hold the project's checkout, or undefined when it can. The
 * path and the folders have their links followed, so a link into a refused
 * folder is refused too.
 */
export function refuseCheckout(
  value: unknown,
  rules: CheckoutPlaceRules,
): string | undefined {
  const given = checkoutPath(value, rules.userHome);
  if (given === null)
    return 'the checkout needs an absolute path (or one under ~/)';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(given))
    return 'the path has a control character';
  const path = followed(given);
  const scratch = followed(rules.scratch);
  if (inside(path, scratch) || inside(scratch, path))
    return `the checkout cannot be in or above the factory scratch root ${rules.scratch}, whose sweep would refuse it`;
  for (const home of rules.homes.filter(Boolean)) {
    const real = followed(home);
    if (inside(path, real) || inside(real, path))
      return `the checkout cannot be in or above the installation home ${home}, whose product checkout each update cleans`;
  }
  if (path === followed(rules.userHome))
    return 'the checkout cannot be your home folder';
  return undefined;
}

/**
 * Every installation home on this Mac: the default installation's and each
 * registered one's. A registry that cannot be read throws, so a place is never
 * checked against a list that left one out.
 */
export function installationHomes(
  userHome: string,
  exists: (path: string) => boolean,
): string[] {
  return [
    defaultInstallationHome({ home: userHome, exists }),
    ...readInstallations(userHome).installations.map((one) => one.home),
  ];
}

/**
 * The settings that point git at another repository, Git folder or config
 * than the folder it runs in. `install.sh` finds the program root with
 * `git -C <checkout> rev-parse --git-common-dir`, which honours them, so they
 * would make it keep another folder than the one that was checked. Settings
 * that only reach a remote (GIT_SSH_COMMAND, GIT_ASKPASS) stay.
 */
const REPOSITORY_SETTING =
  /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/;

/** The repository settings (REPOSITORY_SETTING) that are set in an environment, sorted. */
export function repositorySettings(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((key) => REPOSITORY_SETTING.test(key) && env[key] !== undefined)
    .sort();
}

/** An environment without the repository settings, for the installer and the clone. */
export function withoutRepositorySettings(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const key of repositorySettings(env)) delete next[key];
  return next;
}

/** Runs `git` with arguments and returns its exit code and output. */
export type GitRead = (args: string[]) => { code: number; stdout: string };

/**
 * The environment for reading a local checkout with `git`: none of the
 * caller's `GIT_*` settings (GIT_DIR, GIT_CONFIG and the rest), which would
 * point the read at another repository.
 */
export function gitReadEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const key of Object.keys(next))
    if (key.startsWith('GIT_')) delete next[key];
  return next;
}

/**
 * The folder `install.sh` keeps as the program root of a checkout
 * (`repository_of`: the folder holding its common Git folder). For a linked
 * worktree this is its main checkout, wherever that is. Null when it cannot be
 * read.
 */
export function programRootOf(path: string, git: GitRead): string | null {
  const read = git([
    '-C',
    path,
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  const common = read.stdout.trim();
  return read.code === 0 && common ? dirname(common) : null;
}

/**
 * Why an existing checkout cannot be the project's checkout, by the folder
 * `install.sh` would record for it (`programRootOf`), or undefined when it can.
 */
export function refuseProgramRoot(
  path: string,
  git: GitRead,
  rules: CheckoutPlaceRules,
): string | undefined {
  const root = programRootOf(path, git);
  if (root === null)
    return `the Git folder of ${path} cannot be read, so the folder the installation would keep is unknown`;
  if (followed(root) === followed(path)) return undefined;
  const why = refuseCheckout(root, rules);
  return why
    ? `${path} is a worktree of ${root}, which the installation would keep, and ${why}`
    : undefined;
}
