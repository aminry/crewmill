import type { Command } from '../command-registry.ts';
export default {
  names: ['stats'],
  usage: [
    'crewmill stats routing [--project <id>]  archived routing outcomes by model and task kind',
  ],
  async run(rest) {
    if (
      rest[0] !== 'routing' ||
      (rest.length !== 1 &&
        !(rest.length === 2 && rest[1]?.startsWith('--project=')) &&
        (rest.length !== 3 || rest[1] !== '--project'))
    ) {
      process.stderr.write('usage: crewmill stats routing [--project <id>]\n');
      return 2;
    }
    const { modelsCommand, realModelsDeps } =
      await import('../models-command.ts');
    return modelsCommand(rest.slice(1), realModelsDeps(), true);
  },
} satisfies Command;
