// The `crewmill setup` and `crewmill doctor` front ends: the arguments, the
// answers file, and the terminal's prompts.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parse } from 'yaml';
import { realRunner } from '../runner.ts';
import type { EngineDeps, SetupIo, SetupOptions } from './engine.ts';
import { isAnswerValue, type Answers, type Question } from './step.ts';
import { SETUP_STEPS } from './steps.ts';

export const SETUP_USAGE =
  'crewmill setup [<owner/repo>] [--dry-run] [--yes] [--answers <file>] [--only <step>] [--plan --json]';

const QUESTION_ID = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;

/** The options, or why the arguments are refused. */
export function parseSetupArgs(
  args: readonly string[],
): (Omit<SetupOptions, 'answers'> & { repo?: string }) | string {
  const options: Omit<SetupOptions, 'answers'> & { repo?: string } = {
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
      else if (arg.startsWith('-')) return `unknown option ${arg.slice(0, 30)}`;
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

export function realSetupIo(interactive: boolean): SetupIo {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  return {
    out,
    err: (line) => process.stderr.write(`${line}\n`),
    interactive,
    ask: (question) =>
      readLine(questionPrompt(question), question.secret === true),
    confirm: async (question) =>
      /^y(es)?$/i.test((await readLine(`${question} [y/N] `, false)).trim()),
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

/** Where the setup state is kept: the installation home. */
async function installationHome() {
  const { commandPaths } = await import('../command-registry.ts');
  const { sharedRoot } = await import('../log.ts');
  return sharedRoot(await commandPaths(false));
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
    home = await installationHome();
  } catch (error) {
    if (!forDoctor) throw error;
    home = '';
  }
  return {
    steps: SETUP_STEPS,
    home,
    userHome: homedir(),
    uid: process.getuid?.() ?? 0,
    env: process.env,
    run: realRunner,
    io,
  };
}

/** `crewmill setup`: the exit status. */
export async function setupCommand(
  args: readonly string[],
  depsFor: (io: SetupIo) => Promise<EngineDeps> = realEngineDeps,
  interactive = process.stdin.isTTY === true,
): Promise<number> {
  const parsed = parseSetupArgs(args);
  if (typeof parsed === 'string') {
    process.stderr.write(`setup: ${parsed}\nusage: ${SETUP_USAGE}\n`);
    return 2;
  }
  const { runSetup } = await import('./engine.ts');
  let answers: Answers;
  try {
    answers = parsed.answersFile ? loadAnswersFile(parsed.answersFile) : {};
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  const { repo, ...options } = parsed;
  const io = realSetupIo(interactive && !parsed.answersFile);
  let deps: EngineDeps;
  try {
    deps = await depsFor(io);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
  return runSetup(deps, {
    ...options,
    answers: repo === undefined ? answers : { ...answers, repo },
  });
}

/** `crewmill doctor`: the exit status. */
export async function doctorCommand(
  args: readonly string[],
  depsFor: (io: SetupIo) => Promise<EngineDeps> = (io) =>
    realEngineDeps(io, true),
): Promise<number> {
  if (args.length > 0) {
    process.stderr.write('usage: crewmill doctor\n');
    return 2;
  }
  const { runDoctorSteps } = await import('./engine.ts');
  return runDoctorSteps(await depsFor(realSetupIo(false)));
}
