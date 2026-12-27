import { join, resolve } from 'node:path';
import process from 'node:process';
import { commandPaths } from './command-registry.ts';

export async function runFleetCommand(
  rest: string[],
  verb: 'fleet' | 'fleet-tick' | 'fleet-install',
) {
  const { FACTORY_JOB_PREFIX, FACTORY_PATHS, OPS_HOOKS } =
    await import('./project.ts');
  const { ensureRoot } = await import('./log.ts');
  const { runFleetHook } = await import('./command-operations.ts');
  const paths = await commandPaths();
  const factoryEntrypoint = join(import.meta.dirname, 'factory.ts');
  const id = 'runner-fleet';
  const hook = OPS_HOOKS.scheduled.find(
    (operation) => operation.id === id && operation.trigger === 'interval',
  );
  if (verb === 'fleet-install') {
    return runFleetHook(id, hook, paths.root, [
      'install',
      resolve(paths.root),
      FACTORY_JOB_PREFIX,
      String(hook?.trigger === 'interval' ? hook.intervalSeconds : ''),
      ...rest,
    ]);
  }
  const mode = process.env.FACTORY_FLEET ?? 'off';
  if (rest.length || !['off', 'dry', 'on'].includes(mode)) {
    process.stderr.write('usage: FACTORY_FLEET=off|dry|on crewmill fleet\n');
    return 2;
  }
  if (mode !== 'off') ensureRoot(paths);
  const config =
    process.env.FACTORY_FLEET_CONFIG ??
    join(process.env.HOME ?? '', FACTORY_PATHS.configDir);
  const { fleetProgress, monitorFleetTick } =
    await import('./fleet-progress.ts');
  const run = () =>
    runFleetHook(id, hook, paths.root, [
      verb === 'fleet-tick' ? 'tick' : 'run',
      resolve(paths.root),
      config ? resolve(config) : config,
      factoryEntrypoint,
    ]);
  if (verb === 'fleet-tick') return monitorFleetTick(paths.root, run);
  const progress = fleetProgress(paths.root);
  if (progress) process.stderr.write(progress + '\n');
  return run();
}
