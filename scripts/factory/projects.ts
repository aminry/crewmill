import { legacyInstallationIfValid } from './legacy-installation.ts';
// An installation can serve several projects. Each one is an instance exactly
// like a single-project installation (its own home with `product/`, the event
// log, the roster, the claims and the job state), and a registry lists them in
// priority order:
//
//   <installation>/projects.json
//   { "version": 1, "maxSessions": 6,
//     "projects": [ { "id": "shop", "repo": "acme/shop", "home": ".", "enabled": true, "maxSessions": 4 }, ... ] }
//
// Without the file the factory runs as it always did, for the one project in
// the home. This module reads and writes the registry and decides which
// project a command belongs to. It imports no project settings: a process
// serves one project, chosen before any of them is loaded.
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { FACTORY_HOME, hasInstalledFactory } from './project-bootstrap.ts';
import { installationName, withName } from './installation.ts';
import { withLock } from './lock.ts';

export interface ProjectEntry {
  id: string;
  repo: string;
  /** The project's home: absolute, or relative to the installation. */
  home: string;
  enabled: boolean;
  /** Most builder sessions this project may have at once. */
  maxSessions?: number;
}

export interface Registry {
  version: 1;
  /** Most builder sessions all the projects may have at once. */
  maxSessions?: number;
  /** In priority order: the first project is served first. */
  projects: ProjectEntry[];
}

export const ID = /^[a-z][a-z0-9-]{0,30}$/;
export const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export class RegistryError extends Error {}

export const registryPath = (root: string) => join(root, 'projects.json');

/** The installation's folder: the one that holds `projects.json`. */
export function installationRoot(env: NodeJS.ProcessEnv = process.env) {
  // A named installation's home carries its name (installation.ts).
  const name = installationName(env);
  return resolve(
    env.FACTORY_INSTALLATION_HOME ||
      env.FACTORY_HOME ||
      join(
        env.HOME || homedir(),
        name ? withName(FACTORY_HOME, name) : FACTORY_HOME,
      ),
  );
}

const positive = (value: unknown, what: string) => {
  if (
    !Number.isInteger(value) ||
    (value as number) < 1 ||
    (value as number) > 99
  )
    throw new RegistryError(`${what} must be a whole number from 1 to 99`);
  return value as number;
};

/** The registry as written, or throws when it is not a valid one. */
export function parseRegistry(text: string, root: string): Registry {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RegistryError('projects.json is not valid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new RegistryError('projects.json must hold an object');
  const { version, maxSessions, projects, ...extra } = body as Record<
    string,
    unknown
  >;
  if (version !== 1) throw new RegistryError('projects.json version must be 1');
  if (Object.keys(extra).length)
    throw new RegistryError(
      `projects.json has an unknown key: ${Object.keys(extra)[0]}`,
    );
  if (!Array.isArray(projects) || !projects.length)
    throw new RegistryError('projects.json must list at least one project');
  const seen = {
    id: new Set<string>(),
    repo: new Set<string>(),
    home: new Set<string>(),
  };
  const entries = projects.map((raw, index): ProjectEntry => {
    const at = `project ${index + 1}`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new RegistryError(`${at} must be an object`);
    const {
      id,
      repo,
      home,
      enabled,
      maxSessions: cap,
      ...others
    } = raw as Record<string, unknown>;
    if (Object.keys(others).length)
      throw new RegistryError(
        `${at} has an unknown key: ${Object.keys(others)[0]}`,
      );
    if (typeof id !== 'string' || !ID.test(id))
      throw new RegistryError(
        `${at}: id must be lowercase letters, digits and hyphens, starting with a letter`,
      );
    if (typeof repo !== 'string' || !REPO.test(repo))
      throw new RegistryError(`${id}: repo must be <owner>/<name>`);
    if (typeof home !== 'string' || !home)
      throw new RegistryError(`${id}: home must be a path`);
    if (!isAbsolute(home) && home.split(/[\\/]/).includes('..'))
      throw new RegistryError(`${id}: a relative home may not contain ..`);
    if (typeof enabled !== 'boolean')
      throw new RegistryError(`${id}: enabled must be true or false`);
    const folder = resolve(root, home);
    for (const [kind, value] of [
      ['id', id],
      ['repo', repo.toLowerCase()],
      ['home', folder],
    ] as const) {
      if (seen[kind].has(value))
        throw new RegistryError(`two projects share the ${kind} ${value}`);
      seen[kind].add(value);
    }
    return {
      id,
      repo,
      home,
      enabled,
      ...(cap === undefined
        ? {}
        : { maxSessions: positive(cap, `${id}: maxSessions`) }),
    };
  });
  return {
    version: 1,
    ...(maxSessions === undefined
      ? {}
      : { maxSessions: positive(maxSessions, 'maxSessions') }),
    projects: entries,
  };
}

/** The installation's registry, or null when it has none (one project). */
export function readRegistry(root: string): Registry | null {
  let text: string;
  try {
    text = readFileSync(registryPath(root), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return parseRegistry(text, root);
}

/** The path with its links followed as far as it exists, so a link or a missing leaf cannot hide the real home. */
function followed(path: string, depth = 0): string {
  if (depth > 16) return resolve(path);
  let rest = '';
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(current), rest);
    } catch {
      // Missing: a link to a missing target is followed by hand.
    }
    try {
      return join(
        followed(resolve(dirname(current), readlinkSync(current)), depth + 1),
        rest,
      );
    } catch {
      const parent = dirname(current);
      if (parent === current) return join(current, rest);
      rest = join(basename(current), rest);
      current = parent;
    }
  }
}

/**
 * A test never writes the real factory home, or a folder inside it, however
 * the registry is reached: `VITEST` on the given environment or on this
 * process counts, so a thin environment cannot get around it. This is the
 * check of `refuseRealFactoryHome` in log.ts, which this file cannot import:
 * it must load without a product checkout.
 */
function refuseRealHome(root: string, env: NodeJS.ProcessEnv) {
  if (!env.VITEST && !process.env.VITEST) return;
  const target = followed(root);
  const legacy = legacyInstallationIfValid();
  for (const home of new Set([userInfo().homedir, homedir()])) {
    for (const name of new Set([
      FACTORY_HOME,
      ...(legacy ? [legacy.home] : []),
    ])) {
      const base = followed(join(home, name));
      if (target === base || target.startsWith(`${base}${sep}`))
        throw new RegistryError(
          `refusing the real factory home (${base}) because VITEST is set`,
        );
    }
    // A named installation's home (`crewmill-<name>`) is as real as the default's.
    const shared = followed(join(home, dirname(FACTORY_HOME)));
    const first = target.slice(shared.length + 1).split(sep)[0]!;
    if (
      target.startsWith(`${shared}${sep}`) &&
      (first.startsWith(`${basename(FACTORY_HOME)}-`) ||
        hasInstalledFactory(join(shared, first)))
    )
      throw new RegistryError(
        `refusing the real factory home of an installation (${shared}) because VITEST is set`,
      );
  }
}

/**
 * Reads the registry, lets `change` return the next one (or throw), and
 * replaces the file atomically, all under the registry's lock so two commands
 * cannot lose each other's change.
 */
export function mutateRegistry<T>(
  root: string,
  change: (current: Registry | null) => { next: Registry; result: T },
  env: NodeJS.ProcessEnv = process.env,
): T {
  refuseRealHome(root, env);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  return withLock(join(root, 'projects.lock'), () => {
    const { next, result } = change(readRegistry(root));
    // Validate what is about to be written, not only what was read.
    const text = JSON.stringify(next, null, 2) + '\n';
    parseRegistry(text, root);
    const pending = `${registryPath(root)}.${process.pid}.tmp`;
    try {
      writeFileSync(pending, text, { mode: 0o600 });
      renameSync(pending, registryPath(root));
    } finally {
      rmSync(pending, { force: true });
    }
    return result;
  });
}

export const projectHome = (root: string, entry: ProjectEntry) =>
  resolve(root, entry.home);

export const projectCheckout = (root: string, entry: ProjectEntry) =>
  join(projectHome(root, entry), 'product');

/** The enabled projects, in priority order. */
export const enabledProjects = (registry: Registry) =>
  registry.projects.filter(({ enabled }) => enabled);

/** What the session cap needs of another project: its sessions' team label and its builder roles. */
export interface Sibling {
  team: string;
  roles: string[];
}

/**
 * The environment of a command that serves one project. `siblings` are the
 * other enabled projects' session teams and builder roles, which count towards
 * the installation's session cap; leave it out for a command that starts no
 * session.
 */
export function projectEnv(
  registry: Registry,
  root: string,
  entry: ProjectEntry,
  base: NodeJS.ProcessEnv,
  siblings?: Sibling[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of [
    'FACTORY_PROJECT_MAX_SESSIONS',
    'FACTORY_INSTALLATION_MAX_SESSIONS',
    'FACTORY_SIBLING_BUILDERS',
  ])
    delete env[name];
  env.FACTORY_INSTALLATION_HOME = root;
  env.FACTORY_HOME = projectHome(root, entry);
  env.FACTORY_PRODUCT_DIR = projectCheckout(root, entry);
  env.FACTORY_PROJECT_ID = entry.id;
  if (entry.maxSessions)
    env.FACTORY_PROJECT_MAX_SESSIONS = String(entry.maxSessions);
  if (registry.maxSessions)
    env.FACTORY_INSTALLATION_MAX_SESSIONS = String(registry.maxSessions);
  if (siblings) env.FACTORY_SIBLING_BUILDERS = JSON.stringify(siblings);
  return env;
}

/**
 * Whether an environment is already the one a project's run is started with
 * (projectEnv), so a command need not be started again. A command that starts
 * sessions also needs the other projects' builders (`needSiblings`).
 */
export function isProjectEnv(
  registry: Registry,
  root: string,
  entry: ProjectEntry,
  env: NodeJS.ProcessEnv,
  needSiblings: boolean,
): boolean {
  const same = (value: string | undefined, path: string) =>
    value !== undefined && resolve(value) === path;
  const number = (value: number | undefined) =>
    value === undefined ? undefined : String(value);
  return (
    env.FACTORY_PROJECT_ID === entry.id &&
    same(env.FACTORY_HOME, projectHome(root, entry)) &&
    same(env.FACTORY_INSTALLATION_HOME, root) &&
    same(env.FACTORY_PRODUCT_DIR, projectCheckout(root, entry)) &&
    env.FACTORY_PROJECT_MAX_SESSIONS === number(entry.maxSessions) &&
    env.FACTORY_INSTALLATION_MAX_SESSIONS === number(registry.maxSessions) &&
    (!needSiblings || env.FACTORY_SIBLING_BUILDERS !== undefined)
  );
}

export interface Selection {
  /** `--project <id>`, when the command line gave one. */
  flag?: string;
  env: NodeJS.ProcessEnv;
  /** The `owner/name` of the repository the current folder belongs to. */
  repoOf: () => string | null;
}

/**
 * The project a command belongs to, in this order: the command line, the
 * project a job or session was started for (FACTORY_PROJECT_ID), the project
 * whose repository the current folder belongs to, and the project whose home
 * FACTORY_HOME names (what the command wrappers set). Null when none does.
 */
export function chooseProject(
  registry: Registry,
  root: string,
  { flag, env, repoOf }: Selection,
): ProjectEntry | null {
  const named = (id: string) => {
    const entry = registry.projects.find((one) => one.id === id);
    if (!entry)
      throw new RegistryError(
        `no project "${id.slice(0, 40)}": the projects are ${registry.projects.map(({ id }) => id).join(', ')}`,
      );
    return entry;
  };
  if (flag) return named(flag);
  if (env.FACTORY_PROJECT_ID) return named(env.FACTORY_PROJECT_ID);
  const repo = repoOf()?.toLowerCase();
  const byRepo = repo
    ? registry.projects.find((one) => one.repo.toLowerCase() === repo)
    : undefined;
  if (byRepo) return byRepo;
  if (env.FACTORY_HOME) {
    const home = resolve(env.FACTORY_HOME);
    // The command wrappers set FACTORY_HOME to the installation's folder for
    // everyone. With several projects that names none of them, so it must not
    // pick the one whose home is that folder.
    if (home === root && registry.projects.length > 1) return null;
    return (
      registry.projects.find((one) => projectHome(root, one) === home) ?? null
    );
  }
  return null;
}
