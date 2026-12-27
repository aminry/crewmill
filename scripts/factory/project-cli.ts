import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { installationName, withName } from './installation.ts';
import {
  defaultBranch,
  FACTORY_CI,
  FACTORY_HOME,
  otherDefaultInstallation,
  PRODUCT_DIR,
} from './project-bootstrap.ts';

switch (process.argv[2]) {
  case 'bootstrap': {
    // A named installation's home carries its name, and has no legacy home to move.
    const name = installationName();
    const legacyHome =
      !name && process.argv[3] !== '--skip-legacy'
        ? (await import('./legacy-installation.ts')).legacyInstallation()?.home
        : undefined;
    process.stdout.write(
      [
        name ? withName(FACTORY_HOME, name) : FACTORY_HOME,
        FACTORY_CI,
        legacyHome ?? '',
      ].join('\t') + '\n',
    );
    break;
  }
  case 'other-installation': {
    const other = otherDefaultInstallation();
    if (other) process.stdout.write(other + '\n');
    break;
  }
  case 'default-branch':
    try {
      if (!process.argv[3]) throw new Error('A checkout is required');
      process.stdout.write(defaultBranch(process.argv[3]).branch + '\n');
    } catch (error) {
      process.stderr.write(
        (error instanceof Error
          ? error.message
          : 'Cannot resolve default branch') + '\n',
      );
      process.exitCode = 1;
    }
    break;
  case 'factory-origin':
    try {
      if (!process.argv[3] || process.argv[4])
        throw new Error('usage: project-cli.ts factory-origin <factory root>');
      const { factoryOrigin } = await import('./factory-origin.ts');
      process.stdout.write(factoryOrigin(process.argv[3]) + '\n');
    } catch (error) {
      process.stderr.write(`${(error as Error).message}\n`);
      process.exitCode = 1;
    }
    break;
  case 'check-runtime': {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { dependencies: Record<string, string> };
    // Exercise module loading without depending on the current product config.
    for (const dependency of Object.keys(manifest.dependencies)) {
      await import(dependency);
    }
    // The dashboard bundles its page from the release's sources when it
    // starts, with only the production dependencies installed here: a page
    // that does not build would take the dashboard down on its restart.
    const bundle = new URL('./dashboard/src/bundle.ts', import.meta.url);
    if (existsSync(bundle)) {
      const { bundleUi } = (await import(
        bundle.href
      )) as typeof import('./dashboard/src/bundle.ts');
      await bundleUi();
    }
    break;
  }
  case 'validate': {
    try {
      const [, , , checkout, commit, extra] = process.argv;
      if (!checkout || extra)
        throw new Error('usage: project-cli.ts validate <checkout> [commit]');
      const { loadProjectFile } = await import('./project-file.ts');
      const candidate = commit
        ? { branch: defaultBranch(checkout).branch, commit }
        : undefined;
      // A check of the file itself: a field this app does not know fails it.
      const { product, mainHealth } = loadProjectFile(checkout, candidate, {
        unknownFields: 'reject',
        warnDeprecations: true,
      });
      if (
        mainHealth?.sources &&
        process.env.FACTORY_HOME &&
        resolve(checkout) === PRODUCT_DIR
      ) {
        const { signalWarnings } = await import('./main-health-state.ts');
        for (const message of signalWarnings(
          process.env.FACTORY_HOME,
          new Date(),
          mainHealth.sources,
        ))
          process.stderr.write(`warning: ${message}\n`);
      }
      process.stdout.write(
        `${product.repo} (${product.base}): valid factory configuration\n`,
      );
    } catch (error) {
      process.stderr.write(`${(error as Error).message}\n`);
      process.exitCode = 1;
    }
    break;
  }
  case 'operator-command': {
    const [, , , name, mode, extra] = process.argv;
    try {
      if (!name || extra || (mode !== undefined && mode !== '--with-home'))
        throw new Error(
          'usage: project-cli.ts operator-command <name> [--with-home]',
        );
      const { loadProjectSnapshot } = await import('./project-file.ts');
      const { config, commit } = loadProjectSnapshot(PRODUCT_DIR);
      const commands = config.ops.operatorCommands;
      if (commands && Object.hasOwn(commands, name)) {
        const { resolveOpsEntrypoint } = await import('./ops-hook.ts');
        const { entry } = resolveOpsEntrypoint(
          PRODUCT_DIR,
          commands[name]!,
          commit,
        );
        if (mode === '--with-home') {
          const { FACTORY_PATHS } = await import('./project.ts');
          const root = resolve(
            process.env.FACTORY_HOME || resolve(homedir(), FACTORY_PATHS.home),
          );
          if (
            [entry, root].some((value) =>
              ['\n', '\r', '\0'].some((character) => value.includes(character)),
            )
          )
            throw new Error(
              'operator command paths contain a control character',
            );
          process.stdout.write(`${entry}\n${root}\n`);
        } else {
          process.stdout.write(entry + '\n');
        }
      }
    } catch (error) {
      process.stderr.write(`operator command: ${(error as Error).message}\n`);
      process.exitCode = 1;
    }
    break;
  }
  case 'shell': {
    const {
      FACTORY,
      FACTORY_JOB_PREFIX,
      FACTORY_PATHS,
      PLAN_ID,
      PRODUCT,
      RETIRED_JOBS,
      TASK_PROJECT,
    } = await import('./project.ts');
    const { FIELDS_WARNED_ENV, fieldsWarned } =
      await import('./project-file.ts');
    process.stdout.write(
      [
        FACTORY_PATHS.home,
        FACTORY_PATHS.dashboardConfig,
        FACTORY_JOB_PREFIX,
        PRODUCT.name,
        PRODUCT.repo,
        PRODUCT.programDir,
        TASK_PROJECT.rules,
        TASK_PROJECT.areas,
        FACTORY.base,
        FACTORY_CI,
        PRODUCT.base,
        PRODUCT.teamDoc,
        TASK_PROJECT.prefix,
        PLAN_ID.report,
        // Commits or '-', never empty: the shell's read joins empty fields
        // between tabs, and an inherited value must not add a field.
        fieldsWarned(process.env[FIELDS_WARNED_ENV]).join(',') || '-',
        RETIRED_JOBS.join(' '),
      ].join('\t') + '\n',
    );
    break;
  }
  case 'interval': {
    const { OPS_HOOKS } = await import('./project.ts');
    const hook = OPS_HOOKS.scheduled.find(({ id }) => id === process.argv[3]);
    if (hook?.trigger !== 'interval') {
      process.stderr.write('No interval operation declared for this job\n');
      process.exitCode = 1;
    } else process.stdout.write(`${hook.intervalSeconds}\n`);
    break;
  }
  case 'standing-handover': {
    const { STANDING, TASK_PROJECT } = await import('./project.ts');
    const role = process.argv[3];
    const file = Object.entries(STANDING).find(
      ([label, seat]) => role === label || role === seat.role,
    )?.[1].handovers[0];
    if (file) process.stdout.write(file + '\n');
    else if (role === TASK_PROJECT.desk) process.stdout.write(`${role}.md\n`);
    break;
  }
  case 'runtime-tools': {
    // The commands an agent runtime runs, which its jobs need on their PATH:
    // `paseo`, or the standalone runtime's provider CLIs on this PATH. The
    // installation's runtime, or the one named.
    const { configuredRuntimeKind, isRuntimeKind } =
      await import('./runtime/settings.ts');
    const { neededCommands } = await import('./runtime/standalone/adapters.ts');
    try {
      const named = process.argv[3];
      if (named !== undefined && !isRuntimeKind(named))
        throw new Error(`not a runtime: ${named}`);
      process.stdout.write(
        `${neededCommands(named ?? configuredRuntimeKind(), process.env.PATH ?? '').join(' ')}\n`,
      );
    } catch (error) {
      process.stderr.write(`${(error as Error).message}\n`);
      process.exitCode = 1;
    }
    break;
  }
  default:
    process.stderr.write(
      'usage: project-cli.ts bootstrap|default-branch <checkout>|check-runtime|validate <checkout> [commit]|operator-command <name> [--with-home]|shell|interval <job>|standing-handover <role>|runtime-tools [paseo|standalone]\n',
    );
    process.exitCode = 2;
}
