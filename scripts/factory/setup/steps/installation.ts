import { installationScratch } from '../../scratch-root.ts';
// The `installation` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps", step 4): the installation's home, the factory app, the product
// checkout, the commands and the collect job, which the top-level `install.sh`
// makes. It runs after `project-file`, since `install.sh` reads the project
// file from the product's default branch: until the onboarding pull request is
// merged it plans nothing and says so.
//
// On a Mac with no installation it asks where the project's own checkout goes
// (`checkout`), clones it there when it is missing, and runs `install.sh` with
// it (`FACTORY_PRODUCT_REPO`). That checkout stays: `install.sh` makes the
// installation's product checkout from its origin, and it holds the program
// folder (handovers) and the builders' worktrees. It cannot be in the factory
// scratch root, which must never hold the program's checkout (scratch.ts), nor
// in the installation home, whose product checkout each update cleans.
//
// An installation that serves the repository is left alone, one that stopped
// half way is finished with `install.sh`, and one that serves another
// repository stops the step with the two ways on: join it (`crewmill
// onboard`) or make one of its own (`FACTORY_INSTALLATION`).
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  checkoutPath,
  type GitRead,
  gitReadEnv,
  installationHomes,
  refuseCheckout as refuseCheckoutPlace,
  refuseProgramRoot,
  repositorySettings,
} from '../../checkout-place.ts';
import { registryFile } from '../../installation-registry.ts';
import { installationName, withName } from '../../installation.ts';
import { schedulerKind, type SchedulerKind } from '../../platform/index.ts';
import { FACTORY_SCRATCH } from '../../project-bootstrap.ts';
import {
  FACTORY_ROOT,
  isFactoryCheckout,
  ownInstallationText,
} from '../factory-root.ts';
import { PROJECT_FILE_PATH } from '../github-read.ts';
import { resolveProductCheckout } from '../product-checkout.ts';
import {
  performAll,
  type AnswerValue,
  type Answers,
  type Change,
  type Check,
  type Detected,
  type Question,
  type SetupContext,
  type SetupStep,
} from '../step.ts';
import { createJobsStep, jobsStep, type JobsStepOptions } from './jobs.ts';
import { inspectProjectFile } from './project-file.ts';

/** The factory setup runs from: a checkout, or the npm package's staged copy. */
const APP_ROOT = FACTORY_ROOT;
/** This factory's `scripts/factory`, which holds `install.sh`. */
const SCRIPTS_DIR = join(APP_ROOT, 'scripts', 'factory');

export const CHECKOUT_QUESTION = 'checkout';

const GITHUB_ORIGIN =
  /^(?:https:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/;

export interface CheckoutFacts {
  path: string;
  present: boolean;
  /** Whether something other than a Git checkout is at the path. */
  occupied: boolean;
  /** `owner/name` of its GitHub origin; null when absent or not GitHub. */
  origin: string | null;
  /**
   * Why `install.sh` could not keep this checkout: it keeps the folder of its
   * common Git folder (a linked worktree's main checkout), which the place
   * rules refuse; null when it can, or when the checkout is not checked.
   */
  rootRefusal: string | null;
}

export interface InstallationFacts {
  /** The `FACTORY_INSTALLATION` name; null for the default installation. */
  installation: string | null;
  home: string;
  userHome: string;
  /** What runs the installation's jobs: launchd or systemd. */
  scheduler: SchedulerKind;
  /** The factory scratch root, where the checkout may not go. */
  scratch: string;
  /** The other installation homes on this Mac (the default's and the registered ones), where it may not go either. */
  otherHomes: string[];
  /** Why the installations registry cannot be read, so the other homes are unknown; null when it can. */
  registryError: string | null;
  /** The settings in the environment that point git at another repository, which the clone and the installer run without. */
  gitSettings: string[];
  /** The repository setup works on; null when it cannot be named. */
  repo: string | null;
  defaultBranch: string | null;
  /** The project file on the default branch: `install.sh` needs it there. */
  projectFile: 'valid' | 'invalid' | 'missing' | 'unknown';
  /** Why the project file is not usable, as one line. */
  projectFileNote: string | null;
  appPresent: boolean;
  product: CheckoutFacts;
  /** The installation's `crewmill` command. */
  command: { path: string; present: boolean };
  /** The collect job `install.sh` loads. */
  collect: { label: string; loaded: boolean };
  /** The suggested place for the project's checkout. */
  suggested: CheckoutFacts | null;
  /** Why it is suggested there. */
  suggestedReason: string;
  /** Whether setup runs from the npm package's copy, not a checkout of the factory. */
  fromPackage: boolean;
  /** The project's checkout the `checkout` answer names, once it is given. */
  checkout: CheckoutFacts | null;
  installer: string;
}

export interface InstallationStepOptions {
  /** Directory holding `install.sh`; defaults to this checkout's `scripts/factory`. */
  scriptsDir?: string;
  /** The product checkout (tests); defaults to FACTORY_PRODUCT_DIR or `<home>/product`. */
  checkout?: string;
  /**
   * Where the suggested checkout goes beside; defaults to this factory
   * checkout's folder, or, from the npm package, the folder setup runs in.
   */
  beside?: string;
  /** The factory setup runs from (tests); defaults to this one. */
  factoryRoot?: string;
  jobs?: JobsStepOptions;
}

/** `https://github.com/<repo>.git`, as `crewmill onboard` clones one. */
const cloneUrl = (repo: string) => `https://github.com/${repo}.git`;

const none = (path: string): CheckoutFacts => ({
  path,
  present: false,
  occupied: false,
  origin: null,
  rootRefusal: null,
});

function checkoutFacts(context: SetupContext, path: string): CheckoutFacts {
  if (!existsSync(join(path, '.git')))
    return { ...none(path), occupied: existsSync(path) };
  const read = context.run('git', ['-C', path, 'remote', 'get-url', 'origin'], {
    env: gitReadEnv(context.env),
    timeoutMs: 10_000,
  });
  const origin =
    read.code === 0
      ? (GITHUB_ORIGIN.exec(read.stdout.trim())?.[1] ?? null)
      : null;
  return { path, present: true, occupied: false, origin, rootRefusal: null };
}

const same = (a: string | null, b: string | null) =>
  a !== null && b !== null && a.toLowerCase() === b.toLowerCase();

/** Why a path cannot hold the project's checkout, or undefined. */
const refuseCheckout = (
  value: AnswerValue,
  facts: Pick<
    InstallationFacts,
    'userHome' | 'scratch' | 'home' | 'otherHomes'
  >,
) => refuseCheckoutPlace(value, placeRules(facts));

const placeRules = (
  facts: Pick<
    InstallationFacts,
    'userHome' | 'scratch' | 'home' | 'otherHomes'
  >,
) => ({
  userHome: facts.userHome,
  scratch: facts.scratch,
  homes: [facts.home, ...facts.otherHomes],
});

export async function inspectInstallation(
  context: SetupContext,
  options: InstallationStepOptions = {},
): Promise<InstallationFacts> {
  const userHome = context.userHome ?? context.env.HOME ?? homedir();
  const installation = installationName(context.env) ?? null;
  const home = context.home;
  const scripts = options.scriptsDir ?? SCRIPTS_DIR;
  // The product checkout the installation's commands name: FACTORY_PRODUCT_DIR
  // (the project's own in an installation of several), else `<home>/product`.
  const productPath =
    resolveProductCheckout(context, options.checkout) ??
    (home ? join(home, 'product') : '');
  const product = productPath ? checkoutFacts(context, productPath) : none('');
  const command = join(
    userHome,
    '.local',
    'bin',
    installation ? withName('crewmill', installation) : 'crewmill',
  );
  const project = inspectProjectFile(context, options.checkout);
  const repository = project.project.repository;
  const repo = repository?.repo ?? null;
  let projectFile: InstallationFacts['projectFile'] = 'unknown';
  let projectFileNote: string | null = null;
  if (!repository)
    projectFileNote = project.project.error ?? 'no repository named';
  else if (project.existing?.state === 'valid') projectFile = 'valid';
  else if (project.existing) {
    projectFile = 'invalid';
    projectFileNote = `${PROJECT_FILE_PATH} on ${repository.defaultBranch} does not validate: ${project.existing.problem}`;
  } else if (project.error) projectFileNote = project.error;
  else {
    projectFile = 'missing';
    projectFileNote = project.pull
      ? `${PROJECT_FILE_PATH} is not on ${repository.defaultBranch} yet: merge ${project.pull.url}`
      : `${PROJECT_FILE_PATH} is not on ${repository.defaultBranch} yet`;
  }
  const scratch = resolve(
    installationScratch(
      context.env.FACTORY_SCRATCH || join(userHome, FACTORY_SCRATCH),
    ),
  );
  // The collect job's label carries the project's job prefix, which the jobs
  // step reads from the product checkout once there is one.
  const collect = { label: '', loaded: false };
  if (product.present) {
    const jobs = options.jobs ? createJobsStep(options.jobs) : jobsStep;
    const agent = (await jobs.detect(context)).facts.jobs.collect.agents[0]!;
    collect.label = agent.label;
    collect.loaded = agent.defined && agent.loaded;
  }
  let otherHomes: string[] = [];
  let registryError: string | null = null;
  try {
    otherHomes = installationHomes(userHome, existsSync);
  } catch (error) {
    registryError = (error as Error).message;
  }
  const base = { userHome, scratch, home, otherHomes };
  const git: GitRead = (args) =>
    context.run('git', args, {
      env: gitReadEnv(context.env),
      timeoutMs: 10_000,
    });
  // A checkout that is there is also held to the place rules by the folder
  // install.sh would keep for it.
  const placed = (path: string): CheckoutFacts => {
    const facts = checkoutFacts(context, path);
    return facts.present
      ? {
          ...facts,
          rootRefusal: refuseProgramRoot(path, git, placeRules(base)) ?? null,
        }
      : facts;
  };
  const answered = checkoutPath(context.answers?.[CHECKOUT_QUESTION], userHome);
  const needsCheckout = repo !== null && !product.present;
  // A clone of the factory sits where its user keeps code; the package's
  // staged copy sits in a cache, so the folder setup was started in stands in.
  const fromCheckout = isFactoryCheckout(options.factoryRoot ?? APP_ROOT);
  const beside =
    options.beside ??
    (fromCheckout ? dirname(options.factoryRoot ?? APP_ROOT) : process.cwd());
  const suggestedPath = repo ? join(beside, basename(repo)) : null;
  return {
    installation,
    home,
    userHome,
    scheduler: schedulerKind(context.env),
    scratch,
    otherHomes,
    registryError,
    gitSettings: repositorySettings(context.env),
    repo,
    defaultBranch: repository?.defaultBranch ?? null,
    projectFile,
    projectFileNote,
    appPresent: home !== '' && existsSync(join(home, 'app', '.git')),
    product,
    command: { path: command, present: existsSync(command) },
    collect,
    suggested: needsCheckout && suggestedPath ? placed(suggestedPath) : null,
    suggestedReason: fromCheckout
      ? 'beside this checkout of the factory; it is cloned there'
      : 'in the folder setup runs in; it is cloned there',
    fromPackage: !fromCheckout,
    checkout:
      needsCheckout &&
      answered !== null &&
      refuseCheckout(answered, base) === undefined
        ? placed(answered)
        : null,
    installer: join(scripts, 'install.sh'),
  };
}

const presence = (yes: boolean) => (yes ? 'present' : 'missing');

function checkoutLine(name: string, facts: CheckoutFacts) {
  if (facts.occupied) return `${name} ${facts.path}: taken by something else`;
  if (!facts.present) return `${name} ${facts.path}: missing`;
  return `${name} ${facts.path}: a checkout of ${facts.origin ?? 'a repository whose GitHub origin cannot be read'}`;
}

function detectionLines(facts: InstallationFacts): string[] {
  const lines = [
    `installation: ${facts.installation ?? 'default'} (home ${facts.home})`,
    `app ${join(facts.home, 'app')}: ${presence(facts.appPresent)}`,
    checkoutLine('product checkout', facts.product),
    `command ${facts.command.path}: ${presence(facts.command.present)}`,
  ];
  if (facts.product.present)
    lines.push(
      `collect job ${facts.collect.label}: ${facts.collect.loaded ? 'loaded' : 'not loaded'}`,
    );
  if (facts.repo === null)
    lines.push(`repository: unknown (${facts.projectFileNote})`);
  else if (!facts.product.present) {
    lines.push(
      facts.projectFile === 'valid'
        ? `project file: ${PROJECT_FILE_PATH} is on ${facts.defaultBranch} of ${facts.repo}`
        : `project file: ${facts.projectFileNote}`,
    );
    if (facts.checkout)
      lines.push(checkoutLine('project checkout', facts.checkout));
    else if (facts.suggested)
      lines.push(checkoutLine('suggested project checkout', facts.suggested));
  }
  return lines;
}

/** Why the installation cannot be made or kept as it is, with what to do; null when it can. */
function blocker(
  facts: InstallationFacts,
): { line: string; fix: string } | null {
  if (!facts.home)
    return {
      line: 'installation: its home is unknown, since the project settings do not load',
      fix: 'see the state step below for why the project settings do not load',
    };
  if (facts.repo === null)
    return {
      line: `installation: no repository (${facts.projectFileNote})`,
      fix: 'run crewmill setup <owner/repo>',
    };
  if (facts.product.present && !same(facts.product.origin, facts.repo)) {
    const name = facts.installation;
    return {
      line: `installation ${name ?? 'default'} serves ${facts.product.origin ?? 'another repository'}, not ${facts.repo}`,
      fix: `add ${facts.repo} to it with crewmill${name ? `-${name}` : ''} onboard ${facts.repo} --join ${name ?? 'default'}, or give it an installation of its own: ${ownInstallationText(facts.repo, facts.fromPackage)}`,
    };
  }
  if (facts.product.present) return null;
  if (facts.projectFile !== 'valid')
    return {
      line: `installation: not made, since ${facts.projectFileNote}`,
      fix: `merge the onboarding pull request of ${facts.repo} (crewmill setup --only project-file opens it), then run setup again`,
    };
  if (facts.registryError)
    return {
      line: `installation: the installations of this Mac cannot be read (${facts.registryError}), so the checkout cannot be checked against their homes`,
      fix: `repair or move away ${registryFile(facts.userHome)}, then run setup again`,
    };
  const checkout = facts.checkout;
  if (checkout?.occupied)
    return {
      line: `${checkout.path} is taken by something that is not a Git checkout`,
      fix: `answer ${CHECKOUT_QUESTION} with another folder, or move ${checkout.path} away, then run setup again`,
    };
  if (checkout?.rootRefusal)
    return {
      line: checkout.rootRefusal,
      fix: `answer ${CHECKOUT_QUESTION} with a checkout of its own (a clone, not a worktree of one elsewhere), then run setup again`,
    };
  if (checkout?.present && !same(checkout.origin, facts.repo))
    return {
      line: `${checkout.path} is already ${checkout.origin ? `a checkout of ${checkout.origin}` : 'a checkout whose GitHub origin cannot be read'}, not ${facts.repo}`,
      fix: `answer ${CHECKOUT_QUESTION} with another folder, or move ${checkout.path} away, then run setup again`,
    };
  return null;
}

function questionsFor(facts: InstallationFacts): Question[] {
  if (facts.product.present || facts.repo === null) return [];
  if (facts.projectFile !== 'valid' || !facts.home) return [];
  const suggested = facts.suggested;
  const suggestion =
    suggested &&
    refuseCheckout(suggested.path, facts) === undefined &&
    !suggested.occupied &&
    !suggested.rootRefusal &&
    (!suggested.present || same(suggested.origin, facts.repo))
      ? suggested
      : null;
  return [
    {
      id: CHECKOUT_QUESTION,
      prompt: `Where should the project's own checkout of ${facts.repo} go? The factory keeps it: its program folder (handovers) and the builders' worktrees live there`,
      kind: 'text',
      ...(suggestion
        ? {
            suggestion: suggestion.path,
            reason: suggestion.present
              ? `already a checkout of ${facts.repo}`
              : facts.suggestedReason,
          }
        : {}),
      validate: (value) => refuseCheckout(value, facts),
    },
  ];
}

/** What `install.sh` makes, for the preview. */
function installerDetail(facts: InstallationFacts): string[] {
  const bin = dirname(facts.command.path);
  const suffix = facts.installation ? `-${facts.installation}` : '';
  return [
    `home: ${facts.home} (mode 700)`,
    `product: ${facts.product.path}, a clone of ${facts.repo} at origin/${facts.defaultBranch} that each update moves to it`,
    `app: ${join(facts.home, 'app')}, the factory's release of its origin/main, with its pinned dependencies`,
    `commands: ${join(bin, `crewmill${suffix}`)} and ${join(bin, `crewmill-task${suffix}`)}`,
    `job: collect, every 2 minutes (${facts.scheduler})`,
  ];
}

function planFor(facts: InstallationFacts, answers: Answers): Change[] {
  if (blocker(facts) || facts.repo === null) return [];
  if (facts.product.present) {
    // Made, or half made by a run that stopped: install.sh finishes it from
    // the product checkout it already has.
    if (facts.appPresent && facts.command.present && facts.collect.loaded)
      return [];
    return [
      {
        kind: 'command',
        summary: `finish the installation from ${facts.product.path}`,
        command: 'bash',
        args: [facts.installer],
        detail: installerDetail(facts),
      },
    ];
  }
  const checkout = facts.checkout;
  if (
    !checkout ||
    checkout.path !== checkoutPath(answers[CHECKOUT_QUESTION], facts.userHome)
  )
    return [];
  const changes: Change[] = [];
  // The clone and the installer run without the settings that point git at
  // another repository, so install.sh keeps the checkout that was checked.
  const unset = facts.gitSettings.flatMap((key) => ['-u', key]);
  if (!checkout.present)
    changes.push(
      unset.length
        ? {
            kind: 'command',
            summary: `clone ${facts.repo}: the project's own checkout, which the factory keeps`,
            command: '/usr/bin/env',
            args: [
              ...unset,
              'gh',
              'repo',
              'clone',
              cloneUrl(facts.repo),
              checkout.path,
            ],
          }
        : {
            kind: 'command',
            summary: `clone ${facts.repo}: the project's own checkout, which the factory keeps`,
            command: 'gh',
            args: ['repo', 'clone', cloneUrl(facts.repo), checkout.path],
          },
    );
  changes.push({
    kind: 'command',
    summary: `install the factory for ${facts.repo} from ${checkout.path}`,
    command: '/usr/bin/env',
    args: [
      ...unset,
      `FACTORY_PRODUCT_REPO=${checkout.path}`,
      'bash',
      facts.installer,
    ],
    detail: installerDetail(facts),
  });
  return changes;
}

function verifyFor(facts: InstallationFacts): Check[] {
  const stop = blocker(facts);
  if (stop)
    return [
      { name: 'installation', ok: false, lines: [stop.line], fix: stop.fix },
    ];
  const missing = [
    ...(facts.product.present
      ? []
      : [`product checkout ${facts.product.path}`]),
    ...(facts.appPresent ? [] : [`app ${join(facts.home, 'app')}`]),
    ...(facts.command.present ? [] : [`command ${facts.command.path}`]),
    ...(facts.product.present && !facts.collect.loaded
      ? [`collect job ${facts.collect.label}`]
      : []),
  ];
  if (missing.length)
    return [
      {
        name: 'installation',
        ok: false,
        lines: [`installation: missing ${missing.join(', ')}`],
        fix: `run setup again, which runs ${facts.installer}`,
      },
    ];
  return [
    {
      name: 'installation',
      ok: true,
      lines: [
        `installation ${facts.installation ?? 'default'}: ${facts.home} serves ${facts.repo}, with its app, ${facts.command.path} and ${facts.collect.label}`,
      ],
    },
  ];
}

export function createInstallationStep(
  options: InstallationStepOptions = {},
): SetupStep<InstallationFacts> {
  return {
    id: 'installation',
    title:
      'the installation: its home, the factory app, the product checkout, the commands and the collect job',
    approval: 'installs the factory and its collect job',

    async detect(context): Promise<Detected<InstallationFacts>> {
      const facts = await inspectInstallation(context, options);
      return { lines: detectionLines(facts), facts };
    },

    questions: ({ facts }) => questionsFor(facts),

    plan: ({ facts }, answers) => planFor(facts, answers),

    apply: performAll,

    async verify(context) {
      return verifyFor(await inspectInstallation(context, options));
    },
  };
}

export const installationStep = createInstallationStep();
