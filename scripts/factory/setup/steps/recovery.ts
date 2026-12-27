import type { Runner } from '../../runner.ts';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performAll, type SetupStep, type Check } from '../step.ts';

// Loaded only by doctor, after the checkout and home have been resolved.
export function recoveryStep(
  directWriter: Runner,
  now: () => Date = () => new Date(),
  {
    worktrees = true,
  }: {
    /**
     * Check finished worktrees too. Their repairs are all owner-only, which
     * the watch job's repair pass never runs, and the workspace sweep job
     * reports them itself, so that pass leaves them out.
     */
    worktrees?: boolean;
  } = {},
): SetupStep {
  return {
    id: 'recovery',
    title: 'sessions and finished worktrees',
    detect: async () => ({ facts: {}, lines: [] }),
    questions: () => [],
    plan: () => [],
    apply: performAll,
    async verify(context) {
      const { factoryPaths, sharedRoot } = await import('../../log.ts');
      const { runtimeFor } = await import('../../runtime/index.ts');
      const {
        programDirectory,
        readRoster,
        productWorktreeRepository,
        PRODUCT_DIR,
      } = await import('../../product.ts');
      const { sessionChecks } = await import('../../doctor-sessions.ts');
      const run = context.run;
      // Doctor's writer, open only while one approved repair applies; the
      // direct one only for a caller that passes none.
      const writer = () => context.repairRunner ?? directWriter;
      const paths = factoryPaths(context.env);
      const home = context.userHome ?? homedir();
      const installationHome = sharedRoot(paths, context.env);
      const { rosterPath } = await import('../../seat-state.ts');
      const approvedRuntime = () =>
        runtimeFor(writer(), { root: installationHome, env: context.env });
      const runtime = runtimeFor(run, {
        root: installationHome,
        env: context.env,
      });
      const program = programDirectory(context.env);
      if (!program) throw new Error('program folder could not be located');
      const checks: Check[] = [];
      try {
        checks.push(
          ...sessionChecks({
            paths,
            runtime,
            program,
            now,
            run,
            userHome: home,
            env: context.env,
            approvedRuntime,
          }),
        );
      } catch (error) {
        checks.push({
          name: 'sessions',
          ok: false,
          lines: [],
          error: String(error),
        });
      }
      if (!worktrees) return checks;
      try {
        const { sharedScratchRoot, defaultScratchRoot } =
          await import('../../scratch.ts');
        const {
          workspaceChecks,
          paseoWorktreesRel,
          DEFAULT_REPO_SLUG,
          DEFAULT_PRODUCT_CHECKOUT_REL,
        } = await import('../../workspace-sweep.ts');

        const repo = productWorktreeRepository();
        const workspace: import('../../workspace-sweep.ts').WorkspaceSweepDeps =
          {
            installationHome,
            paths,
            runtime,
            now,
            run,
            mode: 'on',
            home,
            repo,
            protectedRepos: [PRODUCT_DIR],
            repoSlug: DEFAULT_REPO_SLUG,
            productCheckout:
              context.env.FACTORY_PRODUCT_CHECKOUT ??
              join(home, DEFAULT_PRODUCT_CHECKOUT_REL),
            scratchRoot: sharedScratchRoot(
              context.env.FACTORY_SCRATCH,
              defaultScratchRoot(home),
            ),
            paseoWorktrees:
              context.env.FACTORY_PASEO_WORKTREES ??
              (runtime.kind === 'standalone'
                ? ''
                : join(home, paseoWorktreesRel(run, home, undefined, runtime))),
            roster: () => readRoster(rosterPath(paths.root)),
            cwd: realpathSync(process.cwd()),
            uid: context.uid ?? process.getuid?.() ?? 0,
            lstat: lstatSync,
            out: () => {},
            tell: () => false,
          };
        checks.push(
          ...workspaceChecks({
            ...workspace,
            approved: () => ({
              ...workspace,
              run: writer(),
              runtime: approvedRuntime(),
            }),
          }),
        );
      } catch (error) {
        checks.push({
          name: 'worktrees',
          ok: false,
          lines: [],
          error: String(error),
        });
      }
      return checks;
    },
  };
}
