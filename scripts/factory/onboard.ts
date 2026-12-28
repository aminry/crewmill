import { installationScratch } from './scratch-root.ts';
// `crewmill onboard` and `crewmill offboard`: put a GitHub project under a factory
// installation on this Mac, or take it out again. The guide is
// docs/guides/onboarding.md.
//
//   crewmill onboard <owner/repo> --join <installation> [--id <id>] [--lead <session>] [options]
//       the project joins an installation that already runs: it is cloned into
//       its own home, listed in that installation's projects.json, and seats
//       the Lead session selected for that project
//   crewmill onboard <owner/repo> --new --name <name> [--checkout <path>] [options]
//       a separate installation of its own (installation.ts), with its dashboard;
//       the project's own checkout goes at --checkout (asked for when it is left
//       out), never in or above the scratch root or an installation home
//   options:  --dry-run   print the steps and change nothing
//             --yes       do not ask before the steps run
//             --skip <part>...   leave parts out: settings checkout install dashboard register seat
//             --check     say which parts are done, change nothing (exit 1 when one is missing)
//   crewmill offboard <id> --join <installation>
//   crewmill offboard --new --name <name>
//
// Every part is checked first and left alone when it is done, so a command that
// stopped half way is run again. This file loads without a product checkout
// (it is run for a project that is not set up yet), so it imports none of the
// modules that read one.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import {
  checkoutPath,
  type CheckoutPlaceRules,
  type GitRead,
  gitReadEnv,
  installationHomes,
  refuseCheckout,
  refuseProgramRoot,
  withoutRepositorySettings,
} from './checkout-place.ts';
import {
  checkInstallationName,
  commandNames,
  InstallationError,
  jobPrefixWithName,
  withName,
} from './installation.ts';
import {
  followed,
  readInstallations,
  refuseRealScratch,
  refuseRealSettings,
} from './installation-registry.ts';
import {
  defaultInstallationHome,
  scrubbedEnv,
} from './installations-command.ts';
import {
  FACTORY_HOME,
  FACTORY_SCRATCH,
  factoryJobPrefixes,
} from './project-bootstrap.ts';
import { jobDefinitionPath } from './platform/index.ts';
import { originRepo } from './project-select.ts';
import {
  ID,
  projectCheckout,
  projectHome,
  readRegistry,
  RegistryError,
} from './projects.ts';
import { realRunner, type Runner } from './runner.ts';

export const PARTS = [
  'settings',
  'checkout',
  'install',
  'dashboard',
  'register',
  'seat',
] as const;
export type Part = (typeof PARTS)[number];

export interface OnboardDeps {
  /** The user's home folder. */
  home: string;
  env: NodeJS.ProcessEnv;
  /** scripts/factory of the running factory: where install.sh and the dashboard installer are. */
  scripts: string;
  /** The factory scratch root, where the project's own checkout may not go. */
  scratch: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Runs a command and captures its output (the read-only probes). */
  run: Runner;
  /** Runs a command with the terminal; resolves its exit status. */
  inherit: (command: string, args: string[], env: NodeJS.ProcessEnv) => number;
  exists: (path: string) => boolean;
  /** `owner/name` of the GitHub origin of a checkout, or null. */
  originOf: (checkout: string) => string | null;
  confirm: (question: string) => Promise<boolean>;
  /** Asks a question at the terminal; resolves the answer. */
  ask: (question: string) => Promise<string>;
}

/**
 * Asks questions on one reader of the terminal: a reader per question would
 * lose the lines the one before had already read (all of piped input). Lines
 * that come before their question wait for it, stdin is paused between
 * questions so the command can end, and the end of input answers ''.
 */
export function lineAsker(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
) {
  let lines: Interface | undefined;
  let ended = false;
  const read: string[] = [];
  const waiting: ((line: string) => void)[] = [];
  return async (question: string): Promise<string> => {
    output.write(question);
    if (!lines) {
      lines = createInterface({ input, crlfDelay: Infinity });
      lines.on('line', (line) => {
        const next = waiting.shift();
        if (next) next(line);
        else read.push(line);
        if (!waiting.length) lines!.pause();
      });
      lines.on('close', () => {
        ended = true;
        for (const next of waiting.splice(0)) next('');
      });
    }
    if (read.length) return read.shift()!;
    if (ended) return '';
    return new Promise((resolve) => {
      waiting.push(resolve);
      lines!.resume();
    });
  };
}

export function realOnboardDeps(scripts: string): OnboardDeps {
  const home = homedir();
  const ask = lineAsker(process.stdin, process.stdout);
  return {
    home,
    env: process.env,
    scripts,
    scratch: installationScratch(
      process.env.FACTORY_SCRATCH || join(home, FACTORY_SCRATCH),
    ),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    run: realRunner,
    inherit: (command, args, env) =>
      spawnSync(command, args, { env, stdio: 'inherit' }).status ?? 1,
    exists: existsSync,
    originOf: originRepo,
    confirm: async (question) =>
      /^y(es)?$/i.test((await ask(`${question} [y/N] `)).trim()),
    ask,
  };
}

const USAGE = `usage: crewmill onboard <owner/repo> (--join <installation> | --new --name <name> [--checkout <path>]) [--id <id>] [--lead <session>] [--dry-run] [--yes] [--check] [--skip <part>...]
       crewmill offboard <id> --join <installation> [--dry-run] [--yes]
       crewmill offboard --new --name <name> [--dry-run] [--yes]
parts: ${PARTS.join(' ')}`;

interface Options {
  repo?: string;
  join?: string;
  fresh: boolean;
  name?: string;
  checkout?: string;
  id?: string;
  lead?: string;
  dryRun: boolean;
  yes: boolean;
  check: boolean;
  skip: Set<Part>;
}

function parse(args: string[], onboarding: boolean): Options | string {
  const options: Options = {
    fresh: false,
    dryRun: false,
    yes: false,
    check: false,
    skip: new Set(),
  };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = () => {
      const next = args[++i];
      if (next === undefined || next.startsWith('--'))
        throw new Error(`${arg} needs a value`);
      return next;
    };
    try {
      if (arg === '--join') options.join = value();
      else if (arg === '--new') options.fresh = true;
      else if (arg === '--name') options.name = value();
      else if (arg === '--checkout' && onboarding) options.checkout = value();
      else if (arg === '--id' && onboarding) options.id = value();
      else if (arg === '--lead' && onboarding) options.lead = value();
      else if (arg === '--dry-run') options.dryRun = true;
      else if (arg === '--yes') options.yes = true;
      else if (arg === '--check' && onboarding) options.check = true;
      else if (arg === '--skip' && onboarding) {
        do {
          const part = value();
          if (!(PARTS as readonly string[]).includes(part))
            return `no part "${part.slice(0, 20)}"; the parts are ${PARTS.join(' ')}`;
          options.skip.add(part as Part);
        } while (args[i + 1] !== undefined && !args[i + 1]!.startsWith('--'));
      } else if (arg.startsWith('--'))
        return `unknown option ${arg.slice(0, 30)}`;
      else positional.push(arg);
    } catch (error) {
      return (error as Error).message;
    }
  }
  if (positional.length > 1) return 'too many arguments';
  options.repo = positional[0];
  if (Boolean(options.join) === options.fresh)
    return 'name where the project goes: --join <installation> or --new --name <name>';
  if (options.fresh && !options.name) return '--new needs --name <name>';
  if (options.join && options.name) return '--name is for --new';
  if (options.join && options.checkout !== undefined)
    return '--checkout is for --new';
  if (options.fresh && options.id) return '--id is for --join';
  if (options.fresh && options.lead) return '--lead is for --join';
  if (options.lead && !SESSION.test(options.lead))
    return '--lead needs a Paseo session UUID';
  return options;
}

/** The project id a repository gets unless --id says otherwise. */
export const idOf = (repo: string) =>
  basename(repo)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .slice(0, 31);

/** The same rule `crewmill init` applies: GitHub's owner and name, no `.` or `..` name, nothing that is an option. */
const repoName = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;
export const validRepo = (value: string) =>
  value.length <= 140 && repoName.test(value) && !/\/\.{1,2}$/.test(value);

const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The lead of a roster file, or undefined. */
function leadOf(rosterFile: string): string | undefined {
  try {
    const id = /^\| Lead \| ([0-9a-f-]{36}) \|/m.exec(
      readFileSync(rosterFile, 'utf8'),
    )?.[1];
    return id && SESSION.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

interface Step {
  part: Part;
  title: string;
  /** What the step runs, for the plan. */
  command: string;
  done: () => boolean;
  run: () => number | Promise<number>;
}

class Refused extends Error {}

/**
 * Whether a folder is a clone of `repo`: false when it is not there, and a refusal when
 * something else is (another repository's checkout, or one whose origin cannot be read),
 * so a leftover is never adopted as the project's own.
 */
function cloneOf(dir: string, repo: string, deps: OnboardDeps): boolean {
  if (!deps.exists(join(dir, '.git'))) return false;
  const origin = deps.originOf(dir);
  if (origin?.toLowerCase() === repo.toLowerCase()) return true;
  throw new Refused(
    `${dir} is already a checkout of ${origin ?? 'a repository whose GitHub origin cannot be read'}, not ${repo}: move it away, or pass --id for a new project`,
  );
}

/** Where an installation lives and how to reach its `crewmill`. */
function locate(name: string, deps: OnboardDeps) {
  const named = name === 'default' ? undefined : name;
  if (named) checkInstallationName(named);
  const entry = named
    ? readInstallations(deps.home).installations.find(
        (one) => one.name === named,
      )
    : undefined;
  if (named && !entry)
    throw new Refused(
      `no installation named ${named}; \`crewmill installations\` lists them`,
    );
  const root = entry?.home ?? defaultInstallationHome(deps);
  const cli = join(deps.home, '.local/bin', commandNames(named).cli);
  return { named, root, cli };
}

const scrubbed = scrubbedEnv;

/** The repository the settings were read from: github.com, whatever GH_HOST says. */
const cloneUrl = (repo: string) => `https://github.com/${repo}.git`;

/** What `gh` says about the repository: its default branch, or undefined when it cannot be read. */
function readable(repo: string, deps: OnboardDeps) {
  const result = deps.run('gh', [
    'api',
    '--hostname',
    'github.com',
    `repos/${repo}`,
    '--jq',
    '.default_branch',
  ]);
  const branch = result.stdout.trim();
  return result.code === 0 && branch ? branch : undefined;
}

function settingsStep(
  repo: string,
  branch: string,
  deps: OnboardDeps,
  cli: string,
): Step {
  return {
    part: 'settings',
    title: `${repo} has .factory/project.yml on ${branch}`,
    command: `crewmill init ${repo}   (opens the onboarding pull request; merge it, then run this again)`,
    done: () =>
      deps
        .run('gh', [
          'api',
          '--hostname',
          'github.com',
          `repos/${repo}/contents/.factory/project.yml?ref=${encodeURIComponent(branch)}`,
          '--jq',
          '.type',
        ])
        .stdout.trim() === 'file',
    run: () => deps.inherit(cli, ['init', repo], scrubbed(deps.env)),
  };
}

function joinSteps(
  options: Options,
  branch: string,
  deps: OnboardDeps,
): Step[] {
  const repo = options.repo!;
  const { root, cli } = locate(options.join!, deps);
  // A test never lists projects, seats desks or runs commands in the real installation.
  refuseRealSettings(root, deps.env);
  const env = () => scrubbed(deps.env);
  const registry = () => readRegistry(root);
  // A project that is already listed under another id keeps that id.
  const existing = () =>
    registry()?.projects.find(
      (one) => one.repo.toLowerCase() === repo.toLowerCase(),
    );
  const listed = existing()?.id;
  if (options.id && listed && options.id !== listed)
    throw new Refused(
      `${repo} is already listed as "${listed}": leave out --id, or offboard it first`,
    );
  const id = options.id ?? listed ?? idOf(repo);
  if (!ID.test(id))
    throw new Refused(
      `"${id}" is not a project id (lowercase letters, digits and hyphens, starting with a letter): pass --id`,
    );
  const clash = registry()?.projects.find(
    (one) => one.id === id && one.repo.toLowerCase() !== repo.toLowerCase(),
  );
  if (clash)
    throw new Refused(
      `the installation has a project "${id}" for ${clash.repo}: pass --id for ${repo}`,
    );
  const entry = { id, repo, home: join('projects', id), enabled: true };
  const home = () => {
    const listed = existing();
    return projectHome(root, listed ?? entry);
  };
  const checkout = () => projectCheckout(root, existing() ?? entry);
  const steps: Step[] = [settingsStep(repo, branch, deps, cli)];
  steps.push({
    part: 'checkout',
    title: `a clone of ${repo} in the project's home`,
    command: `gh repo clone ${cloneUrl(repo)} ${checkout()}`,
    done: () => cloneOf(checkout(), repo, deps),
    run: () => {
      refuseRealSettings(checkout(), deps.env);
      mkdirSync(home(), { recursive: true, mode: 0o700 });
      return deps.inherit(
        'gh',
        ['repo', 'clone', cloneUrl(repo), checkout()],
        env(),
      );
    },
  });
  steps.push({
    part: 'register',
    title: `${id} listed in ${join(root, 'projects.json')}`,
    command: `${basename(cli)} project add ${id} ${repo}`,
    done: () => existing() !== undefined,
    run: () => {
      if (registry() === null) {
        // An installation that serves one project lists it first, with its home where it is.
        const firstRepo = deps.originOf(join(root, 'product'));
        if (!firstRepo)
          throw new Refused(
            `${root} serves no project yet (no product checkout with a GitHub remote): install it first`,
          );
        const status = deps.inherit(
          cli,
          ['project', 'add', idOf(firstRepo), firstRepo, '--home', '.'],
          env(),
        );
        if (status !== 0) return status;
      }
      return deps.inherit(cli, ['project', 'add', id, repo], env());
    },
  });
  const siblingUsing = (session: string) =>
    registry()?.projects.find(
      (other) =>
        other.id !== id &&
        leadOf(join(projectHome(root, other), 'roster.md')) === session,
    );
  const leadArgs = [
    '--project',
    id,
    'seat',
    'assign',
    'lead',
    options.lead ?? '<session>',
  ];
  steps.push({
    part: 'seat',
    title: `${id} has its own Lead session`,
    command: [basename(cli), ...leadArgs].join(' '),
    done: () => {
      const assigned = leadOf(join(home(), 'roster.md'));
      return (
        assigned !== undefined &&
        (options.lead === undefined || options.lead === assigned) &&
        !siblingUsing(assigned)
      );
    },
    run: () => {
      if (!options.lead)
        throw new Refused(
          `choose ${id}'s Lead with --lead <session>, or use --skip seat and assign it later`,
        );
      const sibling = siblingUsing(options.lead);
      if (sibling)
        throw new Refused(
          `that session already leads ${sibling.id}: choose ${id}'s own Lead`,
        );
      // The scoped command checks the caller and validates the session's team.
      return deps.inherit(cli, leadArgs, env());
    },
  });
  return steps;
}

/**
 * The separate installation `--new --name` names: its home, and the checkout it
 * keeps as its program root once `install.sh` has run (`crewmill.programRoot`
 * in its product checkout), or null before that.
 */
function newInstallation(options: Options, deps: OnboardDeps) {
  const repo = options.repo!;
  const name = checkInstallationName(options.name!);
  const home = join(deps.home, withName(FACTORY_HOME, name));
  const product = join(home, 'product');
  // A name that is taken by another repository's installation is not onboarded over it.
  const taken = deps.originOf(product);
  if (taken && taken.toLowerCase() !== repo.toLowerCase())
    throw new Refused(
      `the installation ${name} already serves ${taken}: choose another --name, or offboard it first`,
    );
  let recorded: string | null = null;
  if (deps.exists(join(product, '.git'))) {
    const read = gitOf(deps)([
      '-C',
      product,
      'config',
      '--local',
      '--get',
      'crewmill.programRoot',
    ]);
    recorded = (read.code === 0 && read.stdout.trim()) || null;
  }
  return { name, home, product, recorded };
}

/** What a checkout place is checked against: the scratch root and every installation home on this Mac, the new one too. */
function placeRules(home: string, deps: OnboardDeps): CheckoutPlaceRules {
  return {
    userHome: deps.home,
    scratch: deps.scratch,
    homes: [home, ...installationHomes(deps.home, deps.exists)],
  };
}

const PLACE = (deps: OnboardDeps) =>
  `outside the factory scratch root ${deps.scratch} and the installation homes`;

/**
 * Where the project's own checkout goes: the one the installation keeps, else
 * `--checkout`, else null (no place named yet). `install.sh` keeps it as the
 * program root, which holds the program folder and the builders' worktrees, so
 * it is never in or above the scratch root, whose sweep would refuse every pass
 * (scratch.ts), nor in an installation home.
 */
function projectCheckoutOf(
  options: Options,
  installation: ReturnType<typeof newInstallation>,
  deps: OnboardDeps,
): string | null {
  const { name, home, product, recorded } = installation;
  const given =
    options.checkout === undefined
      ? null
      : namedPlace(options.checkout, home, deps);
  if (recorded) {
    if (given && followed(given) !== followed(recorded))
      throw new Refused(
        `the installation ${name} keeps the project's checkout at ${recorded}: leave out --checkout, or pass that path`,
      );
    const why = refuseCheckout(recorded, placeRules(home, deps));
    if (why)
      throw new Refused(
        `the installation ${name} keeps the project's checkout at ${recorded}, and ${why}: move that checkout ${PLACE(deps)}, then point the installation at it with git -C ${product} config --local crewmill.programRoot <path>`,
      );
    return recorded;
  }
  return given;
}

/** Reads a local checkout with `git`, with none of the caller's `GIT_*` settings. */
const gitOf =
  (deps: OnboardDeps): GitRead =>
  (args) =>
    deps.run('git', args, { env: gitReadEnv(scrubbed(deps.env)) });

/**
 * Why the installer cannot be run from an existing checkout: `install.sh`
 * keeps the folder of its common Git folder as the program root, which for a
 * linked worktree is its main checkout, so that folder is held to the rules too.
 */
function refuseRoot(path: string, home: string, deps: OnboardDeps) {
  const why = refuseProgramRoot(path, gitOf(deps), placeRules(home, deps));
  if (why) throw new Refused(why);
}

/** A place named for the checkout (`--checkout`, or the answer at the terminal) as an absolute path, or a refusal. */
function namedPlace(value: string, home: string, deps: OnboardDeps): string {
  const why = refuseCheckout(value, placeRules(home, deps));
  if (why) throw new Refused(`${value}: ${why}`);
  const path = checkoutPath(value, deps.home)!;
  if (deps.exists(join(path, '.git'))) refuseRoot(path, home, deps);
  else if (occupied(path))
    throw new Refused(
      `${path} is taken by something that is not a Git checkout: name another folder for the checkout, or move it away`,
    );
  return path;
}

/** Whether something is at the path other than an empty folder. */
function occupied(path: string) {
  let folder: boolean;
  try {
    folder = statSync(path).isDirectory();
  } catch {
    return false;
  }
  return !folder || readdirSync(path).length > 0;
}

function newSteps(
  options: Options,
  branch: string,
  deps: OnboardDeps,
  installation: ReturnType<typeof newInstallation>,
): Step[] {
  const repo = options.repo!;
  const { name, home } = installation;
  let clone = projectCheckoutOf(options, installation, deps);
  if (
    clone === null &&
    options.yes &&
    !options.dryRun &&
    !options.check &&
    !(options.skip.has('checkout') && options.skip.has('install'))
  )
    throw new Refused(
      `name where the project's own checkout of ${repo} goes with --checkout <path>, ${PLACE(deps)}: the factory keeps it, since its program folder (handovers) and the builders' worktrees live there`,
    );
  const unnamed = () =>
    new Refused(
      `the installation ${name} needs the project's own checkout of ${repo}: run again with --checkout <path>, ${PLACE(deps)}`,
    );
  // A run at the terminal with no place named asks for one when a step needs
  // it, once the plan has been agreed to.
  const askPlace = async () => {
    const answer = (
      await deps.ask(
        `Where should the project's own checkout of ${repo} go? The factory keeps it: its program folder (handovers) and the builders' worktrees live there.\nAn absolute path (or one under ~/), ${PLACE(deps)}: `,
      )
    ).trim();
    if (!answer) throw unnamed();
    return namedPlace(answer, home, deps);
  };
  const configured = join(
    deps.home,
    `.config/crewmill-${name}`,
    'dashboard.json',
  );
  const cli = join(deps.home, '.local/bin', commandNames(name).cli);
  // The dashboard's settings stay when it is uninstalled: its job's definition says whether it is installed.
  const jobPrefixes = factoryJobPrefixes();
  const hasAgent = (job: string) =>
    jobPrefixes.some((prefix) =>
      deps.exists(
        jobDefinitionPath(
          deps.home,
          `${jobPrefixWithName(prefix, name)}${job}`,
          deps.env,
        ),
      ),
    );
  // The clone and the installers run with no setting that points git at
  // another repository, so install.sh keeps the checkout that was checked.
  const env = () => withoutRepositorySettings(scrubbed(deps.env));
  const steps: Step[] = [
    settingsStep(
      repo,
      branch,
      deps,
      join(deps.home, '.local/bin', commandNames().cli),
    ),
  ];
  steps.push({
    part: 'checkout',
    title: clone
      ? `the project's own checkout of ${repo} at ${clone}, which the factory keeps`
      : `the project's own checkout of ${repo}, which the factory keeps (name its place with --checkout <path>)`,
    command: `gh repo clone ${cloneUrl(repo)} ${clone ?? '<path>'}`,
    done: () => clone !== null && cloneOf(clone, repo, deps),
    run: async () => {
      if (!clone) {
        clone = await askPlace();
        if (cloneOf(clone, repo, deps)) return 0;
      }
      refuseRealScratch(clone, deps.env);
      refuseRealSettings(clone, deps.env);
      mkdirSync(join(clone, '..'), { recursive: true, mode: 0o700 });
      return deps.inherit(
        'gh',
        ['repo', 'clone', cloneUrl(repo), clone],
        env(),
      );
    },
  });
  steps.push({
    part: 'install',
    title: `the installation ${name} at ${home}, with its jobs and the ${basename(cli)} commands`,
    command: `FACTORY_INSTALLATION=${name} FACTORY_PRODUCT_REPO=${clone ?? '<path>'} bash ${join(deps.scripts, 'install.sh')}`,
    // The installer makes the app and the commands before it loads the collect job:
    // an installation without that job is not installed.
    done: () =>
      deps.exists(join(home, 'app')) && deps.exists(cli) && hasAgent('collect'),
    run: async () => {
      // With --skip checkout, the place is asked for here.
      clone ??= await askPlace();
      if (!cloneOf(clone, repo, deps))
        throw new Refused(
          `${clone} is not a checkout of ${repo}: leave out --skip checkout to clone it there`,
        );
      // The folder install.sh will keep, checked again as it is now.
      refuseRoot(clone, home, deps);
      refuseRealSettings(home, deps.env);
      return deps.inherit('bash', [join(deps.scripts, 'install.sh')], {
        ...env(),
        FACTORY_INSTALLATION: name,
        FACTORY_PRODUCT_REPO: clone,
      });
    },
  });
  steps.push({
    part: 'dashboard',
    title: `the dashboard of ${name}, with ports of its own`,
    command: `FACTORY_INSTALLATION=${name} bash ${join(deps.scripts, 'dashboard/install.sh')}`,
    done: () =>
      deps.exists(configured) && hasAgent('dashboard') && hasAgent('truth'),
    run: () => {
      refuseRealSettings(configured, deps.env);
      return deps.inherit(
        'bash',
        [join(deps.scripts, 'dashboard/install.sh')],
        {
          ...env(),
          FACTORY_INSTALLATION: name,
        },
      );
    },
  });
  return steps;
}

export async function onboardCommand(
  args: string[],
  deps: OnboardDeps,
): Promise<number> {
  const options = parse(args, true);
  if (typeof options === 'string') {
    deps.err(`crewmill onboard: ${options}\n${USAGE}`);
    return 2;
  }
  const { repo } = options;
  if (!repo || !validRepo(repo)) {
    deps.err(
      `crewmill onboard: name the repository as <owner>/<name>\n${USAGE}`,
    );
    return 2;
  }
  try {
    const branch = readable(repo, deps);
    if (!branch) {
      deps.err(
        `crewmill onboard: cannot read ${repo} with the GitHub CLI; check the name and that \`gh auth status\` has access`,
      );
      return 1;
    }
    const steps = (
      options.fresh
        ? newSteps(options, branch, deps, newInstallation(options, deps))
        : joinSteps(options, branch, deps)
    ).filter((step) => !options.skip.has(step.part));
    const where = options.fresh
      ? `a new installation "${options.name}"`
      : `the installation "${options.join}"`;
    if (options.check) {
      let missing = 0;
      for (const step of steps) {
        const ok = step.done();
        if (!ok) missing += 1;
        deps.out(`${ok ? 'ok     ' : 'missing'} ${step.part}: ${step.title}`);
      }
      deps.out(
        missing
          ? `${missing} part(s) missing`
          : `${repo} is onboarded into ${where}`,
      );
      return missing ? 1 : 0;
    }
    deps.out(`onboarding ${repo} into ${where}:`);
    // A step that is done needs no command: the plan is shorter without it.
    for (const step of steps)
      deps.out(
        step.done()
          ? `  done    ${step.part}: ${step.title}`
          : `  to do   ${step.part}: ${step.title}\n           ${step.command}`,
      );
    if (options.dryRun) {
      deps.out('dry run: nothing was changed');
      return 0;
    }
    if (steps.every((step) => step.done())) {
      deps.out('nothing to do');
      return 0;
    }
    if (
      !options.yes &&
      !(await deps.confirm('Run the steps marked "to do"?'))
    ) {
      deps.out('stopped; nothing was changed');
      return 1;
    }
    for (const step of steps) {
      if (step.done()) continue;
      deps.out(`== ${step.part}: ${step.title}`);
      const status = await step.run();
      if (status !== 0) {
        deps.err(
          `crewmill onboard: ${step.part} failed (status ${status}); fix it and run the same command again`,
        );
        return 1;
      }
      // `settings` only opens a pull request: it is done when it merges.
      if (step.part === 'settings' && !step.done()) {
        deps.err(
          `crewmill onboard: merge the onboarding pull request for ${repo}, then run the same command again`,
        );
        return 1;
      }
    }
    deps.out(
      `${repo} is onboarded into ${where}; \`crewmill onboard ... --check\` verifies it`,
    );
    return 0;
  } catch (error) {
    if (
      error instanceof Refused ||
      error instanceof InstallationError ||
      error instanceof RegistryError
    ) {
      deps.err(`crewmill onboard: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

export async function offboardCommand(
  args: string[],
  deps: OnboardDeps,
): Promise<number> {
  const options = parse(args, false);
  if (typeof options === 'string') {
    deps.err(`crewmill offboard: ${options}\n${USAGE}`);
    return 2;
  }
  try {
    const lines: { title: string; command: string; run: () => number }[] = [];
    if (options.fresh) {
      if (options.repo) {
        deps.err(`crewmill offboard: --new takes no project\n${USAGE}`);
        return 2;
      }
      const name = checkInstallationName(options.name!);
      // A test never unloads agents or removes commands of the real Mac.
      refuseRealSettings(
        join(deps.home, withName(FACTORY_HOME, name)),
        deps.env,
      );
      refuseRealSettings(
        join(deps.home, `.config/crewmill-${name}`, 'dashboard.json'),
        deps.env,
      );
      // `install.sh --uninstall` says the ports stay reserved; this offboard frees them in its last step, so it tells the script to keep quiet.
      const env = () => ({
        ...scrubbed(deps.env),
        FACTORY_INSTALLATION: name,
        FACTORY_OFFBOARD: '1',
      });
      lines.push(
        {
          title: 'unload the dashboard agents',
          command: `FACTORY_INSTALLATION=${name} bash ${join(deps.scripts, 'dashboard/install.sh')} --uninstall`,
          run: () =>
            deps.inherit(
              'bash',
              [join(deps.scripts, 'dashboard/install.sh'), '--uninstall'],
              env(),
            ),
        },
        {
          title: 'unload the jobs and remove the commands',
          command: `FACTORY_INSTALLATION=${name} bash ${join(deps.scripts, 'install.sh')} --uninstall`,
          run: () =>
            deps.inherit(
              'bash',
              [join(deps.scripts, 'install.sh'), '--uninstall'],
              env(),
            ),
        },
        {
          title: 'free its dashboard ports',
          command: `crewmill installations unregister ${name}`,
          run: () =>
            deps.inherit(
              join(deps.home, '.local/bin', commandNames().cli),
              ['installations', 'unregister', name],
              scrubbed(deps.env),
            ),
        },
      );
    } else {
      const id = options.repo;
      if (!id || !ID.test(id)) {
        deps.err(`crewmill offboard: name the project by its id\n${USAGE}`);
        return 2;
      }
      const { cli, root } = locate(options.join!, deps);
      refuseRealSettings(root, deps.env);
      if (!readRegistry(root)?.projects.some((one) => one.id === id))
        throw new Refused(`${root} lists no project "${id}"`);
      lines.push({
        title: `stop serving ${id} (its home and its log stay)`,
        command: `${basename(cli)} project remove ${id}`,
        run: () =>
          deps.inherit(cli, ['project', 'remove', id], scrubbed(deps.env)),
      });
    }
    deps.out('offboarding:');
    for (const line of lines) deps.out(`  ${line.title}\n    ${line.command}`);
    deps.out(
      'Nothing is deleted: the home, the event log and the settings stay on disk.',
    );
    if (options.dryRun) {
      deps.out('dry run: nothing was changed');
      return 0;
    }
    if (!options.yes && !(await deps.confirm('Run these steps?'))) {
      deps.out('stopped; nothing was changed');
      return 1;
    }
    for (const line of lines) {
      const status = line.run();
      if (status !== 0) {
        deps.err(
          `crewmill offboard: "${line.title}" failed (status ${status})`,
        );
        return 1;
      }
    }
    return 0;
  } catch (error) {
    if (
      error instanceof Refused ||
      error instanceof InstallationError ||
      error instanceof RegistryError
    ) {
      deps.err(`crewmill offboard: ${error.message}`);
      return 1;
    }
    throw error;
  }
}
