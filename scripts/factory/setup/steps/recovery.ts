import type { Runner } from '../../runner.ts';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performAll, type SetupStep, type Check } from '../step.ts';

// Loaded only by doctor, after the checkout and home have been resolved.
export function recoveryStep(
  run: Runner,
  now: () => Date = () => new Date(),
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
      const paths = factoryPaths(context.env);
      const runtime = runtimeFor(run, {
        root: sharedRoot(paths, context.env),
        env: context.env,
      });
      const program = programDirectory(context.env);
      if (!program) throw new Error('program folder could not be located');
      const checks: Check[] = [];
      try {
        checks.push(...sessionChecks({ paths, runtime, program, now, run }));
      } catch (error) {
        checks.push({
          name: 'sessions',
          ok: false,
          lines: [],
          error: String(error),
        });
      }
      try {
        const { defaultScratchRoot } = await import('../../scratch.ts');
        const {
          workspaceChecks,
          paseoWorktreesRel,
          DEFAULT_REPO_SLUG,
          DEFAULT_PRODUCT_CHECKOUT_REL,
        } = await import('../../workspace-sweep.ts');
        const home = context.userHome ?? homedir();
        const repo = productWorktreeRepository();
        checks.push(
          ...workspaceChecks({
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
            scratchRoot: context.env.FACTORY_SCRATCH ?? defaultScratchRoot(),
            paseoWorktrees:
              context.env.FACTORY_PASEO_WORKTREES ??
              (runtime.kind === 'standalone'
                ? ''
                : join(home, paseoWorktreesRel(run, home, undefined, runtime))),
            roster: () => readRoster(),
            cwd: realpathSync(process.cwd()),
            uid: process.getuid!(),
            lstat: lstatSync,
            out: () => {},
            tell: () => false,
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
