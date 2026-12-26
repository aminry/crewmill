import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { commandPaths } from './command-registry.ts';

export async function runResetCommand(
  rest: string[],
  verb: 'staging-reset' | 'reset-end' | 'lock',
) {
  const { OPS_HOOKS, PRODUCT, RESET_RECIPES_TEXT } =
    await import('./project.ts');
  const { readRoster } = await import('./product.ts');
  const { withLock } = await import('./lock.ts');
  const { sharedRoot } = await import('./log.ts');
  const { realRunner } = await import('./runner.ts');
  const { runResetHook } = await import('./reset-command.ts');
  const { current, record } = await import('./state.ts');
  const { stagingBudget } = await import('./project-input.ts');
  const { opsCheckout } = await import('./command-operations.ts');
  const paths = await commandPaths();
  const hook = OPS_HOOKS.scheduled.find(({ id }) => id === 'staging-resets');
  if (!hook) {
    process.stderr.write(
      'Staging reset product hook is missing from project settings\n',
    );
    return 1;
  }
  const stagingWorkflow = PRODUCT.workflows.staging;
  const stagingDatabase = PRODUCT.databases?.staging;
  const workerPackage = PRODUCT.workerPackage;
  if (
    !stagingWorkflow ||
    !stagingDatabase ||
    !workerPackage ||
    !RESET_RECIPES_TEXT
  ) {
    process.stderr.write(
      'Staging reset requires a staging workflow, database, worker package and reset recipes\n',
    );
    return 1;
  }
  return runResetHook(
    hook,
    opsCheckout,
    verb,
    rest,
    {
      project: {
        repo: PRODUCT.repo,
        base: PRODUCT.base,
        stagingWorkflow,
        stagingDatabase,
        workerPackage,
        recipesText: RESET_RECIPES_TEXT,
      },
      store: {
        root: paths.root,
        current: () => current(paths),
        record: (decide, now) => record(paths, decide, { now }),
        withLock,
      },
      run: realRunner,
      budget: stagingBudget,
      now: () => new Date(),
      env: process.env,
      leadSession: () => readRoster()?.lead,
      runCommand: (command, args) =>
        spawnSync(command, args, { stdio: 'inherit' }).status ?? 1,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    },
    { installation: sharedRoot(paths) },
  );
}
