import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import type { Deps as RecycleDeps } from '../recycle.ts';
import { homedir } from 'node:os';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['recycle'],
  usage: [
    "crewmill recycle [--dry]          replace a handed-over standing seat; run the builder slots' tasks (FACTORY_RECYCLE=off|dry|on)",
  ],
  async run(rest) {
    const { PRODUCT } = await import('../project.ts');
    const { limitOf, recordedLimits } = await import('../limit-resume.ts');
    const { realRunner } = await import('../runner.ts');
    const { projectWorktrees } = await import('../session-listing.ts');
    const { transcriptContext } = await import('../context.ts');
    const { defaultScratchRoot } = await import('../scratch.ts');
    const { recycle } = await import('../recycle.ts');
    const { current } = await import('../state.ts');
    const { programDirectory } = await import('../product.ts');
    const { reportStatus } = await import('../status-report.ts');
    const paths = await commandPaths();
    const program = programDirectory();
    const envSet = process.env.FACTORY_RECYCLE !== undefined;
    const env = process.env.FACTORY_RECYCLE ?? 'off';
    if (!program || !['off', 'dry', 'on'].includes(env)) {
      process.stderr.write(
        'factory: FACTORY_RECYCLE is off, dry or on, and the product program directory must be found\n',
      );
      return 2;
    }
    const retryBuilders = process.env.FACTORY_RETRY_BUILDERS === '1';
    const scratch = process.env.FACTORY_SCRATCH ?? defaultScratchRoot();
    const { sharedRoot } = await import('../log.ts');
    if (retryBuilders) {
      const { retryDue } = await import('../contract-priority.ts');
      if (!retryDue(sharedRoot(paths), paths.root, scratch, Date.now()))
        return 0;
    }
    const mode = (
      rest.includes('--dry') && env === 'on' ? 'dry' : env
    ) as RecycleDeps['mode'];
    const { requireVerifiedRepository } =
      await import('../repository-boundary.ts');
    if (mode === 'on') requireVerifiedRepository(paths);
    const checkout = join(program, PRODUCT.checkoutFromProgram);
    const { configuredRuntimeKind } = await import('../runtime/settings.ts');
    // Where the runtime adds a builder's worktree: Paseo's folder for this
    // project, or the standalone runtime's in the installation home.
    const worktrees =
      configuredRuntimeKind({ root: sharedRoot(paths) }) === 'standalone'
        ? (await import('../runtime/standalone/workspaces.ts')).worktreeRoot(
            sharedRoot(paths),
          )
        : undefined;
    const result = recycle(
      {
        paths,
        run: realRunner,
        processRunner: realRunner,
        now: () => new Date(),
        // A failed archive is checked again over about 30 seconds.
        pause: (ms) =>
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
        retryBuilders,
        mode,
        modeFromDefault: !envSet,
        program,
        context: (id) => transcriptContext(id),
        deskStatus: (state, now) => reportStatus(paths, state, now).join('\n'),
        roster: {
          command: process.execPath,
          args: [
            '--disable-warning=ExperimentalWarning',
            '--experimental-strip-types',
            fileURLToPath(new URL('../factory.ts', import.meta.url)),
            'roster',
            '--write',
          ],
        },
        tokenNotice: process.env.FACTORY_RECYCLE_TOKENS
          ? Number(process.env.FACTORY_RECYCLE_TOKENS)
          : undefined,
        roots: [
          worktrees ?? join(homedir(), PRODUCT.paseoWorktreeRoot),
          checkout,
        ],
        // Only the project's own Paseo worktree folder, not the shared root.
        listingRoots: [
          ...(worktrees
            ? [worktrees]
            : [projectWorktrees(realRunner)].filter((one) => one !== null)),
          checkout,
        ],
        checkout,
        scratch,
        limit: (id) => limitOf(id, process.env),
        seenLimits: () => recordedLimits(process.env, new Date()),
        out: (line) =>
          process.stdout.write(`${new Date().toISOString()} ${line}\n`),
      },
      current(paths),
    );
    if (mode === 'on') {
      const { retireScratch } = await import('../retire-scratch.ts');
      await retireScratch(paths, program);
    }
    return result === 'failed' ? 1 : 0;
  },
} satisfies Command;
