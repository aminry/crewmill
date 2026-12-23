import type { Command } from '../command-registry.ts';

export default {
  names: ['staging-reset'],
  usage: [
    'crewmill staging-reset [--dry]    (the launchd resets job; FACTORY_RESETS=off|dry|on)',
  ],
  async run(rest) {
    const { runResetCommand } = await import('../command-reset.ts');
    return runResetCommand(rest, 'staging-reset');
  },
} satisfies Command;
