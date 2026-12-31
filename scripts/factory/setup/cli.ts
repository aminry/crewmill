import { MultiSelectPrompt, wrapTextWithPrefix } from '@clack/core';
import * as ui from '@clack/prompts';
// The `crewmill setup` and `crewmill doctor` front ends: the arguments, the
// answers file, and the terminal's prompts.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parse } from 'yaml';
import { installationName, withName } from '../installation.ts';
import { FACTORY_HOME, PRODUCT_DIR } from '../project-bootstrap.ts';
import { realRunner } from '../runner.ts';
import type { Registry } from '../projects.ts';
import { callerSessionId } from '../runtime/runtime.ts';
import {
  callerFrom,
  setupPageUrl,
  DIGEST,
  NO_DASHBOARD_ORIGIN,
  ownerWordsRefusal,
  STEP_ID,
  type GivenApproval,
  type SetupCaller,
} from './approval.ts';
import type {
  EngineDeps,
  SetupIo,
  SetupOptions,
  SetupPageLink,
} from './engine.ts';
import type { SetupPasskeyProof } from './passkey-approval.ts';
import {
  isAnswerValue,
  QUESTION_ID,
  type Answers,
  type Question,
} from './step.ts';
import { SETUP_STEPS } from './steps.ts';

export const SETUP_USAGE =
  'crewmill setup [<owner/repo>] [--dry-run] [--yes] [--answers <file>] [--only <step>] [--plan --json] [--approve <step>=<digest> ... --owner-words <words>] [--only <step> --approve <step>=<digest> --owner-passkey <file>]';

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;

/** The options, or why the arguments are refused. */
export type ParsedSetupArgs = Omit<SetupOptions, 'answers' | 'ownerPasskey'> & {
  repo?: string;
  /** Where the owner's passkey yes is read from (`-` is standard input). */
  ownerPasskeyFile?: string;
};

export function parseSetupArgs(
  args: readonly string[],
): ParsedSetupArgs | string {
  const options: ParsedSetupArgs = {
    dryRun: false,
    yes: false,
    planJson: false,
  };
  let plan = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = () => {
      const next = args[++i];
      if (next === undefined || next.startsWith('--'))
        throw new Error(`${arg} needs a value`);
      return next;
    };
    try {
      if (arg === '--dry-run') options.dryRun = true;
      else if (arg === '--yes') options.yes = true;
      else if (arg === '--plan') plan = true;
      else if (arg === '--json') json = true;
      else if (arg === '--answers') options.answersFile = value();
      else if (arg === '--only') options.only = value();
      else if (arg === '--approve') {
        const given = value();
        const [step = '', digest = '', ...rest] = given.split('=');
        if (rest.length || !STEP_ID.test(step) || !DIGEST.test(digest))
          return `--approve takes <step>=<digest>, the digest a preview prints, not ${given.slice(0, 60)}`;
        const approvals: GivenApproval[] = [...(options.approvals ?? [])];
        if (approvals.some((approval) => approval.step === step))
          return `--approve names ${step} twice`;
        approvals.push({ step, digest });
        options.approvals = approvals;
      } else if (arg === '--owner-words') {
        if (options.ownerWords !== undefined)
          return '--owner-words is given twice';
        const words = value();
        const problem = ownerWordsRefusal(words);
        if (problem) return problem;
        options.ownerWords = words;
      } else if (arg === '--owner-passkey') {
        if (options.ownerPasskeyFile !== undefined)
          return '--owner-passkey is given twice';
        const next = args[++i];
        if (next === undefined || (next.startsWith('--') && next !== '-'))
          return '--owner-passkey needs a value';
        options.ownerPasskeyFile = next;
      } else if (arg.startsWith('-'))
        return `unknown option ${arg.slice(0, 30)}`;
      else if (options.repo !== undefined) return 'too many arguments';
      else if (
        !REPO.test(arg) ||
        arg.split('/')[1] === '.' ||
        arg.split('/')[1] === '..'
      )
        return `${arg.slice(0, 80)} is not a GitHub owner/repository`;
      else options.repo = arg;
    } catch (error) {
      return (error as Error).message;
    }
  }
  if (plan !== json)
    return '--plan and --json go together; --dry-run prints the readable preview';
  options.planJson = plan;
  if (plan && options.yes) return '--plan changes nothing: drop --yes';
  if (plan && options.dryRun)
    return '--plan already changes nothing: drop --dry-run';
  if (options.ownerPasskeyFile !== undefined) {
    if (options.ownerWords !== undefined)
      return '--owner-passkey and --owner-words are two answers to one question: give one';
    if (options.approvals?.length !== 1)
      return '--owner-passkey goes with one --approve <step>=<digest>, the plan it signed';
    if (options.only !== options.approvals[0]!.step)
      return `--owner-passkey applies one step: add --only ${options.approvals[0]!.step}`;
    if (options.repo === undefined)
      return '--owner-passkey needs the project it signed: give its owner/repo';
  }
  if (
    options.approvals &&
    options.ownerWords === undefined &&
    options.ownerPasskeyFile === undefined
  )
    return '--approve needs --owner-words: the owner’s yes, as they said it';
  if (options.ownerWords !== undefined && !options.approvals)
    return '--owner-words goes with --approve <step>=<digest>';
  if (options.approvals && (plan || options.dryRun))
    return '--approve records the owner’s yes for a run that makes changes: drop --plan or --dry-run';
  return options;
}

/** Read an answers file: a YAML mapping keyed by question ID. */
export function loadAnswersFile(path: string): Answers {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(
      `setup: cannot read the answers file ${path}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`,
      { cause: error },
    );
  }
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch (error) {
    throw new Error(
      `setup: the answers file ${path} is not YAML: ${(error as Error).message.split('\n')[0]}`,
      { cause: error },
    );
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(
      `setup: the answers file ${path} is a mapping of question IDs to answers`,
    );
  for (const [id, value] of Object.entries(parsed)) {
    if (!QUESTION_ID.test(id))
      throw new Error(
        `setup: the answers file ${path} has a key ${id.slice(0, 40)} that is not a question ID`,
      );
    if (!isAnswerValue(value))
      throw new Error(
        `setup: the answers file ${path} gives ${id} a value that is not plain data`,
      );
  }
  return parsed as Answers;
}

/** Read the owner's passkey yes: a JSON file, or standard input for `-`. */
export async function loadOwnerPasskey(
  path: string,
): Promise<SetupPasskeyProof> {
  let text: string;
  try {
    text = readFileSync(path === '-' ? 0 : path, 'utf8');
  } catch (error) {
    throw new Error(
      `setup: cannot read the owner passkey ${path === '-' ? 'from standard input' : path}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`,
      { cause: error },
    );
  }
  const { readSetupPasskeyProof } = await import('./passkey-approval.ts');
  try {
    return readSetupPasskeyProof(JSON.parse(text));
  } catch (error) {
    throw new Error(`setup: ${(error as Error).message}`, { cause: error });
  }
}

/** The owner keys on factory origin/main and the dashboard's origin. */
async function realOwnerPasskeys(env: NodeJS.ProcessEnv) {
  const { loadOwnerKeysFromGit } = await import('../passkey.ts');
  const { loadConfig } = await import('../dashboard/src/config.ts');
  const { tailnetOrigin } = loadConfig(env);
  if (!tailnetOrigin)
    throw new Error(
      'the dashboard has no tailnet origin (tailnet_host in its settings)',
    );
  const loaded = loadOwnerKeysFromGit();
  if (loaded.error) throw new Error(loaded.error);
  if (!loaded.keys.length)
    throw new Error('no owner passkey is registered on factory origin/main');
  return { keys: loaded.keys, origin: tailnetOrigin };
}

/**
 * The registry id the dashboard's pages take in `?project=` for this
 * repository: none without a registry or with one enabled project, which the
 * bare page serves. A registry whose enabled projects do not include this
 * repository has no page for it: the bare page would show another project's
 * plan, so that is a problem to name, not a link.
 */
export function setupPageProject(
  registry: Registry | null,
  repo: string | undefined,
): { id: string | undefined } | { problem: string } {
  if (!registry) return { id: undefined };
  const enabled = registry.projects.filter((entry) => entry.enabled);
  const entry = repo
    ? enabled.find((one) => one.repo.toLowerCase() === repo.toLowerCase())
    : undefined;
  if (!entry)
    return {
      problem: `the dashboard does not serve ${repo ?? 'this repository'} yet: it serves the enabled projects of the installation's registry, which crewmill onboard ${repo ?? '<owner/repo>'} --join <installation> adds it to`,
    };
  return { id: enabled.length > 1 ? entry.id : undefined };
}

/** The dashboard's setup page for a repository, from its settings and the registry. */
async function realSetupPage(
  env: NodeJS.ProcessEnv,
  repo: string | undefined,
): Promise<SetupPageLink> {
  const { loadConfig } = await import('../dashboard/src/config.ts');
  const { tailnetOrigin } = loadConfig(env);
  if (!tailnetOrigin) return { problem: NO_DASHBOARD_ORIGIN };
  const { installationRoot, readRegistry } = await import('../projects.ts');
  let registry: Registry | null;
  try {
    registry = readRegistry(installationRoot(env));
  } catch (error) {
    return {
      problem: `the installation's project registry cannot be read: ${(error as Error).message}`,
    };
  }
  const project = setupPageProject(registry, repo);
  if ('problem' in project) return project;
  return { url: setupPageUrl(tailnetOrigin, project.id)! };
}

/** Reads one line from the terminal; a secret's is not echoed. */
async function readLine(prompt: string, hidden: boolean) {
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const lines = createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  try {
    const answer = lines.question(prompt);
    muted = hidden;
    return await answer;
  } finally {
    lines.close();
    if (hidden) process.stdout.write('\n');
  }
}

function questionPrompt(question: Question) {
  const lines = [question.prompt];
  (question.options ?? []).forEach((option, index) =>
    lines.push(`  ${index + 1}. ${option.value}: ${option.label}`),
  );
  if (question.suggestion !== undefined && !question.secret)
    lines.push(
      `  Enter takes ${JSON.stringify(question.suggestion)}${question.reason ? ` (${question.reason})` : ''}`,
    );
  return `${lines.join('\n')}\n> `;
}

function accepted<T>(answer: T): Exclude<T, symbol> {
  if (typeof answer === 'symbol')
    throw new Error('Setup cancelled. Run setup again to resume.');
  return answer as Exclude<T, symbol>;
}

export function jobLines(
  choices: { value: string; label: string }[],
  selected: string[],
  cursor?: number,
) {
  if (cursor === undefined && !selected.length) return ['  No optional jobs'];
  return choices.flatMap(({ value, label }, index) => {
    const checked = selected.includes(value);
    if (cursor === undefined && !checked) return [];
    const prefix = `${cursor === index ? '>' : ' '} [${checked ? '✓' : ' '}] `;
    return [wrapTextWithPrefix(process.stdout, label, '      ', prefix)];
  });
}

// Clack's stock multiselect joins submitted labels with commas.
function chooseJobs(
  message: string,
  choices: { value: string; label: string }[],
  initialValues: string[],
) {
  return new MultiSelectPrompt({
    options: choices,
    initialValues,
    required: false,
    render() {
      if (this.state === 'cancel') return 'Cancelled';
      const submitted = this.state === 'submit';
      const heading = wrapTextWithPrefix(process.stdout, message, '  ');
      const lines = jobLines(
        choices,
        this.value ?? [],
        submitted ? undefined : this.cursor,
      );
      return [heading, ...lines].join('\n') + (submitted ? '\n' : '');
    },
  }).prompt();
}

export async function terminalAnswer(question: Question): Promise<string> {
  const { prompt, kind, options, suggestion } = question;
  if (question.secret)
    return accepted(await ui.password({ message: prompt, mask: '' }));
  const message =
    question.id === 'taskRunner'
      ? 'Enable the task runner? This lets paid builder sessions start on open task issues and enables review jobs.'
      : question.reason
        ? prompt + ' (' + question.reason + ')'
        : prompt;
  if (kind === 'boolean') {
    const initialValue = question.id === 'taskRunner' || suggestion === true;
    return accepted(await ui.confirm({ message, initialValue })) ? 'yes' : 'no';
  }
  const available =
    question.listChoices?.map((value) => ({ value, label: value })) ?? options;
  if (available?.length) {
    const choices = available.map(({ value, label }) => ({
      value,
      label: label === value ? label : value + ' - ' + label,
    }));
    if (kind === 'choice')
      return accepted(
        await ui.select({
          message,
          options: choices,
          initialValue: typeof suggestion === 'string' ? suggestion : undefined,
        }),
      );
    if (kind === 'list') {
      const initialValues = Array.isArray(suggestion) ? suggestion : [];
      if (question.id === 'jobs') {
        const jobs = accepted(
          await chooseJobs(
            message,
            choices,
            initialValues.filter((value) => typeof value === 'string'),
          ),
        );
        return jobs?.length ? jobs.join(',') : 'none';
      }
      const selected = accepted(
        await ui.multiselect({
          message,
          options: choices,
          initialValues,
          required: true,
        }),
      );
      // A blank answer accepts the suggestion, so send the explicit opt-out.
      return selected.length ? selected.join(',') : 'none';
    }
  }
  const fallback = Array.isArray(suggestion)
    ? suggestion.join(', ')
    : typeof suggestion === 'string'
      ? suggestion
      : undefined;
  const answer = accepted(
    await ui.text({
      message,
      defaultValue: fallback,
      placeholder: fallback,
    }),
  );
  // Let the engine take the original list: a check name can contain commas.
  return Array.isArray(suggestion) && answer === fallback ? '' : answer;
}

export function realSetupIo(
  interactive: boolean,
  styled = interactive && !!process.stdin.isTTY && !!process.stdout.isTTY,
): SetupIo {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  return {
    out,
    err: (line) => process.stderr.write(`${line}\n`),
    interactive,
    ...(styled
      ? {
          async detecting<T>(detect: () => Promise<T>) {
            // Keep stdin and process signals under Node's control during probes.
            const frames = ['|', '/', '-', '\\'];
            let frame = 0;
            const timer = setInterval(() => {
              process.stdout.write(
                '\r' +
                  frames[frame++ % frames.length] +
                  ' Checking installation',
              );
            }, 100);
            try {
              const result = await detect();
              out('\r\x1b[2KDetection complete');
              return result;
            } catch (error) {
              out('\r\x1b[2KDetection failed');
              throw error;
            } finally {
              clearInterval(timer);
            }
          },
          showDetails: async (message = 'Show full change details?') =>
            accepted(
              await ui.confirm({
                message,
                initialValue: false,
              }),
            ),
        }
      : {}),
    ask: styled
      ? terminalAnswer
      : (question) =>
          readLine(questionPrompt(question), question.secret === true),
    confirm: styled
      ? async (message) =>
          accepted(await ui.confirm({ message, initialValue: true }))
      : async (question) =>
          /^y(es)?$/i.test(
            (await readLine(`${question} [y/N] `, false)).trim(),
          ),
    waitForPerson: async (change) => {
      if (!interactive)
        throw new Error(
          `setup: "${change.summary}" needs a person: run crewmill setup in a terminal`,
        );
      out(`By hand: ${change.summary}`);
      if (change.url) out(`  open ${change.url}`);
      for (const line of change.instructions) out(`  ${line}`);
      await readLine('Press Enter once it is done. ', false);
    },
    now: () => new Date(),
  };
}

/**
 * The environment of a first install: a run from a checkout of the factory
 * with no product checkout beside it (a Git checkout at PRODUCT_DIR) and none
 * named (`scripts/setup.sh` on a fresh clone). It acts for the installation it is about to make, so it gets
 * that installation's home and product checkout as the installed commands set
 * them (install-commands.sh); null when the environment already names one.
 */
export function firstInstallEnv(
  env: NodeJS.ProcessEnv,
  userHome: string,
  productDir = PRODUCT_DIR,
): NodeJS.ProcessEnv | null {
  // A product folder beside the clone counts only when it is a Git checkout.
  if (env.FACTORY_PRODUCT_DIR || existsSync(join(productDir, '.git')))
    return null;
  const name = installationName(env);
  const home = resolve(
    env.FACTORY_HOME ||
      join(userHome, name ? withName(FACTORY_HOME, name) : FACTORY_HOME),
  );
  return {
    ...env,
    FACTORY_HOME: home,
    FACTORY_PRODUCT_DIR: join(home, 'product'),
  };
}

/**
 * The product checkout is named once, when the process starts
 * (project-bootstrap.ts), and the steps after `installation` load the project
 * from it in this process, so a first install runs again with its environment.
 */
export type Rerun = (env: NodeJS.ProcessEnv) => number;

const realRerun: Rerun = (env) =>
  spawnSync(
    process.execPath,
    [...process.execArgv, resolve(process.argv[1]!), ...process.argv.slice(2)],
    { env, stdio: 'inherit' },
  ).status ?? 1;

/**
 * Where the setup state is kept: the installation home. Before the installation
 * has a product checkout (a first install, see firstInstallEnv) the project's
 * settings do not load yet, so the home is the one the environment names.
 */
async function installationHome(env: NodeJS.ProcessEnv) {
  if (
    env.FACTORY_HOME &&
    env.FACTORY_PRODUCT_DIR &&
    !existsSync(env.FACTORY_PRODUCT_DIR)
  )
    return resolve(env.FACTORY_INSTALLATION_HOME || env.FACTORY_HOME);
  const { commandPaths } = await import('../command-registry.ts');
  const { sharedRoot } = await import('../log.ts');
  return sharedRoot(await commandPaths(false), env);
}

/** The caller, the lead read from the project's roster. */
export async function setupCaller(
  env: NodeJS.ProcessEnv,
): Promise<SetupCaller> {
  let lead: string | undefined;
  if (callerSessionId(env) && env.FACTORY_AGENT_ROLE === 'lead')
    try {
      const { commandPaths } = await import('../command-registry.ts');
      const { readRoster } = await import('../product.ts');
      const { rosterPath } = await import('../seat-state.ts');
      lead = readRoster(rosterPath((await commandPaths(false)).root))?.lead;
    } catch {
      // No roster to read: the session is not a seated lead.
      lead = undefined;
    }
  return callerFrom(env, () => lead);
}

/**
 * The engine's dependencies on the real Mac. The doctor keeps going when the
 * project's settings stop the home from resolving: it reads no setup state,
 * and its `state` step reports why.
 */
export async function realEngineDeps(
  io: SetupIo,
  forDoctor = false,
): Promise<EngineDeps> {
  let home: string;
  try {
    home = await installationHome(process.env);
  } catch (error) {
    if (!forDoctor) throw error;
    home = '';
  }
  return {
    steps:
      forDoctor && home
        ? [
            ...SETUP_STEPS,
            (await import('./steps/recovery.ts')).recoveryStep(realRunner),
          ]
        : SETUP_STEPS,
    home,
    userHome: homedir(),
    uid: process.getuid?.() ?? 0,
    inbox: true,
    env: process.env,
    run: realRunner,
    io,
    caller: await setupCaller(process.env),
    ownerPasskeys: () => realOwnerPasskeys(process.env),
    setupPage: (repo) => realSetupPage(process.env, repo),
  };
}

/** The first install's environment, null, or the exit status of a bad installation name. */
/** Where a command runs: its environment, the user's home and the product checkout it would use. */
export interface CommandPlace {
  env: NodeJS.ProcessEnv;
  userHome: string;
  productDir: string;
}

const thisPlace = (): CommandPlace => ({
  env: process.env,
  userHome: homedir(),
  productDir: PRODUCT_DIR,
});

function firstInstallEnvOrStop(
  place: CommandPlace,
): NodeJS.ProcessEnv | null | number {
  try {
    return firstInstallEnv(place.env, place.userHome, place.productDir);
  } catch (error) {
    process.stderr.write(`setup: ${(error as Error).message}\n`);
    return 2;
  }
}

/** `crewmill setup`: the exit status. */
export async function setupCommand(
  args: readonly string[],
  depsFor: (io: SetupIo) => Promise<EngineDeps> = realEngineDeps,
  interactive = process.stdin.isTTY === true,
  rerun: Rerun = realRerun,
  place: CommandPlace = thisPlace(),
): Promise<number> {
  const parsed = parseSetupArgs(args);
  if (typeof parsed === 'string') {
    process.stderr.write(`setup: ${parsed}\nusage: ${SETUP_USAGE}\n`);
    return 2;
  }
  const first = firstInstallEnvOrStop(place);
  if (typeof first === 'number') return first;
  if (first) return rerun(first);
  const { runSetup } = await import('./engine.ts');
  let answers: Answers;
  let draft: Answers | undefined;
  let ownerPasskey: SetupPasskeyProof | undefined;
  try {
    if (parsed.answersFile === '-') {
      const invalid = new Error('setup: invalid dashboard input');
      let input;
      try {
        input = JSON.parse(readFileSync(0, 'utf8'));
      } catch {
        throw invalid;
      }
      if (
        !input ||
        typeof input.answers !== 'object' ||
        !input.answers ||
        Array.isArray(input.answers) ||
        Object.entries(input.answers).some(
          ([id, value]) =>
            !QUESTION_ID.test(id) || id === 'repo' || !isAnswerValue(value),
        )
      )
        throw invalid;
      if (parsed.ownerPasskeyFile === '-') {
        const { readSetupPasskeyProof } = await import('./passkey-approval.ts');
        ownerPasskey = readSetupPasskeyProof(input.proof);
      } else if (!parsed.planJson || parsed.ownerPasskeyFile) throw invalid;
      draft = input.answers;
      answers = {};
    } else {
      answers = parsed.answersFile ? loadAnswersFile(parsed.answersFile) : {};
      if (parsed.ownerPasskeyFile !== undefined)
        ownerPasskey = await loadOwnerPasskey(parsed.ownerPasskeyFile);
    }
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  const { repo, ...rest } = parsed;
  const options: Omit<ParsedSetupArgs, 'repo'> = { ...rest };
  delete options.ownerPasskeyFile;
  const io = realSetupIo(
    interactive && !parsed.answersFile,
    interactive &&
      !!process.stdin.isTTY &&
      !!process.stdout.isTTY &&
      !parsed.answersFile &&
      !parsed.dryRun &&
      !parsed.planJson &&
      !parsed.yes,
  );
  let deps: EngineDeps;
  try {
    deps = await depsFor(io);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
  return runSetup(deps, {
    ...options,
    ...(draft ? { draft } : {}),
    ...(ownerPasskey ? { ownerPasskey } : {}),
    answers: repo === undefined ? answers : { ...answers, repo },
  });
}

/** `crewmill doctor`: the exit status. */
export async function doctorCommand(
  args: readonly string[],
  depsFor: (io: SetupIo) => Promise<EngineDeps> = (io) =>
    realEngineDeps(io, true),
  rerun: Rerun = realRerun,
  place: CommandPlace = thisPlace(),
): Promise<number> {
  const fix = args.includes('--fix');
  const dryRun = args.includes('--dry-run');
  if (args.length !== Number(fix) + Number(dryRun)) {
    process.stderr.write('usage: crewmill doctor [--fix] [--dry-run]\n');
    return 2;
  }
  const first = firstInstallEnvOrStop(place);
  if (typeof first === 'number') return first;
  if (first) return rerun(first);
  const { processReading } = await import('../host-readings.ts');
  const deps = await depsFor(realSetupIo(Boolean(process.stdin.isTTY)));
  for (const warning of processReading()?.warnings ?? []) deps.io.err(warning);
  const { backupWarnings } = await import('../installation-backup.ts');
  try {
    const { installationRoot } = await import('../projects.ts');
    for (const warning of backupWarnings(
      deps.home || installationRoot(deps.env),
    ))
      deps.io.err(warning);
  } catch (error) {
    deps.io.err('warning: cannot check backups: ' + (error as Error).message);
  }
  const { runDoctorSteps } = await import('./engine.ts');
  return runDoctorSteps(deps, { fix, dryRun });
}
