import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['config'],
  usage: [
    'crewmill config show|apply       read or update project operating settings',
  ],
  async run(rest) {
    const { configCommand } = await import('../config-command.ts');

    const paths = await commandPaths();
    return configCommand(paths, rest, process.env, (line) =>
      process.stdout.write(line + '\n'),
    );
  },
} satisfies Command;
