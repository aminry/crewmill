import './project-bootstrap.ts';
import { isEntryPoint } from './entry-point.ts';
import {
  installationsCommand,
  viaInstallation,
} from './installations-command.ts';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectCommand } from './project-command.ts';
import { routeToProject } from './project-select.ts';

if (isEntryPoint(import.meta.url)) {
  // `--installation <name>` hands the whole command to that installation's own factory.
  const via = viaInstallation(process.argv.slice(2));
  const routed =
    via === null ? await routeToProject(process.argv.slice(2)) : { code: via };
  const args = 'argv' in routed ? routed.argv : [];
  if ('code' in routed) {
    process.exitCode = routed.code;
  } else if (args[0] === 'installations') {
    process.exitCode = installationsCommand(args.slice(1));
  } else if (args[0] === 'onboard' || args[0] === 'offboard') {
    // Onboarding works before the project is set up, so it loads no product.
    const onboard = await import('./onboard.ts');
    const deps = onboard.realOnboardDeps(
      dirname(fileURLToPath(import.meta.url)),
    );
    process.exitCode = await (args[0] === 'onboard'
      ? onboard.onboardCommand(args.slice(1), deps)
      : onboard.offboardCommand(args.slice(1), deps));
  } else if (args[0] === 'project') {
    process.exitCode = await projectCommand(args.slice(1));
  } else if (args[0] === 'init') {
    // Onboarding also works before a project is configured on this host.
    const { factoryInit, initScratchRoot } = await import('./init.ts');
    const { realRunner } = await import('./runner.ts');
    process.exitCode = factoryInit(args.slice(1), {
      run: realRunner,
      scratch: process.env.FACTORY_SCRATCH || initScratchRoot(),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  } else {
    const { main } = await import('./factory-main.ts');
    process.exitCode = await main(args);
  }
}
