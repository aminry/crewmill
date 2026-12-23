import type { Command } from '../command-registry.ts';

export default {
  names: ['requeue'],
  usage: [
    'crewmill requeue <pr> [--reason <text>]  (post a standalone Mergify command)',
  ],
  async run(rest) {
    const { runQueueCommand } = await import('../command-queue.ts');
    return runQueueCommand(rest, 'requeue');
  },
} satisfies Command;
