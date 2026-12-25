// The `installation` setup step (docs/plans/easy-setup-and-runtimes.md, "The
// steps", step 4): the installation's home, the factory app, the product
// checkout, the commands and the collect job, which the top-level `install.sh`
// makes. It runs after `project-file`, since `install.sh` reads the project
// file from the product's default branch: until the onboarding pull request is
// merged it plans nothing and says so.
//
// On a Mac with no installation it clones the repository where `crewmill
// onboard --new` clones one (`<scratch>/onboard/<installation>/<owner>/<name>`),
// the checkout `install.sh` takes its origin and program folder from, then runs
// `install.sh` with it. An installation that serves the repository is left
// alone, and one that serves another repository stops the step with the two
// ways on: join it (`crewmill onboard`) or make one of its own
// (`FACTORY_INSTALLATION`).
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { installationName, withName } from '../../installation.ts';
import { FACTORY_SCRATCH } from '../../project-bootstrap.ts';
import { PROJECT_FILE_PATH } from '../github-read.ts';
import { resolveProductCheckout } from '../product-checkout.ts';
import {
  performAll,
  type Change,
  type Check,
  type Detected,
  type SetupContext,
  type SetupStep,
} from '../step.ts';
import { inspectProjectFile } from './project-file.ts';

/** This checkout's `scripts/factory`, which holds `install.sh`. */
const SCRIPTS_DIR = resolve(import.meta.dirname, '../..');

const GITHUB_ORIGIN =
  /^(?:https:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/;

export interface CheckoutFacts {
  path: string;
  present: boolean;
  /** `owner/name` of its GitHub origin; null when absent or not GitHub. */
  origin: string | null;
}

export interface InstallationFacts {
  /** The `FACTORY_INSTALLATION` name; null for the default installation. */
  installation: string | null;
  home: string;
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
  /** The checkout `install.sh` is given (`FACTORY_PRODUCT_REPO`). */
  clone: CheckoutFacts;
  installer: string;
}

export interface InstallationStepOptions {
  /** Directory holding `install.sh`; defaults to this checkout's `scripts/factory`. */
  scriptsDir?: string;
  /** The product checkout (tests); defaults to FACTORY_PRODUCT_DIR or `<home>/product`. */
  checkout?: string;
}

/** `https://github.com/<repo>.git`, as `crewmill onboard` clones one. */
const cloneUrl = (repo: string) => `https://github.com/${repo}.git`;

function checkoutFacts(context: SetupContext, path: string): CheckoutFacts {
  const present = existsSync(join(path, '.git'));
  if (!present) return { path, present, origin: null };
  const read = context.run('git', ['-C', path, 'remote', 'get-url', 'origin'], {
    env: context.env,
    timeoutMs: 10_000,
  });
  const origin =
    read.code === 0
      ? (GITHUB_ORIGIN.exec(read.stdout.trim())?.[1] ?? null)
      : null;
  return { path, present, origin };
}

const same = (a: string | null, b: string | null) =>
  a !== null && b !== null && a.toLowerCase() === b.toLowerCase();

export function inspectInstallation(
  context: SetupContext,
  options: InstallationStepOptions = {},
): InstallationFacts {
  const userHome = context.userHome ?? context.env.HOME ?? homedir();
  const installation = installationName(context.env) ?? null;
  const home = context.home;
  const scripts = options.scriptsDir ?? SCRIPTS_DIR;
  // The product checkout the installation's commands name: FACTORY_PRODUCT_DIR
  // (the project's own in an installation of several), else `<home>/product`.
  const productPath =
    resolveProductCheckout(context, options.checkout) ??
    (home ? join(home, 'product') : '');
  const product = productPath
    ? checkoutFacts(context, productPath)
    : { path: '', present: false, origin: null };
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
    context.env.FACTORY_SCRATCH || join(userHome, FACTORY_SCRATCH),
  );
  const clone = repo
    ? checkoutFacts(
        context,
        join(scratch, 'onboard', installation ?? 'default', ...repo.split('/')),
      )
    : { path: '', present: false, origin: null };
  return {
    installation,
    home,
    repo,
    defaultBranch: repository?.defaultBranch ?? null,
    projectFile,
    projectFileNote,
    appPresent: home !== '' && existsSync(join(home, 'app', '.git')),
    product,
    command: { path: command, present: existsSync(command) },
    clone,
    installer: join(scripts, 'install.sh'),
  };
}

const presence = (yes: boolean) => (yes ? 'present' : 'missing');

function checkoutLine(name: string, facts: CheckoutFacts) {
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
  if (facts.repo === null)
    lines.push(`repository: unknown (${facts.projectFileNote})`);
  else if (!facts.product.present) {
    lines.push(
      facts.projectFile === 'valid'
        ? `project file: ${PROJECT_FILE_PATH} is on ${facts.defaultBranch} of ${facts.repo}`
        : `project file: ${facts.projectFileNote}`,
    );
    lines.push(checkoutLine('checkout to install from', facts.clone));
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
      fix: `add ${facts.repo} to it with crewmill${name ? `-${name}` : ''} onboard ${facts.repo} --join ${name ?? 'default'}, or give it an installation of its own: FACTORY_INSTALLATION=<name> scripts/setup.sh ${facts.repo}`,
    };
  }
  if (facts.product.present) return null;
  if (facts.projectFile !== 'valid')
    return {
      line: `installation: not made, since ${facts.projectFileNote}`,
      fix: `merge the onboarding pull request of ${facts.repo} (crewmill setup --only project-file opens it), then run crewmill setup again`,
    };
  if (facts.clone.present && !same(facts.clone.origin, facts.repo))
    return {
      line: `${facts.clone.path} is already ${facts.clone.origin ? `a checkout of ${facts.clone.origin}` : 'a checkout whose GitHub origin cannot be read'}, not ${facts.repo}`,
      fix: `move ${facts.clone.path} away, then run crewmill setup again`,
    };
  return null;
}

/** What `install.sh` makes, for the preview. */
function installerDetail(facts: InstallationFacts): string[] {
  const bin = join(facts.command.path, '..');
  const suffix = facts.installation ? `-${facts.installation}` : '';
  return [
    `home: ${facts.home} (mode 700)`,
    `product: ${join(facts.home, 'product')}, a clone of ${facts.repo} at origin/${facts.defaultBranch}`,
    `app: ${join(facts.home, 'app')}, the factory's release of its origin/main, with its pinned dependencies`,
    `commands: ${join(bin, `crewmill${suffix}`)} and ${join(bin, `crewmill-task${suffix}`)}`,
    'job: collect, every 2 minutes (launchd)',
  ];
}

function planFor(facts: InstallationFacts): Change[] {
  if (blocker(facts) || facts.repo === null) return [];
  if (facts.product.present) {
    // Made, or half made by a run that stopped: install.sh finishes it from
    // the product checkout it already has.
    if (facts.appPresent && facts.command.present) return [];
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
  const changes: Change[] = [];
  if (!facts.clone.present)
    changes.push({
      kind: 'command',
      summary: `clone ${facts.repo} for install.sh to install from`,
      command: 'gh',
      args: ['repo', 'clone', cloneUrl(facts.repo), facts.clone.path],
    });
  changes.push({
    kind: 'command',
    summary: `install the factory for ${facts.repo}`,
    command: '/usr/bin/env',
    args: [`FACTORY_PRODUCT_REPO=${facts.clone.path}`, 'bash', facts.installer],
    detail: installerDetail(facts),
  });
  return changes;
}

function verifyFor(facts: InstallationFacts): Check[] {
  const stop = blocker(facts);
  if (stop)
    return [{ name: 'installation', ok: false, lines: [stop.line], fix: stop.fix }];
  const missing = [
    ...(facts.product.present ? [] : [`product checkout ${facts.product.path}`]),
    ...(facts.appPresent ? [] : [`app ${join(facts.home, 'app')}`]),
    ...(facts.command.present ? [] : [`command ${facts.command.path}`]),
  ];
  if (missing.length)
    return [
      {
        name: 'installation',
        ok: false,
        lines: [`installation: missing ${missing.join(', ')}`],
        fix: `run crewmill setup --only installation (or ${facts.installer})`,
      },
    ];
  return [
    {
      name: 'installation',
      ok: true,
      lines: [
        `installation ${facts.installation ?? 'default'}: ${facts.home} serves ${facts.repo}, with its app and ${facts.command.path}`,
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

    async detect(context): Promise<Detected<InstallationFacts>> {
      const facts = inspectInstallation(context, options);
      return { lines: detectionLines(facts), facts };
    },

    questions: () => [],

    plan: ({ facts }) => planFor(facts),

    apply: performAll,

    async verify(context) {
      return verifyFor(inspectInstallation(context, options));
    },
  };
}

export const installationStep = createInstallationStep();
