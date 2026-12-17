// Before a command loads any project settings, decide which project it is for.
// A process serves one project, so a command for another one is started again
// with that project's environment (FACTORY_HOME, FACTORY_PRODUCT_DIR and the
// rest, see projects.ts). With no registry nothing changes.
import { spawnSync } from 'node:child_process';
import {
  chooseProject,
  enabledProjects,
  isProjectEnv,
  projectEnv,
  readRegistry,
  RegistryError,
} from './projects.ts';
import {
  realProjectDeps,
  runForProjects,
  siblingBuilders,
  type ProjectDeps,
} from './project-command.ts';
import { resolve } from 'node:path';
import { originRepo } from './project-bootstrap.ts';

export { originRepo } from './project-bootstrap.ts';

export type Routed = { argv: string[] } | { code: number };

/** Splits `--project <id>` (or `--project=<id>`) out of a command line. */
export function takeProjectFlag(argv: string[]): {
  argv: string[];
  flag?: string;
} {
  const kept: string[] = [];
  let flag: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      kept.push(...argv.slice(i));
      break;
    }
    if (arg === '--project') flag = argv[++i] ?? '';
    else if (arg.startsWith('--project='))
      flag = arg.slice('--project='.length);
    else kept.push(arg);
  }
  return { argv: kept, ...(flag === undefined ? {} : { flag }) };
}

export interface RouteDeps extends ProjectDeps {
  cwd: string;
  repoOf: (cwd: string) => string | null;
  /** The command that starts this program again with `argv`. */
  self: (argv: string[]) => string[];
  /** Runs it with the environment, output passed through; its exit status. */
  rerun: (command: string[], env: NodeJS.ProcessEnv) => number;
}

export function realRouteDeps(env = process.env): RouteDeps {
  return {
    ...realProjectDeps(env),
    cwd: process.cwd(),
    repoOf: originRepo,
    self: (argv) => [
      process.execPath,
      ...process.execArgv,
      resolve(process.argv[1]!),
      ...argv,
    ],
    rerun: (command, childEnv) =>
      spawnSync(command[0]!, command.slice(1), {
        env: childEnv,
        stdio: 'inherit',
      }).status ?? 1,
  };
}

// Commands that are not about one project.
const INSTALLATION_VERBS = new Set([
  'project',
  'init',
  'installations',
  'onboard',
  'offboard',
]);

/**
 * The command line to run in this process, or an exit status when the command
 * was already run for its project (or refused).
 */
export async function routeToProject(
  args: string[],
  deps: RouteDeps = realRouteDeps(),
): Promise<Routed> {
  const { env, root } = deps;
  const { argv, flag } = takeProjectFlag(args);
  const verb = argv[0];
  if (flag === '') {
    deps.err('factory: --project needs a project id');
    return { code: 2 };
  }
  try {
    // What is about the installations of this Mac does not read a project
    // registry: a broken one must not block the command that lists or removes them.
    if (!flag && verb !== undefined && INSTALLATION_VERBS.has(verb))
      return { argv };
    const registry = readRegistry(root);
    if (!registry) {
      if (flag) {
        deps.err(`factory: ${root} serves one project: there is no --project`);
        return { code: 2 };
      }
      return { argv };
    }
    if (verb !== undefined && INSTALLATION_VERBS.has(verb)) return { argv };
    // The overview names every project; a status for one is asked for by name.
    if (verb === 'status' && !flag && !env.FACTORY_PROJECT_ID)
      return {
        code: await runForProjects(
          registry,
          enabledProjects(registry),
          deps.self(argv),
          deps,
          false,
        ),
      };
    const entry = chooseProject(registry, root, {
      flag,
      env,
      repoOf: () => deps.repoOf(deps.cwd),
    });
    if (!entry) {
      deps.err(
        `factory: this installation serves several projects (${registry.projects.map(({ id }) => id).join(', ')}): name one with --project <id>`,
      );
      return { code: 2 };
    }
    // The session cap counts every project's builders: `recycle` needs them.
    const starts = verb === 'recycle';
    if (isProjectEnv(registry, root, entry, env, starts)) return { argv };
    const code = deps.rerun(
      deps.self(argv),
      projectEnv(
        registry,
        root,
        entry,
        env,
        starts ? siblingBuilders(registry, entry, deps) : undefined,
      ),
    );
    return { code };
  } catch (error) {
    if (error instanceof RegistryError) {
      deps.err(`factory: ${error.message}`);
      return { code: 2 };
    }
    throw error;
  }
}
