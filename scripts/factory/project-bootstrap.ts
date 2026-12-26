import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { enableFactoryCompileCache } from './compile-cache.ts';

// The installation location and the CI checkout are needed before the project
// exists. The checked-in config supplies the settings used to operate it.
export const FACTORY_HOME = '.local/share/crewmill';
export const FACTORY_SCRATCH = '.cache/crewmill';
export const FACTORY_CONFIG = '.config/crewmill';
export const CREWMILL_JOB_PREFIX = 'io.github.crewmill.';
export const FACTORY_CI = 'ci.yml';
export const refRecovery =
  'If the ref is wrong, run git fetch origin in the product checkout and retry.';

export function productDirectory(checkout: string, env: NodeJS.ProcessEnv) {
  if (env.FACTORY_PRODUCT_DIR) return resolve(env.FACTORY_PRODUCT_DIR);
  const beside = resolve(checkout, '../product');
  const inside = resolve(checkout, 'product');
  if (basename(checkout) === 'app') return beside;
  return existsSync(inside) ? inside : beside;
}

/** The running factory's own checkout: an installation's app, or a clone. */
const APP_ROOT = resolve(import.meta.dirname, '../..');

// Every factory process loads this module first: the modules it loads from
// here on are compiled once per checkout, not once per start (compile-cache.ts).
enableFactoryCompileCache(APP_ROOT);

export const PRODUCT_DIR = productDirectory(APP_ROOT, process.env);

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

// The installed app's origin does not change while a process runs, and
// `repositoryAfterRename` asks for it once per review row: without the cache a
// 1,700-row review queue ran a git command per row under the queue lock, about
// a minute per hold (issue 357).
let factoryRepo: { value: string | undefined } | undefined;

export function installedFactoryRepo() {
  factoryRepo ??= {
    value: originRepo(APP_ROOT)?.toLowerCase(),
  };
  return factoryRepo.value;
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

export interface DefaultBranch {
  /** `refs/remotes/origin/<branch>`, which `origin/HEAD` names. */
  ref: string;
  branch: string;
  commit: string;
}

const ORIGIN_HEAD = 'refs/remotes/origin/HEAD';
const ORIGIN_PREFIX = 'refs/remotes/origin/';

/**
 * The checkout's default branch: the branch `origin/HEAD` names and its commit.
 * One Git run reads the top folder, the commit and the branch, so the commit is
 * the branch's at one moment. Only when that run fails do three more runs find
 * which part failed, for the message that says how to recover.
 */
export function defaultBranch(checkout: string): DefaultBranch {
  let lines: string[] | undefined;
  try {
    lines = checkoutGit(
      checkout,
      'rev-parse',
      '--show-toplevel',
      ORIGIN_HEAD + '^{commit}',
      '--symbolic-full-name',
      ORIGIN_HEAD,
      '--',
    ).split('\n');
  } catch {
    return defaultBranchByParts(checkout);
  }
  const [top = '', commit = '', ref = ''] = lines;
  checkTopFolder(checkout, () => top);
  return branchOfOriginHead(checkout, ref, () => commit);
}

function checkTopFolder(checkout: string, top: () => string) {
  try {
    if (realpathSync(checkout) !== realpathSync(top())) throw new Error();
  } catch {
    throw new Error('Missing or invalid Git checkout at ' + checkout);
  }
}

function branchOfOriginHead(
  checkout: string,
  ref: string,
  commit: () => string,
): DefaultBranch {
  try {
    if (!ref.startsWith(ORIGIN_PREFIX) || ref === ORIGIN_HEAD)
      throw new Error();
    const resolved = commit();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(resolved)) throw new Error();
    return {
      ref,
      branch: ref.slice(ORIGIN_PREFIX.length),
      commit: resolved,
    };
  } catch {
    throw new Error(
      `Cannot resolve the default-branch ref origin/HEAD in ${checkout}. Run git fetch origin and git remote set-head origin --auto in that checkout.`,
    );
  }
}

// The same reads one by one, to name the one that fails.
function defaultBranchByParts(checkout: string): DefaultBranch {
  checkTopFolder(checkout, () =>
    checkoutGit(checkout, 'rev-parse', '--show-toplevel').trim(),
  );
  let ref = '';
  try {
    ref = checkoutGit(checkout, 'symbolic-ref', ORIGIN_HEAD).trim();
  } catch {
    // Named below, as an unresolvable origin/HEAD.
  }
  return branchOfOriginHead(checkout, ref, () =>
    checkoutGit(checkout, 'rev-parse', '--verify', ref + '^{commit}').trim(),
  );
}

let settingsTip: { branch?: DefaultBranch; error?: unknown } | undefined;

/**
 * The product checkout's default branch as this process reads its settings,
 * resolved once: the project file (project.ts) and the legacy files
 * (legacy-installation.ts) are each read once per process, and so all at one
 * commit of the branch, even while a fetch moves it.
 */
export function settingsBranch(): DefaultBranch {
  if (!settingsTip)
    try {
      settingsTip = { branch: defaultBranch(PRODUCT_DIR) };
    } catch (error) {
      settingsTip = { error };
    }
  if (settingsTip.error !== undefined) throw settingsTip.error;
  return settingsTip.branch!;
}

/**
 * Where project.ts reads the product checkout's project file: the running
 * app's commit for the factory's own project (ownProjectRevision), else the
 * default branch. Undefined when the branch does not resolve, so the loader
 * resolves it again and names the problem where it reads the file.
 */
export function settingsRevision():
  DefaultBranch | { branch: string; commit: string } | undefined {
  let tip: DefaultBranch;
  try {
    tip = settingsBranch();
  } catch {
    return undefined;
  }
  return ownProjectRevision(PRODUCT_DIR, APP_ROOT, tip) ?? tip;
}

/**
 * The commit to read a project's file at when the project is the factory's own
 * repository: the running app's commit, while it is on the checkout's default
 * branch. update.sh moves the product checkout at once but installs a release
 * only once its CI passes, so the newest project file can be one written for
 * the next release, which the running app may reject (it stopped every job of
 * that project until the release was installed by hand). Undefined reads the
 * default branch, as for every other project: also when the app's commit is not
 * on it, such as a development checkout, or the checkout is behind the app.
 * `tip` is the checkout's default branch when the caller has resolved it.
 */
export function ownProjectRevision(
  checkout: string,
  appRoot = APP_ROOT,
  tip?: DefaultBranch,
) {
  const repo =
    resolve(appRoot) === APP_ROOT
      ? installedFactoryRepo()
      : originRepo(appRoot)?.toLowerCase();
  if (!repo || originRepo(checkout)?.toLowerCase() !== repo) return undefined;
  let head: string;
  try {
    head = checkoutGit(
      appRoot,
      'rev-parse',
      '--verify',
      'HEAD^{commit}',
    ).trim();
  } catch {
    return undefined;
  }
  const loaded = tip ?? defaultBranch(checkout);
  if (head === loaded.commit) return undefined;
  try {
    checkoutGit(checkout, 'merge-base', '--is-ancestor', head, loaded.commit);
  } catch {
    return undefined;
  }
  return { branch: loaded.branch, commit: head };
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
