// `crewmill project ...`: the installation's list of projects, their priority
// order and caps, and the runner that serves each enabled project in turn.
//
//   crewmill project list [--json]
//   crewmill project add <id> <owner/repo> [--home <path>] [--max-sessions <n>] [--disabled]
//   crewmill project remove <id>                    stops serving it; its home stays on disk
//   crewmill project order <id>...                  every id, once, in the new priority order
//   crewmill project enable <id> | disable <id>
//   crewmill project cap [<id>] <n>|off             most sessions: the installation's builder and review ones, or one project's builder ones
//   crewmill project each -- <command> [args]...    run a command for each enabled project, in order
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { closeSync, existsSync, openSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { capWarnings, type SessionLimits } from './cap-warnings.ts';
import { loadProjectSnapshot } from './project-file.ts';
import { checkoutGit, defaultBranch } from './project-bootstrap.ts';
import { withSecondSeats } from './project-roles.ts';
import {
  effectiveProjectConfig,
  operationsPath,
  readOperations,
  reviewSessionSettings,
} from './project-operations.ts';
import {
  claimCollectStart,
  enabledProjects,
  extendCollectStart,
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
import { readTickAccounting, writeTickAccounting } from './tick-metrics.ts';

export interface ProjectDeps {
  root: string;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  /** The session team and builder roles a project's reviewed settings name, or null. */
  seatsOf: (checkout: string, root: string) => Sibling | null;
  /** The session limits a project's reviewed settings give, or null. */
  limitsOf: (checkout: string, root: string) => SessionLimits | null;
  /** Whether the product is at its reviewed default branch after preparation. */
  preparedCheckout: (checkout: string) => boolean;
  /** Runs a command with output lines passed to `line`; resolves its exit status. */
  exec: (
    command: string[],
    env: NodeJS.ProcessEnv,
    line: (text: string, stderr: boolean) => void,
    accountingFd?: number,
  ) => Promise<number>;
}

/**
 * A project's reviewed settings, read the way every project's settings are:
 * the default branch's regular file, validated against the schema, with the
 * installation's operations applied when `root` is given. Null when unreadable.
 */
function reviewedConfig(checkout: string, root?: string) {
  try {
    const { config: defaults } = loadProjectSnapshot(checkout);
    return effectiveProjectConfig(
      defaults,
      root
        ? readOperations(
            operationsPath(root, defaults.product.repo),
            join(dirname(checkout), 'events.jsonl'),
          )
        : {},
    );
  } catch {
    return null;
  }
}

/**
 * The session team (`project.team`), builder roles (`builderSeats`) and review
 * roles (`review.roles`) of a project's reviewed settings.
 */
export function reviewedSeats(checkout: string, root?: string): Sibling | null {
  const config = reviewedConfig(checkout, root);
  return config
    ? {
        team: config.project.team,
        roles: withSecondSeats(config.builderSeats).map(({ role }) => role),
        reviewRoles: [
          config.review.roles.g5.label,
          config.review.roles.g6.label,
        ],
      }
    : null;
}

/**
 * The builder and review session limits of a project's reviewed settings,
 * the installation's operations applied (`crewmill config show`).
 */
export function reviewedLimits(
  checkout: string,
  root: string,
): SessionLimits | null {
  const config = reviewedConfig(checkout, root);
  return config
    ? {
        maxBuilderSessions: config.task.maxBuilderSessions,
        reviewSessions: reviewSessionSettings(config.review),
      }
    : null;
}

/** A project's session team and the roles of its standing seats. */
export interface ProjectTeam {
  team: string;
  /** Its report-only roles (`reportOnlyRoles`): the desk and the standing gates, open whether or not they work. */
  standing: string[];
}

/** The session team and standing seats of a project's reviewed settings. */
export function reviewedTeam(
  checkout: string,
  root?: string,
): ProjectTeam | null {
  const config = reviewedConfig(checkout, root);
  return config
    ? { team: config.project.team, standing: [...config.reportOnlyRoles] }
    : null;
}

/**
 * The session teams of every project of this installation, from the project
 * registry, with `own` (the project this process serves) first: the sessions
 * whose spending the usage projection learns from. A project whose settings
 * cannot be read, or that repeats a team already listed, adds nothing; without
 * a readable registry the installation is `own` alone.
 */
export function installationProjectTeams(
  own: ProjectTeam,
  env: NodeJS.ProcessEnv = process.env,
  read: (checkout: string, root: string) => ProjectTeam | null = reviewedTeam,
): ProjectTeam[] {
  const root = installationRoot(env);
  let registry: Registry | null = null;
  try {
    registry = readRegistry(root);
  } catch {
    // An invalid registry serves no project but this one.
  }
  const teams = [own];
  for (const entry of registry?.projects ?? []) {
    const one = read(projectCheckout(root, entry), root);
    if (one && !teams.some(({ team }) => team === one.team)) teams.push(one);
  }
  return teams;
}

const execLines: ProjectDeps['exec'] = (command, env, line, accountingFd) =>
  new Promise((done) => {
    const child = spawn(command[0]!, command.slice(1), {
      env,
      stdio: [
        'ignore',
        'pipe',
        'pipe',
        ...(accountingFd === undefined ? [] : [accountingFd]),
      ],
    });
    for (const [stream, stderr] of [
      [child.stdout!, false],
      [child.stderr!, true],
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
    limitsOf: reviewedLimits,
    preparedCheckout: (checkout) => {
      try {
        return (
          checkoutGit(checkout, 'rev-parse', 'HEAD').trim() ===
          defaultBranch(checkout).commit
        );
      } catch {
        return false;
      }
    },
    exec: execLines,
  };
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
 * The project registered before `entry` whose reviewed settings name the same
 * session team, if any. The team label is the boundary between the projects'
 * sessions (recycle's duplicate sweep, `crewmill send`, the session cap), and
 * it defaults to a slug of the repository's name (project-defaults.ts), so two
 * projects can come to share one without either file saying so: the later one
 * is then refused, and the earlier one runs as before.
 */
export function sharedTeam(
  registry: Registry,
  entry: ProjectEntry,
  deps: Pick<ProjectDeps, 'root' | 'seatsOf'>,
): { other: ProjectEntry; team: string } | undefined {
  const own = deps.seatsOf(projectCheckout(deps.root, entry), deps.root);
  if (!own) return undefined;
  const index = registry.projects.findIndex(({ id }) => id === entry.id);
  const other = registry.projects
    .slice(0, Math.max(index, 0))
    .find(
      (one) =>
        deps.seatsOf(projectCheckout(deps.root, one), deps.root)?.team ===
        own.team,
    );
  return other && { other, team: own.team };
}

/** The refusal a project whose session team an earlier one has gets. */
export const sharedTeamRefusal = (
  entry: ProjectEntry,
  shared: { other: ProjectEntry; team: string },
) =>
  `crewmill project: ${entry.id} is not run: ${shared.other.id}, which comes first, has its session team "${shared.team}"; set project.team in one of their project files`;

/** seatsOf, reading each project's settings once. */
function readOnce(seatsOf: ProjectDeps['seatsOf']): ProjectDeps['seatsOf'] {
  const read = new Map<string, Sibling | null>();
  return (checkout, root) => {
    if (!read.has(checkout)) read.set(checkout, seatsOf(checkout, root));
    return read.get(checkout)!;
  };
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
  deps = { ...deps, seatsOf: readOnce(deps.seatsOf) };
  for (const entry of entries) {
    const shared = sharedTeam(registry, entry, deps);
    if (shared) {
      deps.err(`[${entry.id}] ${sharedTeamRefusal(entry, shared)}`);
      worst = Math.max(worst, 1);
      continue;
    }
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

/** The collect tick has installation-wide preparation and merge passes.
 * Only the work between those phases can run independently by project.
 * Keep at most two projects' work in flight to limit concurrent API reads. */
export async function runCollectTick(
  registry: Registry,
  deps: ProjectDeps,
): Promise<number> {
  deps = { ...deps, seatsOf: readOnce(deps.seatsOf) };
  // A project whose session team an earlier one has runs no phase, as in
  // runForProjects: its runs would start in its environment, where no command
  // checks again.
  let refused = 0;
  const entries = enabledProjects(registry).filter((entry) => {
    const shared = sharedTeam(registry, entry, deps);
    if (shared) {
      deps.err(`[${entry.id}] ${sharedTeamRefusal(entry, shared)}`);
      refused = 1;
    }
    return !shared;
  });
  return Math.max(refused, await collectProjects(registry, entries, deps));
}

/** The collect tick of the projects that may run. */
async function collectProjects(
  registry: Registry,
  entries: ProjectEntry[],
  deps: ProjectDeps,
): Promise<number> {
  const env = { ...deps.env };
  delete env.FACTORY_COLLECT_ADMITTED;
  delete env.FACTORY_TICK_ACCOUNTING;
  deps = { ...deps, env };
  const scripts = join(deps.root, 'app', 'scripts', 'factory');
  const phaseScript = join(scripts, 'tick-phase-v1.sh');
  const serial = (admitted = false) =>
    runForProjects(
      registry,
      entries,
      ['bash', join(scripts, 'tick.sh')],
      admitted
        ? { ...deps, env: { ...deps.env, FACTORY_COLLECT_ADMITTED: '1' } }
        : deps,
      true,
    );
  if (entries.length <= 1) return serial();
  let started: number | undefined;
  const observedHomes: string[] = [];
  // A private descriptor carries only records written by the profiled CLI.
  // All child stdout/stderr, including diagnostics from hooks, remains logs.
  let accountingFd: number | undefined;
  let accountingReadFd: number | undefined;
  const exec = deps.exec;
  deps = {
    ...deps,
    exec: (command, env, line) =>
      accountingFd === undefined
        ? exec(command, env, line)
        : exec(
            command,
            { ...env, FACTORY_TICK_ACCOUNTING: '1' },
            line,
            accountingFd,
          ),
  };
  const begin = () => {
    started = claimCollectStart(deps.root, deps.env);
    if (started !== undefined) {
      const file = join(deps.root, `.collect-accounting-${randomUUID()}`);
      accountingFd = openSync(file, 'ax', 0o600);
      try {
        accountingReadFd = openSync(file, 'r');
      } finally {
        rmSync(file, { force: true });
      }
      return true;
    }
    deps.out(
      'collect: heavy passes paced (400 s minimum, shared GitHub budget)',
    );
    return false;
  };
  try {
    if (!existsSync(phaseScript)) return begin() ? await serial(true) : 0;

    let worst = 0;
    const ready: { entry: ProjectEntry; env: NodeJS.ProcessEnv }[] = [];
    const phase = async (
      entry: ProjectEntry,
      env: NodeJS.ProcessEnv,
      name: 'prepare' | 'work' | 'finish',
    ) => {
      const status = await deps.exec(
        ['bash', phaseScript, name],
        env,
        (text, stderr) =>
          (stderr ? deps.err : deps.out)(`[${entry.id}] ${text}`),
      );
      if (name === 'prepare' && status === 75 && !existsSync(phaseScript)) {
        deps.out(
          `[${entry.id}] app no longer supports phased collection; running complete ticks`,
        );
      } else if (status !== 0) {
        deps.err(`[${entry.id}] ${name} exited with status ${status}`);
        worst = Math.max(worst, status);
      }
      return status === 0;
    };
    for (const entry of entries) {
      const env = projectEnv(
        registry,
        deps.root,
        entry,
        deps.env,
        siblingBuilders(registry, entry, deps),
      );
      if (await phase(entry, env, 'prepare')) ready.push({ entry, env });
      // An update may publish a release without this versioned protocol.
      // All work is still ahead of us, so running ordinary ticks is safe.
      if (!existsSync(phaseScript))
        return begin() ? Math.max(worst, await serial(true)) : worst;
    }
    // Preparation, including the watch health probe, still runs on every tick.
    // The quota-heavy work and finish phases share one installation reservation.
    if (!ready.length || !begin()) return worst;
    const finished: typeof ready = [];
    for (let offset = 0; offset < ready.length;) {
      let batch = ready.slice(offset, offset + 2);
      // A failed update can leave a product behind its reviewed hook. That
      // hook may need the shared app-update lock to advance the checkout.
      // Leave such work out of the concurrent phase.
      if (
        batch.length === 2 &&
        !batch.every(({ entry }) =>
          deps.preparedCheckout(projectCheckout(deps.root, entry)),
        )
      )
        batch = batch.slice(0, 1);
      offset += batch.length;
      const successful = await Promise.all(
        batch.map(({ entry, env }) => phase(entry, env, 'work')),
      );
      const observed = batch.filter((_, index) => successful[index]);
      finished.push(...observed);
      observedHomes.push(
        ...observed.map(({ entry }) => projectHome(deps.root, entry)),
      );
    }
    for (const { entry, env } of finished) await phase(entry, env, 'finish');
    return worst;
  } finally {
    try {
      if (accountingFd !== undefined) closeSync(accountingFd);
      if (started !== undefined && accountingReadFd !== undefined) {
        const { githubCommands } = readTickAccounting(
          readFileSync(accountingReadFd, 'utf8'),
        );
        extendCollectStart(
          deps.root,
          deps.env,
          started,
          githubCommands,
          observedHomes,
        );
      }
    } finally {
      if (accountingReadFd !== undefined) closeSync(accountingReadFd);
    }
  }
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
  // Read, change and write the registry in one step under its lock, keeping
  // what was written.
  let written: Registry | undefined;
  const change = (
    how: (current: Registry | null) => { next: Registry; message: string },
  ) =>
    mutateRegistry(
      root,
      (current) => {
        const { next, message } = how(current);
        written = next;
        return { next, result: message };
      },
      deps.env,
    );
  // Say which projects the registry this command wrote caps below their own
  // session limits (cap-warnings.ts): `ids` names them, every enabled one
  // when absent. It only reads, after the write, so it cannot fail the change.
  const warnCaps = (ids?: readonly string[]) => {
    const next = written;
    if (!next) return;
    const entries = ids
      ? next.projects.filter(({ id }) => ids.includes(id))
      : enabledProjects(next);
    for (const entry of entries) {
      const limits = deps.limitsOf(projectCheckout(root, entry), root);
      if (!limits) continue;
      for (const line of capWarnings(entry.id, limits, {
        project: entry.maxSessions,
        installation: next.maxSessions,
      }))
        deps.out(`warning: ${entry.id}: ${line}`);
    }
  };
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
        deps.out(
          `installation cap: ${registry.maxSessions} builder and review sessions`,
        );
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
      if (cap !== undefined) warnCaps([id]);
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
      warnCaps(scoped ? [first!] : undefined);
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
    case 'collect-tick': {
      if (rest.length) return fail(deps, USAGE);
      return runCollectTick(needed(registry), deps);
    }
    case 'collect-start': {
      if (rest.length) return fail(deps, USAGE);
      const started = claimCollectStart(root, deps.env);
      if (started !== undefined) {
        writeTickAccounting('start', started);
        return 0;
      }
      deps.out(
        'collect: heavy passes paced (400 s minimum, shared GitHub budget)',
      );
      return 3;
    }
    case 'collect-finish': {
      if (rest.length !== 1 || !['0', '1'].includes(rest[0]!))
        return fail(deps, USAGE);
      const entry = registry?.projects.find(
        ({ id }) => id === deps.env.FACTORY_PROJECT_ID,
      );
      const home = entry
        ? projectHome(root, entry)
        : registry
          ? undefined
          : root;
      // Charge the pass even if the registry changed while it ran. Only
      // publish a freshness deadline to its still-matching project home.
      const observedHome =
        home && resolve(deps.env.FACTORY_HOME || root) === resolve(home)
          ? home
          : undefined;
      const { started, githubCommands } = readTickAccounting(
        readFileSync(0, 'utf8'),
      );
      if (started === undefined) return fail(deps, 'missing collect start');
      extendCollectStart(
        root,
        deps.env,
        started,
        githubCommands,
        rest[0] === '1' && observedHome ? [observedHome] : [],
      );
      return 0;
    }
    default:
      return fail(deps, USAGE);
  }
}
