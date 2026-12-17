// `crewmill project ...`: the installation's list of projects, their priority
// order and caps, and the runner that serves each enabled project in turn.
//
//   crewmill project list [--json]
//   crewmill project add <id> <owner/repo> [--home <path>] [--max-sessions <n>] [--disabled]
//   crewmill project remove <id>                    stops serving it; its home stays on disk
//   crewmill project order <id>...                  every id, once, in the new priority order
//   crewmill project enable <id> | disable <id>
//   crewmill project cap [<id>] <n>|off             most builder sessions: the installation's, or one project's
//   crewmill project each -- <command> [args]...    run a command for each enabled project, in order
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadProjectSnapshot } from './project-file.ts';
import { withSecondSeats } from './project-roles.ts';
import {
  effectiveProjectConfig,
  operationsPath,
  readOperations,
} from './project-operations.ts';
import {
  enabledProjects,
  installationRoot,
  projectCheckout,
  projectEnv,
  projectHome,
  readRegistry,
  RegistryError,
  type Sibling,
  mutateRegistry,
  type ProjectEntry,
  type Registry,
} from './projects.ts';

export interface ProjectDeps {
  root: string;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  /** The session team and builder roles a project's reviewed settings name, or null. */
  seatsOf: (checkout: string, root: string) => Sibling | null;
  /** Runs a command with output lines passed to `line`; resolves its exit status. */
  exec: (
    command: string[],
    env: NodeJS.ProcessEnv,
    line: (text: string, stderr: boolean) => void,
  ) => Promise<number>;
}

/**
 * The session team (`project.team`) and builder roles (`builderSeats`) of a
 * project's reviewed settings, read the way every project's settings are: the
 * default branch's regular file, validated against the schema.
 */
export function reviewedSeats(checkout: string, root?: string): Sibling | null {
  try {
    const { config: defaults } = loadProjectSnapshot(checkout);
    const config = effectiveProjectConfig(
      defaults,
      root
        ? readOperations(
            operationsPath(root, defaults.product.repo),
            join(dirname(checkout), 'events.jsonl'),
          )
        : {},
    );
    return {
      team: config.project.team,
      roles: withSecondSeats(config.builderSeats).map(({ role }) => role),
    };
  } catch {
    return null;
  }
}

const execLines: ProjectDeps['exec'] = (command, env, line) =>
  new Promise((done) => {
    const child = spawn(command[0]!, command.slice(1), {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const [stream, stderr] of [
      [child.stdout, false],
      [child.stderr, true],
    ] as const)
      createInterface({ input: stream }).on('line', (text) =>
        line(text, stderr),
      );
    child.on('error', (error) => {
      line(`could not start ${command[0]}: ${error.message}`, true);
      done(127);
    });
    child.on('close', (code) => done(code ?? 1));
  });

export function realProjectDeps(env = process.env): ProjectDeps {
  return {
    root: installationRoot(env),
    env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    seatsOf: reviewedSeats,
    exec: execLines,
  };
}

/**
 * The session teams of every project of this installation, for the desk: one
 * session is the Lead of all of them. Empty when it serves one project.
 */
export function installationTeams(
  env: NodeJS.ProcessEnv = process.env,
  seatsOf: ProjectDeps['seatsOf'] = reviewedSeats,
): string[] {
  const root = installationRoot(env);
  let registry: Registry | null;
  try {
    registry = readRegistry(root);
  } catch {
    return [];
  }
  return (registry?.projects ?? []).flatMap((entry) => {
    const seats = seatsOf(projectCheckout(root, entry), root);
    return seats ? [seats.team] : [];
  });
}

/**
 * The session team and builder roles of every other project, a disabled one
 * included while its builders may still run.
 * Two projects of one installation must not share a team label: their
 * sessions could not be told apart, so the one that is later is left out and
 * said so.
 */
export function siblingBuilders(
  registry: Registry,
  entry: ProjectEntry,
  deps: Pick<ProjectDeps, 'root' | 'seatsOf' | 'err'>,
): Sibling[] {
  const own = deps.seatsOf(projectCheckout(deps.root, entry), deps.root);
  const siblings: Sibling[] = [];
  // A disabled project's builders may still be running: they still count.
  for (const other of registry.projects) {
    if (other.id === entry.id) continue;
    const seats = deps.seatsOf(projectCheckout(deps.root, other), deps.root);
    if (!seats && !other.enabled) continue;
    if (!seats)
      deps.err(
        `crewmill project: the sessions of ${other.id} could not be read from its settings: they are not counted in the session cap`,
      );
    else if (own && seats.team === own.team)
      deps.err(
        `crewmill project: ${other.id} and ${entry.id} share the session team "${seats.team}": the installation's session cap cannot tell their builders apart`,
      );
    else siblings.push(seats);
  }
  return siblings;
}

/**
 * Runs `command` once for each project, in priority order, one after another
 * so an earlier project takes free capacity first. Each output line carries
 * the project's id. A project that fails does not stop the ones after it; the
 * result is the highest exit status.
 */
export async function runForProjects(
  registry: Registry,
  entries: ProjectEntry[],
  command: string[],
  deps: ProjectDeps,
  withTeams: boolean,
): Promise<number> {
  let worst = 0;
  for (const entry of entries) {
    const siblings = withTeams
      ? siblingBuilders(registry, entry, deps)
      : undefined;
    const env = projectEnv(registry, deps.root, entry, deps.env, siblings);
    const status = await deps.exec(command, env, (text, stderr) =>
      (stderr ? deps.err : deps.out)(`[${entry.id}] ${text}`),
    );
    if (status !== 0) {
      deps.err(`[${entry.id}] exited with status ${status}`);
      worst = Math.max(worst, status);
    }
  }
  return worst;
}

const withoutCap = <T extends { maxSessions?: number }>(value: T) => {
  const copy = { ...value };
  delete copy.maxSessions;
  return copy;
};

const USAGE =
  'usage: crewmill project list [--json] | add <id> <owner/repo> [--home <path>] [--max-sessions <n>] [--disabled] | remove <id> | order <id>... | enable <id> | disable <id> | cap [<id>] <n>|off | each -- <command>...';

function fail(deps: ProjectDeps, message: string) {
  deps.err(`crewmill project: ${message}`);
  return 1;
}

export async function projectCommand(
  args: string[],
  deps: ProjectDeps = realProjectDeps(),
): Promise<number> {
  const [verb, ...rest] = args;
  try {
    return await run(verb, rest, deps);
  } catch (error) {
    if (error instanceof RegistryError) return fail(deps, error.message);
    throw error;
  }
}

async function run(
  verb: string | undefined,
  rest: string[],
  deps: ProjectDeps,
): Promise<number> {
  const { root } = deps;
  const registry = readRegistry(root);
  const needed = (current: Registry | null): Registry => {
    if (!current)
      throw new RegistryError(
        `${root} has no projects.json: it serves one project. Add the first one with --home . to keep the project that is here`,
      );
    return current;
  };
  const named = (current: Registry, id: string | undefined) => {
    const entry = current.projects.find((one) => one.id === id);
    if (!entry)
      throw new RegistryError(
        `no project "${String(id).slice(0, 40)}": the projects are ${current.projects
          .map(({ id }) => id)
          .join(', ')}`,
      );
    return entry;
  };
  // Read, change and write the registry in one step under its lock.
  const change = (
    how: (current: Registry | null) => { next: Registry; message: string },
  ) =>
    mutateRegistry(
      root,
      (current) => {
        const { next, message } = how(current);
        return { next, result: message };
      },
      deps.env,
    );
  switch (verb) {
    case 'list': {
      if (rest.length > 1 || (rest[0] && rest[0] !== '--json'))
        return fail(deps, USAGE);
      if (!registry) {
        deps.out('one project (no projects.json)');
        return 0;
      }
      if (rest[0] === '--json') {
        deps.out(JSON.stringify(registry));
        return 0;
      }
      if (registry.maxSessions)
        deps.out(`installation cap: ${registry.maxSessions} builder sessions`);
      registry.projects.forEach((one, index) =>
        deps.out(
          `${index + 1}. ${one.id} ${one.repo} ${one.enabled ? 'enabled' : 'disabled'} home=${projectHome(root, one)}${one.maxSessions ? ` cap=${one.maxSessions}` : ''}`,
        ),
      );
      return 0;
    }
    case 'add': {
      const [id, repo, ...options] = rest;
      let home: string | undefined;
      let cap: number | undefined;
      let enabled = true;
      for (let i = 0; i < options.length; i++) {
        const option = options[i];
        if (option === '--home' && options[i + 1]) home = options[++i];
        else if (option === '--max-sessions' && options[i + 1])
          cap = Number(options[++i]);
        else if (option === '--disabled') enabled = false;
        else return fail(deps, USAGE);
      }
      if (!id || !repo) return fail(deps, USAGE);
      deps.out(
        change((current) => {
          if (!current && existsSync(join(root, 'product')) && home !== '.')
            throw new RegistryError(
              `${root} already serves a project: add it first, with --home . (anything else would leave it unserved)`,
            );
          const entry: ProjectEntry = {
            id,
            repo,
            home: home ?? join('projects', id),
            enabled,
            ...(cap === undefined ? {} : { maxSessions: cap }),
          };
          const next: Registry = {
            version: 1,
            ...(current?.maxSessions
              ? { maxSessions: current.maxSessions }
              : {}),
            projects: [...(current?.projects ?? []), entry],
          };
          if (!enabledProjects(next).length)
            throw new RegistryError(
              'the installation would have no enabled project: it would serve none',
            );
          return {
            next,
            message: `added ${id}: priority ${next.projects.length}, home ${projectHome(root, entry)}${enabled ? '' : ' (disabled)'}`,
          };
        }),
      );
      return 0;
    }
    case 'remove': {
      if (rest.length !== 1) return fail(deps, USAGE);
      deps.out(
        change((current) => {
          const target = named(needed(current), rest[0]);
          const projects = current!.projects.filter(
            (one) => one.id !== target.id,
          );
          const next: Registry = { ...current!, projects };
          if (!projects.length || !enabledProjects(next).length)
            throw new RegistryError(
              `${target.id} is the only ${projects.length ? 'enabled ' : ''}project: the installation would serve none`,
            );
          return {
            next,
            message: `removed ${target.id}: not served any more; its home ${projectHome(root, target)} is kept`,
          };
        }),
      );
      return 0;
    }
    case 'order': {
      deps.out(
        change((current) => {
          const ids = needed(current).projects.map(({ id }) => id);
          if (
            rest.length !== ids.length ||
            new Set(rest).size !== rest.length ||
            !ids.every((id) => rest.includes(id))
          )
            throw new RegistryError(
              `name every project once: ${ids.join(' ')}`,
            );
          return {
            next: {
              ...current!,
              projects: rest.map((id) => named(current!, id)),
            },
            message: `order: ${rest.join(' ')}`,
          };
        }),
      );
      return 0;
    }
    case 'enable':
    case 'disable': {
      if (rest.length !== 1) return fail(deps, USAGE);
      deps.out(
        change((current) => {
          const target = named(needed(current), rest[0]);
          const enabled = verb === 'enable';
          if (
            !enabled &&
            enabledProjects(current!).length === 1 &&
            target.enabled
          )
            throw new RegistryError(`${target.id} is the only enabled project`);
          return {
            next: {
              ...current!,
              projects: current!.projects.map((one) =>
                one.id === target.id ? { ...one, enabled } : one,
              ),
            },
            message: `${target.id}: ${verb}d`,
          };
        }),
      );
      return 0;
    }
    case 'cap': {
      const [first, second] = rest;
      const scoped = rest.length === 2;
      if (rest.length < 1 || rest.length > 2) return fail(deps, USAGE);
      const value = scoped ? second : first;
      const cap = value === 'off' ? undefined : Number(value);
      if (cap !== undefined && !Number.isInteger(cap)) return fail(deps, USAGE);
      deps.out(
        change((current) => {
          needed(current);
          if (!scoped) {
            const others = withoutCap(current!);
            return {
              next:
                cap === undefined ? others : { ...others, maxSessions: cap },
              message: `installation cap: ${cap ?? 'off'}`,
            };
          }
          const target = named(current!, first);
          return {
            next: {
              ...current!,
              projects: current!.projects.map((one) => {
                if (one.id !== target.id) return one;
                const others = withoutCap(one);
                return cap === undefined
                  ? others
                  : { ...others, maxSessions: cap };
              }),
            },
            message: `${target.id} cap: ${cap ?? 'off'}`,
          };
        }),
      );
      return 0;
    }
    case 'each': {
      if (rest[0] !== '--' || rest.length < 2) return fail(deps, USAGE);
      const current = needed(registry);
      return runForProjects(
        current,
        enabledProjects(current),
        rest.slice(1),
        deps,
        true,
      );
    }
    default:
      return fail(deps, USAGE);
  }
}
