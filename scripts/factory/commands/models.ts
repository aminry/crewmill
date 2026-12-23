import type { Command } from '../command-registry.ts';

export default {
  names: ['models'],
  usage: [
    'crewmill models [--project <id>] [--since <YYYY-MM-DD|ISO>] [--until <YYYY-MM-DD|ISO>] [--json]  builder outcomes per model and work type, per project and in total',
  ],
  async run(rest) {
    const { modelsCommand } = await import('../models-command.ts');
    return modelsCommand(rest);
  },
} satisfies Command;
