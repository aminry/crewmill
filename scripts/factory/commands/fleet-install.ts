import type { Command } from '../command-registry.ts';

export default {
  names: ['fleet-install'],
  usage: ['crewmill fleet-install [off|dry|on]'],
  async run(rest) {
    const { runFleetCommand } = await import('../command-fleet.ts');
    return runFleetCommand(rest, 'fleet-install');
  },
} satisfies Command;
