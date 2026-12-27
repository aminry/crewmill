import { resolve } from 'node:path';
import { keepRelease } from './release-lock.ts';
import { isEntryPoint } from './entry-point.ts';
import { viaInstallation } from './installations-command.ts';
import { routeToProject } from './project-select.ts';
import {
  tickMetrics,
  tickMetricsLine,
  tickProfileEnabled,
  writeTickAccounting,
} from './tick-metrics.ts';

if (isEntryPoint(import.meta.url)) {
  keepRelease(resolve(import.meta.dirname, '../..'));
  // Only this scheduled pass emits its summary. A hook may call the CLI
  // itself and expect JSON on stdout.
  delete process.env.FACTORY_TICK_PROFILE;
  delete process.env.FACTORY_TICK_ACCOUNTING;
  if (tickProfileEnabled)
    process.on('exit', () => {
      writeTickAccounting('gh', tickMetrics().githubCommands);
      process.stdout.write(
        `${new Date().toISOString()} ${tickMetricsLine()}\n`,
      );
    });
  const args = process.argv.slice(2);
  // `crewmill --version` is the `version` command, which needs no project.
  if (args[0] === '--version') args[0] = 'version';
  // `--installation <name>` hands the whole command to that installation's own factory.
  const via = viaInstallation(args);
  const routed = via === null ? await routeToProject(args) : { code: via };
  if ('code' in routed) {
    process.exitCode = routed.code;
  } else {
    const { main } = await import('./factory-main.ts');
    const code = await main(routed.argv);
    if (code !== 0 || process.exitCode === undefined) process.exitCode = code;
  }
}
