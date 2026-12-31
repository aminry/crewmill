import { lstatSync, realpathSync } from 'node:fs';
import process from 'node:process';
import type { ProjectEntry, Registry } from '../projects.ts';
import { sweepReport } from '../sweep-report.ts';
import type { SweepDeps } from '../sweep.ts';
import { homedir } from 'node:os';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['sweep'],
  job: true,
  usage: [
    'crewmill sweep                    delete unused folders in the scratch root (sweep.ts; FACTORY_SWEEP)',
    'crewmill sweep legacy-list        read-only count, size and groups of the old agent folders in /private/tmp',
    "crewmill sweep legacy-pass --delete  the one-time deletion of those folders that pass every guard (the owner's OK, 2026-12-06); runs once",
  ],
  async run(rest) {
    const {
      readRoster,
      programDirectory,
      PRODUCT_DIR,
      productWorktreeRepository,
    } = await import('../product.ts');
    const { realHomes, sameFolder } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { defaultContextDirs } = await import('../context.ts');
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
    const { installationRoot, projectHome, readRegistry } =
      await import('../projects.ts');
    const installation = installationRoot();
    const registry = readRegistry(installation);
    const projects = registry ? registry.projects : [];
    const report = sweepReport('scratch', (line) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    );
    const deps: SweepDeps = {
      projects: projects.map((entry) => ({
        repo: entry.repo,
        home: projectHome(installation, entry),
      })),
      paths,
      run: realRunner,
      now: () => new Date(),
      mode: mode as SweepDeps['mode'],
      root: scratch,
      home: homedir(),
      repo: productWorktreeRepository(),
      protectedRepos: [PRODUCT_DIR],
      program: program,
      roster: () => readRoster(),
      agentsDir: defaultContextDirs().agentsDir,
      cwd: realpathSync(process.cwd()),
      uid: process.getuid!(),
      lstat: (path) => lstatSync(path),
      out: report.out,
      onComplete: () => report.finish(paths.root, scratch, new Date()),
    };
    // Read-only: the old agent folders in /private/tmp, for a person to decide on.
    if (rest[0] === 'legacy-list')
      return legacyList(deps, '/private/tmp') === 'refused' ? 1 : 0;
    // The owner's one-time OK (2026-12-06), only with the explicit flag.
    if (legacyDelete)
      return legacyPass(deps, '/private/tmp') === 'refused' ? 1 : 0;
    if (mode === 'off') return 0;
    const settings = await scratchSettings(installation, registry);
    const { pressurePass } = await import('../disk-sweep.ts');
    const { join } = await import('node:path');
    const { withLock, LockBusyError } = await import('../lock.ts');
    try {
      return withLock(
        join(paths.root, 'scratch-pass.lock'),
        () => {
          const result = pressurePass(paths.root, 'scratch', deps, (options) =>
            sweep({ ...deps, ...settings, ...options }),
          );
          return result === 'refused' ? 1 : 0;
        },
        { timeoutMs: 0 },
      );
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      deps.out('scratch sweep already running');
      return 0;
    }
  },
} satisfies Command;

/** Any registered project, even a disabled one, can own existing folders. */
export async function scratchSettings(
  installation: string,
  registry: Registry | null,
) {
  const { PROJECT_CONFIG, PROJECT_DEFAULTS } = await import('../project.ts');
  const {
    effectiveProjectConfig,
    operationsPath,
    readOperations,
    reviewFolderRetentionDays,
  } = await import('../project-operations.ts');
  if (!registry) {
    const { scratchSweep, product } = PROJECT_DEFAULTS;
    return {
      scratchSweep: scratchSweep
        ? [{ ...scratchSweep, repo: product.repo.toLowerCase() }]
        : [],
      reviewFolderRetentionDays: reviewFolderRetentionDays(PROJECT_CONFIG),
    };
  }
  const { join, resolve } = await import('node:path');
  const { loadProjectFile } = await import('../project-file.ts');
  const { ownProjectRevision } = await import('../project-bootstrap.ts');
  const { projectCheckout, projectHome } = await import('../projects.ts');
  const read = (entry: ProjectEntry) => {
    const checkout = projectCheckout(installation, entry);
    const config = loadProjectFile(checkout, ownProjectRevision(checkout));
    return { entry, config };
  };
  const matches = ({ entry, config }: ReturnType<typeof read>) =>
    config.product.repo.toLowerCase() === entry.repo.toLowerCase();
  const retentionOf = (
    entry: ProjectEntry,
    loaded?: ReturnType<typeof read>,
  ) => {
    try {
      const current = loaded ?? read(entry);
      if (!matches(current)) return 0;
      const home = projectHome(installation, entry);
      const overrides = readOperations(
        operationsPath(installation, current.config.product.repo),
        join(home, 'events.jsonl'),
      );
      return reviewFolderRetentionDays(
        effectiveProjectConfig(current.config, overrides),
      );
    } catch {
      return 0;
    }
  };
  // Without a declaration the standard sweep needs no sibling settings.
  // Preserve the identity of failed reads for the last-good check in sweep().
  const unavailable: string[] = [];
  const readableByEntry = new Map<ProjectEntry, ReturnType<typeof read>>();
  const readable = registry.projects
    .filter((entry) => entry.enabled)
    .flatMap((entry) => {
      try {
        const loaded = read(entry);
        readableByEntry.set(entry, loaded);
        return [loaded];
      } catch {
        unavailable.push(entry.repo.toLowerCase());
        return [];
      }
    });
  const buildRetention = (
    extra?: ReadonlyMap<ProjectEntry, ReturnType<typeof read>>,
  ) => {
    const byHome: Record<string, number> = {};
    for (const entry of registry.projects) {
      const key = resolve(projectHome(installation, entry));
      if (entry.enabled && !readableByEntry.has(entry) && !extra?.has(entry)) {
        byHome[key] = 0;
        continue;
      }
      byHome[key] = retentionOf(
        entry,
        readableByEntry.get(entry) ?? extra?.get(entry),
      );
    }
    return byHome;
  };
  if (!readable.some(({ config }) => config.scratchSweep)) {
    for (const project of readable)
      if (!matches(project)) unavailable.push(project.entry.repo.toLowerCase());
    return {
      scratchSweep: [],
      unavailable,
      reviewFolderRetentionByHome: buildRetention(),
    };
  }
  if (unavailable.length)
    throw new Error(
      'scratch sweep: unavailable project settings for ' +
        unavailable.join(', '),
    );
  const disabled = registry.projects
    .filter((entry) => !entry.enabled)
    .map(read);
  const disabledByEntry = new Map(
    disabled.map((loaded) => [loaded.entry, loaded]),
  );
  const all = [...readable, ...disabled];
  if (!all.every(matches))
    throw new Error('scratch sweep: project repository mismatch');
  const scratchSweep = readable.flatMap(({ entry, config }) => {
    const rule = config.scratchSweep;
    if (!rule) return [];
    for (const pattern of rule.patterns) {
      const literal = pattern.slice(0, -1);
      for (const other of all) {
        const prefix = other.config.task.prefix + '-';
        if (
          other.entry !== entry &&
          (literal.startsWith(prefix) || prefix.startsWith(literal))
        )
          throw new Error('scratch sweep: overlapping project prefixes');
      }
    }
    return [{ ...rule, repo: entry.repo.toLowerCase() }];
  });
  return {
    scratchSweep,
    reviewFolderRetentionByHome: buildRetention(disabledByEntry),
  };
}
