// The `state` step: what `crewmill doctor` checked before setup had steps. The
// product checkout's Git directory and default branch ref, the event log
// replayed against origin/main's owner passkeys, and the runner exposure of
// each public repository the installation serves. It asks nothing and changes
// nothing: each finding names its own fix.
import { existsSync } from 'node:fs';
import type { LoadedOwnerKeys } from '../../passkey.ts';
import { performAll, type Check, type SetupStep } from '../step.ts';

export interface StateFacts {
  /** Null when the project's configuration stops the factory from naming it. */
  home: string | null;
  homePresent: boolean;
  log: string | null;
  logPresent: boolean;
  checkout: string;
  checkoutPresent: boolean;
}

const present = (yes: boolean) => (yes ? 'present' : 'missing');

/** A check whose code could not run at all: its error is the finding. */
async function guarded(
  name: string,
  check: () => Promise<Check>,
): Promise<Check> {
  try {
    return await check();
  } catch (error) {
    // As the doctor before steps did: the reason on stderr.
    return { name, ok: false, lines: [], error: (error as Error).message };
  }
}

export interface StateStepOptions {
  /** Defaults to reading origin/main's owner-keys.json after a fetch. */
  loadKeys?: () => LoadedOwnerKeys;
  /** Defaults to the product checkout this process serves. */
  checkout?: string;
  /**
   * Only what the work item repairs need (the watch job's repair pass): the
   * event log replay they wait on, without the checkout and runner exposure
   * checks, which have no repair and cost GitHub reads on every pass.
   */
  repairsOnly?: boolean;
}

export function createStateStep(
  options: StateStepOptions = {},
): SetupStep<StateFacts> {
  return {
    id: 'state',
    title:
      'the product checkout, the event log and owner passkeys, and runner exposure',

    async detect(context) {
      const { PRODUCT_DIR } = await import('../../project-bootstrap.ts');
      const checkout = options.checkout ?? PRODUCT_DIR;
      const lines: string[] = [];
      let paths: { root: string; log: string } | null = null;
      try {
        // log.ts reads the project's settings, which may refuse to load.
        const { factoryPaths } = await import('../../log.ts');
        paths = factoryPaths({
          ...context.env,
          FACTORY_HOME: context.env.FACTORY_HOME || context.home,
        });
        const { heldWorkspaces } = await import('../../workspace-holds.ts');
        for (const hold of heldWorkspaces(paths.root))
          lines.push(`warning: ${hold}`);
        lines.push(
          `project home ${paths.root}: ${present(existsSync(paths.root))}`,
          `event log ${paths.log}: ${present(existsSync(paths.log))}`,
        );
      } catch (error) {
        lines.push(`project home: unknown (${(error as Error).message})`);
      }
      lines.push(
        `product checkout ${checkout}: ${present(existsSync(checkout))}`,
      );
      const facts: StateFacts = {
        home: paths?.root ?? null,
        homePresent: paths !== null && existsSync(paths.root),
        log: paths?.log ?? null,
        logPresent: paths !== null && existsSync(paths.log),
        checkout,
        checkoutPresent: existsSync(checkout),
      };
      return { facts, lines };
    },

    questions: () => [],
    plan: () => [],
    apply: performAll,

    async verify(context) {
      // Before project.ts is imported, which may fail on a damaged ref.
      const checks: Check[] = [];
      if (!options.repairsOnly)
        checks.push(
          await guarded('product checkout', async () => {
            const { checkProductCheckout } =
              await import('../../checkout-doctor.ts');
            const { PRODUCT_DIR } = await import('../../project-bootstrap.ts');
            const report = checkProductCheckout(
              options.checkout ?? PRODUCT_DIR,
            );
            return {
              name: 'product checkout',
              ok: report.ok,
              lines: report.lines,
            };
          }),
        );
      const log = await guarded('event log', async () => {
        const { runDoctor } = await import('../../doctor.ts');
        const { factoryPaths } = await import('../../log.ts');
        const report = runDoctor({
          paths: factoryPaths({
            ...context.env,
            FACTORY_HOME: context.env.FACTORY_HOME || context.home,
          }),
          ...(!options.repairsOnly && context.checking
            ? { checkOpen: context.run }
            : {}),
          ...(options.loadKeys ? { loadKeys: options.loadKeys } : {}),
        });
        return { name: 'event log', ok: report.ok, lines: report.lines };
      });
      // The repair pass logs a check's error, so a replay that keeps the
      // work items from being checked is said, not passed over.
      if (options.repairsOnly && !log.ok && !log.error)
        log.error = `the event log replay failed, so no work item was checked: ${log.lines
          .filter((line) => /ERROR|unverified owner resolves: [1-9]/.test(line))
          .join('; ')}`;
      checks.push(log);
      if (!options.repairsOnly)
        checks.push(
          await guarded('runner exposure', async () => {
            const { checkRunnerExposure } =
              await import('../../runner-exposure.ts');
            const { FACTORY, PRODUCT, COMMIT_IDENTITY } =
              await import('../../project.ts');
            const report = checkRunnerExposure(
              context.run,
              [FACTORY.repo, PRODUCT.repo],
              COMMIT_IDENTITY ? undefined : PRODUCT.repo,
            );
            return {
              name: 'runner exposure',
              ok: report.ok,
              lines: report.lines,
            };
          }),
        );
      if (context.checking && log.ok) {
        try {
          const { workItemChecks } = await import('../../work-item-repairs.ts');
          const { factoryPaths } = await import('../../log.ts');
          const { taskStore } = await import('../../task-store/index.ts');
          const env = {
            ...context.env,
            FACTORY_HOME: context.env.FACTORY_HOME || context.home,
          };
          const paths = factoryPaths(env);
          const { runtimeFor } = await import('../../runtime/index.ts');
          const { sharedRoot } = await import('../../log.ts');
          const runtime = runtimeFor(context.run, {
            root: sharedRoot(paths, env),
            env,
          });
          checks.push(
            ...workItemChecks(
              paths,
              taskStore(context.run),
              () => {
                if (!context.repairRunner)
                  throw new Error('missing doctor runner');
                return taskStore(context.repairRunner);
              },
              (id) => runtime.inspect(id),
            ),
          );
        } catch (error) {
          checks.push({
            name: 'work items',
            ok: false,
            lines: [],
            error: String(error),
          });
        }
      }
      return checks;
    },
  };
}

export const stateStep = createStateStep();
