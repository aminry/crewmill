import type { Command } from '../command-registry.ts';

export default {
  names: ['lock'],
  usage: [
    "crewmill lock -- <command>        (run a command holding the resets lock: the lead's manual reset)",
  ],
  async run(rest) {
    const { runResetCommand } = await import('../command-reset.ts');
    return runResetCommand(rest, 'lock');
  },
} satisfies Command;
