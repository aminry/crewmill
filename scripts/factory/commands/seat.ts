import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['seat'],
  usage: [
    'crewmill seat <action>           maintain private seat assignments, intent and migration',
  ],
  async run(rest) {
    const { realRunner } = await import('../runner.ts');
    const { seatCommand } = await import('../seat-command.ts');

    const paths = await commandPaths();
    return seatCommand(
      paths,
      rest,
      process.env,
      realRunner,
      new Date(),
      (line) => process.stdout.write(`${line}\n`),
    );
  },
} satisfies Command;
