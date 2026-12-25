import { lstatSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

const USAGE = [
  'crewmill goal "<outcome>" | --from <file>  open one goal issue (label goal) for an outcome and send it to the lead, who plans it in a design pull request; a goal already open for the same outcome is sent again, not opened twice',
  "crewmill goal check <owner/repo>#<pr> [--dry-run] | <plan.md>  check a design pull request's crewmill-tasks block at its head and post the Crewmill goal plan status there, with each error's line or the estimated cost from the median finished task; a file is checked locally and nothing is posted",
];

const VERBS = new Set(['check']);

function usage() {
  process.stderr.write(USAGE.map((line) => `usage: ${line}\n`).join(''));
  return 2;
}

/** The builder roles of the project's seats, as the task block names them. */
async function projectRoles(): Promise<string[]> {
  const { PROJECT_CONFIG } = await import('../project.ts');
  return [...new Set(PROJECT_CONFIG.builderSeats.map((seat) => seat.label))];
}

async function median() {
  const { TASK_PROJECT } = await import('../project.ts');
  const { medianCost, readTaskCosts } = await import('../task-runner.ts');
  const paths = await commandPaths(false);
  return {
    median: medianCost(readTaskCosts(paths.root)),
    samples: TASK_PROJECT.costSamples,
  };
}

async function open(rest: string[]): Promise<number> {
  let text: string;
  if (rest[0] === '--from') {
    if (rest.length !== 2) return usage();
    const file = rest[1]!;
    try {
      if (!lstatSync(file).isFile()) throw new Error('not a regular file');
      text = readFileSync(file, 'utf8');
    } catch (error) {
      process.stderr.write(
        `crewmill goal: ${file} cannot be read: ${(error as Error).message}\n`,
      );
      return 1;
    }
  } else {
    // One quoted argument, so a goal's words never read as a verb or a flag.
    if (rest.length !== 1 || rest[0]!.startsWith('-')) return usage();
    text = rest[0]!;
  }
  const { PRODUCT_REPO } = await import('../project.ts');
  const { readRoster } = await import('../product.ts');
  const { realRunner } = await import('../runner.ts');
  const { isCurrentLeadSession, sendToRole } = await import('../send.ts');
  const { taskStore } = await import('../task-store/index.ts');
  const { goalCallerProblem, openGoal } = await import('../goal/goal.ts');
  await commandPaths();
  const roster = readRoster();
  const refused = goalCallerProblem(process.env, roster?.lead);
  if (refused) {
    process.stderr.write(`crewmill goal: ${refused}\n`);
    return 1;
  }
  const out = (line: string) => process.stdout.write(`${line}\n`);
  return openGoal(
    {
      store: taskStore(realRunner, { repo: PRODUCT_REPO }),
      roles: await projectRoles(),
      send: isCurrentLeadSession(process.env, roster?.lead)
        ? null
        : (message) =>
            sendToRole(
              { run: realRunner, roster, env: process.env, out },
              'lead',
              message,
            ),
      out,
    },
    text,
  );
}

async function check(rest: string[]): Promise<number> {
  const dryRun = rest.includes('--dry-run');
  const args = rest.filter((word) => word !== '--dry-run');
  if (args.length !== 1 || rest.length - args.length > 1) return usage();
  const target = args[0]!;
  const { parsePullRef, checkDesignPull, planReport } =
    await import('../goal/goal.ts');
  const { checkPlan, estimatePlan } = await import('../goal/plan.ts');
  const out = (line: string) => process.stdout.write(`${line}\n`);
  const roles = await projectRoles();
  const cost = await median();
  const pull = parsePullRef(target);
  if (!pull) {
    if (dryRun) return usage();
    let text: string;
    try {
      if (!lstatSync(target).isFile()) throw new Error('not a regular file');
      text = readFileSync(target, 'utf8');
    } catch (error) {
      process.stderr.write(
        `crewmill goal check: ${target} is not <owner/repo>#<pr> and cannot be read as a plan: ${(error as Error).message}\n`,
      );
      return 2;
    }
    const result = checkPlan(text, { roles });
    for (const line of planReport(
      target,
      result,
      result.errors.length
        ? null
        : estimatePlan(result.tasks.length, cost.median),
      cost.samples,
    ))
      out(line);
    return result.errors.length ? 1 : 0;
  }
  const { PRODUCT_REPO } = await import('../project.ts');
  if (pull.repo.toLowerCase() !== PRODUCT_REPO.toLowerCase()) {
    process.stderr.write(
      `crewmill goal check: ${pull.repo} is not this project's repository (${PRODUCT_REPO}); run it for the project whose goal it plans\n`,
    );
    return 1;
  }
  const { realRunner } = await import('../runner.ts');
  const { taskStore } = await import('../task-store/index.ts');
  return checkDesignPull(
    {
      run: realRunner,
      store: taskStore(realRunner, { repo: PRODUCT_REPO }),
      roles,
      median: cost.median,
      samples: cost.samples,
      dryRun,
      out,
    },
    PRODUCT_REPO,
    pull.number,
  );
}

export default {
  names: ['goal'],
  usage: USAGE,
  async run(rest) {
    if (!rest.length) return usage();
    if (VERBS.has(rest[0]!)) return check(rest.slice(1));
    return open(rest);
  },
} satisfies Command;
