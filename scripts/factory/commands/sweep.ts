import { lstatSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { sweepReport } from '../sweep-report.ts';
import type { SweepDeps } from '../sweep.ts';
import { homedir } from 'node:os';
import { commandPaths, type Command } from '../command-registry.ts';

export async function sweepInputs(
  paths: SweepDeps['paths'],
  scratch: string,
  mode: SweepDeps['mode'],
  program: string,
): Promise<SweepDeps> {
  const { readRoster, PRODUCT_DIR, productWorktreeRepository } =
    await import('../product.ts');
  const { realRunner } = await import('../runner.ts');
  const { defaultContextDirs } = await import('../context.ts');
  const { installationRoot, projectHome, readRegistry } =
    await import('../projects.ts');
  const installation = installationRoot();
  const registry = readRegistry(installation);
  const projects = registry ? registry.projects : [];
  return {
    projects: projects.map((entry) => ({
      repo: entry.repo,
      home: projectHome(installation, entry),
    })),
    paths,
    run: realRunner,
    now: () => new Date(),
    mode,
    root: scratch,
    home: homedir(),
    repo: productWorktreeRepository(),
    protectedRepos: [PRODUCT_DIR],
    program,
    roster: () => readRoster(),
    agentsDir: defaultContextDirs().agentsDir,
    cwd: realpathSync(process.cwd()),
    uid: process.getuid!(),
    lstat: (path) => lstatSync(path),
    out: (line) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`),
  };
}

export default {
  names: ['sweep'],
  job: true,
  usage: [
    'crewmill sweep                    delete unused folders in the scratch root (sweep.ts; FACTORY_SWEEP)',
    'crewmill sweep legacy-list        read-only count, size and groups of the old agent folders in /private/tmp',
    "crewmill sweep legacy-pass --delete  the one-time deletion of those folders that pass every guard (the owner's OK, 2026-12-06); runs once",
  ],
  async run(rest) {
    const { programDirectory } = await import('../product.ts');
    const { realHomes, sameFolder } = await import('../log.ts');
    const { legacyList, legacyPass, sweep } = await import('../sweep.ts');
    const { sharedScratchRoot, scratchRoots } = await import('../scratch.ts');

    const legacyDelete =
      rest.length === 2 && rest[0] === 'legacy-pass' && rest[1] === '--delete';
    // Before any path is read or made. The pass deletes in the real /private/tmp
    // and has no other target to point at (the incident of 2026-12-06). Two
    // independent refusals: a test never runs it (VITEST), and neither does
    // anything outside an agent session (PASEO_AGENT_ID), which is what a child
    // spawned with a thin environment lacks.
    if (legacyDelete && process.env.VITEST) {
      process.stderr.write(
        'factory: the legacy pass is never run from a test (VITEST is set)\n',
      );
      return 2;
    }
    if (legacyDelete && !process.env.PASEO_AGENT_ID) {
      process.stderr.write(
        'factory: the legacy pass runs only from an agent session (PASEO_AGENT_ID is not set)\n',
      );
      return 2;
    }
    const paths = await commandPaths();
    if (
      rest.length &&
      !legacyDelete &&
      !(rest.length === 1 && rest[0] === 'legacy-list')
    ) {
      process.stderr.write(
        'usage: crewmill sweep [legacy-list | legacy-pass --delete]\n(legacy-pass deletes the old agent folders in /private/tmp once; it needs --delete)\n',
      );
      return 2;
    }
    // A test never acts in the real scratch root either (G6 N2).
    const scratch = sharedScratchRoot();
    if (
      process.env.VITEST &&
      realHomes()
        .flatMap(scratchRoots)
        .some((root) => sameFolder(scratch, root))
    ) {
      process.stderr.write(
        `factory: refusing the real scratch root (${scratch}) because VITEST is set\n`,
      );
      return 2;
    }
    const program = programDirectory();
    const mode = process.env.FACTORY_SWEEP ?? 'off';
    if (!program || !['off', 'dry', 'on'].includes(mode)) {
      process.stderr.write(
        'factory: FACTORY_SWEEP is off, dry or on, and the product program directory must be found\n',
      );
      return 2;
    }
    const report = sweepReport('scratch', (line) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    );
    const deps = await sweepInputs(
      paths,
      scratch,
      mode as SweepDeps['mode'],
      program,
    );
    deps.out = report.out;
    // Read-only: the old agent folders in /private/tmp, for a person to decide on.
    if (rest[0] === 'legacy-list')
      return legacyList(deps, '/private/tmp') === 'refused' ? 1 : 0;
    // The owner's one-time OK (2026-12-06), only with the explicit flag.
    if (legacyDelete)
      return legacyPass(deps, '/private/tmp') === 'refused' ? 1 : 0;
    if (mode === 'on') {
      const { retireScratch } = await import('../retire-scratch.ts');
      await retireScratch(paths, program);
    }
    const result = sweep(deps);
    if (result === 'swept' || result === 'dry') {
      const { measureScratch } = await import('../scratch-report.ts');
      measureScratch(paths.root, scratch);
    }
    if (result === 'swept' || result === 'dry' || result === 'held')
      report.finish(paths.root, scratch, new Date());
    return result === 'refused' ? 1 : 0;
  },
} satisfies Command;
