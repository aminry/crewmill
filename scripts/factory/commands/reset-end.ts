import type { Command } from '../command-registry.ts';

export default {
  names: ['reset-end'],
  usage: [
    'crewmill reset-end <gate>-<recipe> --reason <why>   (the lead only: end an unfinished reset as failed)',
  ],
  async run(rest) {
    const { runResetCommand } = await import('../command-reset.ts');
    return runResetCommand(rest, 'reset-end');
  },
} satisfies Command;
