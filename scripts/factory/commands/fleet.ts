import type { Command } from '../command-registry.ts';

export default {
  names: ['fleet'],
  usage: [
    "crewmill fleet                 the spot fleet's controller, a minute of passes (FACTORY_FLEET=off|dry|on; fleet/install.sh)",
  ],
  async run(rest) {
    const { runFleetCommand } = await import('../command-fleet.ts');
    return runFleetCommand(rest, 'fleet');
  },
} satisfies Command;
