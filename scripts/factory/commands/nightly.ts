import { join, resolve } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['nightly'],
  usage: [
    "crewmill nightly                  (the watch job's: dispatch the nightly full run when none has started by 03:05Z; `nightly-dispatch.off` in the factory home stops it)",
  ],
  async run() {
    const { OPS_HOOKS, PRODUCT, RUNNER_CONFIG, MAIN_SAFETY, MAIN_HEALTH } =
      await import('../project.ts');
    const { opsHookFailure, runOpsHook } = await import('../ops-hook.ts');
    const { readMergeFreeze } = await import('../merge-freeze.ts');
    const { nightlyAdmission } = await import('../nightly-admission.ts');
    const { withLock } = await import('../lock.ts');
    const { realRunner } = await import('../runner.ts');
    const { opsCheckout } = await import('../command-operations.ts');
    const paths = await commandPaths();
    const ciProject = {
      repo: PRODUCT.repo,
      base: PRODUCT.base,
      workflow: PRODUCT.workflows.ci,
    };
    const hook = OPS_HOOKS.scheduled.find(
      ({ id, trigger }) =>
        id === 'nightly-dispatch' && trigger === 'watch-tick',
    );
    const releasePriority = OPS_HOOKS.watchProbes.some(
      ({ id }) => id === 'merge-freeze',
    );
    // A project that declares no nightly-dispatch hook has no nightly run.
    if (!hook) return 0;
    const freeze = (now: Date) => readMergeFreeze(paths.root, now);
    if (!releasePriority) {
      let failure = 'Nightly dispatch hook failed';
      try {
        const result = runOpsHook(
          hook,
          opsCheckout,
          [
            resolve(paths.root),
            PRODUCT.repo,
            PRODUCT.base,
            PRODUCT.workflows.ci,
            RUNNER_CONFIG.nightlyPool,
          ],
          { factoryHome: paths.root },
        );
        process.stdout.write(result.stdout);
        if (result.code === 0) return 0;
      } catch (error) {
        failure = opsHookFailure(failure, error);
      }
      process.stderr.write(`${failure}\n`);
      return 1;
    }
    const { fullRunFixes } = await import('../full-run-fixes.ts');
    const now = new Date();
    withLock(join(paths.root, 'nightly-admission.lock'), () =>
      nightlyAdmission({
        root: paths.root,
        now,
        run: realRunner,
        fixes: (dispatches, schedules) =>
          fullRunFixes(
            paths.root,
            now.getTime(),
            realRunner,
            { ...ciProject, owner: PRODUCT.owner },
            Boolean(MAIN_HEALTH) && MAIN_SAFETY.holdForFixes !== false,
            dispatches,
            schedules,
          ),
        project: { ...ciProject, pool: RUNNER_CONFIG.nightlyPool },
        freeze: () => freeze(now),
        out: (line) => process.stdout.write(`${now.toISOString()} ${line}\n`),
      }),
    );
    return 0;
  },
} satisfies Command;
