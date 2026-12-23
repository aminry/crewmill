import type { Command } from '../command-registry.ts';

export default {
  names: ['installations'],
  usage: [
    'crewmill installations [list] [--json]',
    'crewmill installations register <name> <home> [--dashboard-config <path>]',
    'crewmill installations unregister <name>',
    'crewmill --installation <name> <command>...',
  ],
  installation: true,
  async run(rest) {
    const { installationsCommand } =
      await import('../installations-command.ts');
    return installationsCommand(rest);
  },
} satisfies Command;
