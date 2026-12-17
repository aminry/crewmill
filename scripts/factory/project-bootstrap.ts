import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// The installation location and the CI checkout are needed before the project
// exists. The checked-in config supplies the settings used to operate it.
export const FACTORY_HOME = '.local/share/crewmill';
export const FACTORY_SCRATCH = '.cache/crewmill';
export const FACTORY_CONFIG = '.config/crewmill';
export const CREWMILL_JOB_PREFIX = 'io.github.crewmill.';
export const FACTORY_CI = 'ci.yml';

export function productDirectory(checkout: string, env: NodeJS.ProcessEnv) {
  if (env.FACTORY_PRODUCT_DIR) return resolve(env.FACTORY_PRODUCT_DIR);
  const beside = resolve(checkout, '../product');
  const inside = resolve(checkout, 'product');
  if (basename(checkout) === 'app') return beside;
  return existsSync(inside) ? inside : beside;
}

export const PRODUCT_DIR = productDirectory(
  resolve(import.meta.dirname, '../..'),
  process.env,
);

export function gitEnvironment(source = process.env) {
  const env = { ...source };
  for (const name of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_INDEX_FILE',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
  ])
    delete env[name];
  return env;
}

/** `owner/name` of the repository a folder belongs to, from its origin remote. */
export function originRepo(cwd: string): string | null {
  try {
    const url = execFileSync(
      'git',
      ['-C', cwd, 'remote', 'get-url', 'origin'],
      {
        encoding: 'utf8',
        env: gitEnvironment(),
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    return (
      /^(?:https:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(
        url,
      )?.[1] ?? null
    );
  } catch {
    return null;
  }
}

export function installedFactoryRepo() {
  return originRepo(resolve(import.meta.dirname, '../..'))?.toLowerCase();
}

export function factoryJobPrefixes(repo = installedFactoryRepo()) {
  const owner = repo?.toLowerCase().split('/')[0];
  return [
    CREWMILL_JOB_PREFIX,
    ...(owner ? [`io.github.${owner}.crewmill.`] : []),
  ];
}

function runCheckoutGit(
  checkout: string,
  options: { maxBuffer: number; timeout?: number },
  args: string[],
) {
  return execFileSync(
    'git',
    ['--no-replace-objects', '-C', checkout, ...args],
    {
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'ignore'],
      ...options,
    },
  );
}

export function checkoutGitBytes(
  checkout: string,
  maxBuffer: number,
  ...args: string[]
) {
  return runCheckoutGit(checkout, { maxBuffer }, args);
}

export function checkoutGit(checkout: string, ...args: string[]) {
  return checkoutGitBytes(checkout, 256 * 1024, ...args).toString('utf8');
}

/** A Git call which is ended after `timeoutMs`, for a write that must not outlive its lock. */
export function checkoutGitWithin(
  checkout: string,
  timeoutMs: number,
  ...args: string[]
) {
  return runCheckoutGit(
    checkout,
    { maxBuffer: 256 * 1024, timeout: timeoutMs },
    args,
  ).toString('utf8');
}

export function defaultBranch(checkout: string) {
  try {
    const top = checkoutGit(checkout, 'rev-parse', '--show-toplevel').trim();
    if (realpathSync(checkout) !== realpathSync(top)) throw new Error();
  } catch {
    throw new Error('Missing or invalid Git checkout at ' + checkout);
  }

  const prefix = 'refs/remotes/origin/';
  let ref: string;
  let commit: string;
  try {
    ref = checkoutGit(
      checkout,
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
    ).trim();
    if (!ref.startsWith(prefix) || ref.slice(prefix.length) === 'HEAD')
      throw new Error();
    commit = checkoutGit(
      checkout,
      'rev-parse',
      '--verify',
      ref + '^{commit}',
    ).trim();
  } catch {
    throw new Error(
      'Cannot resolve the default-branch ref origin/HEAD in ' + checkout,
    );
  }
  return { ref, branch: ref.slice(prefix.length), commit };
}

/** A running or retired installation is protected in tests even without its config. */
export function hasInstalledFactory(root: string) {
  return (
    existsSync(resolve(root, 'app/scripts/factory/factory.ts')) ||
    (existsSync(resolve(root, 'events.jsonl')) &&
      ['product/.git', 'state.json', 'projects.json'].some((marker) =>
        existsSync(resolve(root, marker)),
      ))
  );
}

/**
 * Another default installation of this user, when the default home holds none
 * yet. It reads no project, so a stale or missing compatibility declaration
 * cannot hide one. Named installations run beside the default by design.
 */
export function otherDefaultInstallation(userHome = homedir()) {
  const home = join(userHome, FACTORY_HOME);
  const parent = dirname(home);
  if (hasInstalledFactory(home) || !existsSync(parent)) return undefined;
  return readdirSync(parent)
    .filter((name) => !name.startsWith(`${basename(home)}-`))
    .map((name) => join(parent, name))
    .find((root) => hasInstalledFactory(root));
}
