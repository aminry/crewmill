import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['slots'],
  usage: ['crewmill slots                    show the live shared heavy slots'],
  async run(rest) {
    const { slots } = await import('../collectors/local.ts');
    const { realRunner } = await import('../runner.ts');
    const { current } = await import('../state.ts');

    const paths = await commandPaths(false);
    if (rest.length) {
      process.stderr.write('usage: crewmill slots\n');
      return 2;
    }
    const { observations } = slots.collect({
      env: process.env,
      run: realRunner,
      paths,
      state: current(paths),
      now: new Date(),
    });
    for (const slot of observations) {
      const pid = slot.fields?.pid;
      process.stdout.write(
        `${slot.subject} ${slot.state}${pid ? ` (pid ${pid})` : ''}\n`,
      );
    }
    return 0;
  },
} satisfies Command;
