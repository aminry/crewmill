import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['release-freeze'],
  usage: ['crewmill release-freeze off'],
  async run(rest) {
    const { OPS_HOOKS } = await import('../project.ts');
    const { releaseFreezeCommand } = await import('../release-freeze-hook.ts');
    const { opsCheckout } = await import('../command-operations.ts');
    const paths = await commandPaths();
    return releaseFreezeCommand(
      rest,
      OPS_HOOKS.operatorCommands?.release,
      opsCheckout,
      paths.root,
    );
  },
} satisfies Command;
