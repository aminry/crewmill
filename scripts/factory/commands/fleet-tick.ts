import type { Command } from '../command-registry.ts';

export default {
  names: ['fleet-tick'],
  usage: ['crewmill fleet-tick'],
  async run(rest) {
    const { runFleetCommand } = await import('../command-fleet.ts');
    return runFleetCommand(rest, 'fleet-tick');
  },
} satisfies Command;
