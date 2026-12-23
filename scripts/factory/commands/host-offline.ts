import { resolve } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['host-offline'],
  usage: [
    'crewmill host-offline [--write]   tell CI placement which hosts have no runner online (writes TRAIN_HOSTS_OFFLINE only with --write and host-offline.on in the factory home)',
  ],
  async run(rest, verb) {
    const { OPS_HOOKS } = await import('../project.ts');
    const { ensureRoot } = await import('../log.ts');
    const { runFleetHook } = await import('../command-operations.ts');
    const paths = await commandPaths();
    if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== '--write')) {
      process.stderr.write(`usage: crewmill ${verb} [--write]\n`);
      return 2;
    }
    const hook = OPS_HOOKS.scheduled.find(
      (operation) =>
        operation.id === verb && operation.trigger === 'collect-tick',
    );
    // A project that declares no host-offline hook has no runner fleet to
    // report on: the collect tick's pass has nothing to do.
    if (!hook) return 0;
    ensureRoot(paths);
    return runFleetHook(verb, hook, paths.root, [resolve(paths.root), ...rest]);
  },
} satisfies Command;
