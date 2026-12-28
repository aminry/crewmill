import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { sweepReport } from '../sweep-report.ts';
import type { WorkspaceSweepDeps } from '../workspace-sweep.ts';
import { homedir } from 'node:os';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['workspace-sweep'],
  job: true,
  usage: [
    'crewmill workspace-sweep lock <absolute-path> issue <number> | until <YYYY-MM-DD>   give a registered worktree a lock with an end',
    'crewmill workspace-sweep unlock <absolute-path>   release a registered worktree lock (lead or owner)',
    'crewmill workspace-sweep          archive finished product Paseo workspaces and remove unused product git worktrees (workspace-sweep.ts; FACTORY_WORKSPACE_SWEEP)',
    "crewmill workspace-sweep release <workspace>   with the owner's OK, let the sweep save a finished standalone worktree's uncommitted changes and remove it (workspace-sweep-standalone.ts)",
  ],
  async run(rest) {
    const {
      readRoster,
      programDirectory,
      PRODUCT_DIR,
      productWorktreeRepository,
    } = await import('../product.ts');
    const { LockBusyError, withLock } = await import('../lock.ts');
    const {
      ensureRoot,
      factoryHomeDirectories,
      realHomes,
      sameFolder,
      sharedRoot,
    } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const {
      DEFAULT_PASEO_WORKTREES_REL,
      GUARDED_PASEO_WORKTREES_REL,
      DEFAULT_PRODUCT_CHECKOUT_REL,
      paseoWorktreesRel,
      DEFAULT_REPO_SLUG,
      workspaceSweep,
    } = await import('../workspace-sweep.ts');
    const { defaultScratchRoot, scratchRoots } = await import('../scratch.ts');
    const { sendToRole } = await import('../send.ts');

    const { releaseStandaloneWorktree } =
      await import('../workspace-sweep-standalone.ts');
    const { runtimeFor } = await import('../runtime/index.ts');

    const paths = await commandPaths();
    const release =
      rest[0] === 'release' && rest.length === 2 ? rest[1]! : null;
    const editLock = rest[0] === 'lock' || rest[0] === 'unlock';
    if (rest.length && !release && !editLock) {
      process.stderr.write(
        'usage: crewmill workspace-sweep [lock <path> issue <number> | lock <path> until <YYYY-MM-DD> | unlock <path> | release <workspace>]\n',
      );
      return 2;
    }
    const home = homedir();
    const scratch = process.env.FACTORY_SCRATCH ?? defaultScratchRoot();
    // A test never asks the real Paseo where an unset folder is.
    const paseoWorktrees =
      process.env.FACTORY_PASEO_WORKTREES ??
      join(
        home,
        process.env.VITEST && !DEFAULT_PASEO_WORKTREES_REL
          ? GUARDED_PASEO_WORKTREES_REL
          : paseoWorktreesRel(realRunner, home),
      );
    const productCheckout =
      process.env.FACTORY_PRODUCT_CHECKOUT ??
      join(home, DEFAULT_PRODUCT_CHECKOUT_REL);
    const sourceRepo = productWorktreeRepository();
    const repo = process.env.FACTORY_WORKSPACE_SWEEP_REPO ?? sourceRepo;
    const protectedRepos = [sourceRepo, PRODUCT_DIR];
    if (process.env.VITEST) {
      for (const realHome of realHomes()) {
        if (scratchRoots(realHome).some((root) => sameFolder(scratch, root))) {
          process.stderr.write(
            `factory: refusing the real scratch root (${scratch}) because VITEST is set\n`,
          );
          return 2;
        }
        if (
          sameFolder(
            paseoWorktrees,
            join(realHome, GUARDED_PASEO_WORKTREES_REL),
          )
        ) {
          process.stderr.write(
            `factory: refusing the real Paseo worktrees root (${paseoWorktrees}) because VITEST is set\n`,
          );
          return 2;
        }
        if (
          sameFolder(
            productCheckout,
            join(realHome, DEFAULT_PRODUCT_CHECKOUT_REL),
          )
        ) {
          process.stderr.write(
            `factory: refusing the real product checkout (${productCheckout}) because VITEST is set\n`,
          );
          return 2;
        }
        if (
          [repo, ...protectedRepos].some(
            (checkout) =>
              sameFolder(
                checkout,
                join(realHome, DEFAULT_PRODUCT_CHECKOUT_REL),
              ) ||
              factoryHomeDirectories(realHome).some((root) =>
                sameFolder(checkout, join(root, 'product')),
              ),
          )
        ) {
          process.stderr.write(
            `factory: refusing the real product repository (${repo}) because VITEST is set\n`,
          );
          return 2;
        }
      }
    }
    const program = programDirectory();
    const mode = process.env.FACTORY_WORKSPACE_SWEEP ?? 'off';
    if (!program || !['off', 'dry', 'on'].includes(mode)) {
      process.stderr.write(
        'factory: FACTORY_WORKSPACE_SWEEP is off, dry or on, and the product program directory must be found\n',
      );
      return 2;
    }
    const report = sweepReport('workspace', (line) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    );
    const deps: WorkspaceSweepDeps = {
      program,
      paths,
      run: realRunner,
      now: () => new Date(),
      mode: mode as WorkspaceSweepDeps['mode'],
      scratchRoot: scratch,
      paseoWorktrees,
      productCheckout,
      home,
      repo,
      protectedRepos,
      repoSlug: process.env.FACTORY_REPO_SLUG ?? DEFAULT_REPO_SLUG,
      roster: () => readRoster(),
      cwd: realpathSync(process.cwd()),
      uid: process.getuid!(),
      lstat: (path) => lstatSync(path),
      out: report.out,
      quickOnly: report.quickOnly,
      quickKept: report.quickKept,
      tell: (message) =>
        sendToRole(
          {
            run: realRunner,
            roster: readRoster(),
            env: process.env,
            out: () => undefined,
          },
          'lead',
          message,
        ).code === 0,
    };
    // One pass at a time: a manual run and the hourly tick never overlap.
    ensureRoot(paths);
    if (editLock) {
      const { leadOrOwner } = await import('../lead-check.ts');
      if (!leadOrOwner(process.env, () => readRoster()?.lead)) {
        process.stderr.write(
          'Only the lead or owner can change worktree locks.\n',
        );
        return 1;
      }
      const { changeWorktreeLock } = await import('../worktree-policy.ts');
      try {
        return withLock(
          join(paths.root, 'workspace-sweep.lock'),
          () => changeWorktreeLock(realRunner, repo, rest, deps.out),
          { timeoutMs: 10000 },
        );
      } catch (error) {
        if (!(error instanceof LockBusyError)) throw error;
        deps.out(
          'busy: another workspace sweep pass is running; retry once it ends',
        );
        return 1;
      }
    }
    if (release) {
      if (
        runtimeFor(realRunner, { root: sharedRoot(paths) }).kind !==
        'standalone'
      ) {
        process.stderr.write(
          "factory: release is for the standalone runtime's kept worktrees; this installation runs on Paseo\n",
        );
        return 2;
      }
      try {
        return withLock(
          join(paths.root, 'workspace-sweep.lock'),
          () => releaseStandaloneWorktree(deps, release),
          { timeoutMs: 10_000 },
        );
      } catch (error) {
        if (!(error instanceof LockBusyError)) throw error;
        process.stderr.write(
          'factory: a workspace sweep pass is running; retry once it ends\n',
        );
        return 1;
      }
    }
    if (
      mode !== 'off' &&
      runtimeFor(realRunner, { root: sharedRoot(paths) }).kind === 'paseo'
    ) {
      const { installationCheckouts } = await import('../worktree-policy.ts');
      const { installationRoot } = await import('../projects.ts');
      deps.keepFolders = installationCheckouts(
        home,
        installationRoot(),
        productWorktreeRepository,
      );
    }
    try {
      const { pressurePass } = await import('../disk-sweep.ts');
      const result = withLock(
        join(paths.root, 'workspace-sweep.lock'),
        () => {
          const pass = pressurePass(paths.root, 'workspace', deps, (options) =>
            workspaceSweep({ ...deps, ...options }),
          );
          report.workspaceResult(pass, paths.root, scratch, new Date());
          return pass;
        },
        { timeoutMs: 1_000 },
      );
      return result === 'refused' ? 1 : 0;
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      deps.out('busy: another workspace sweep pass is running; skipped');
      return 0;
    }
  },
} satisfies Command;
