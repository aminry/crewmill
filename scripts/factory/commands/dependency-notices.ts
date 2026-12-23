import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['dependency-notices'],
  usage: ['crewmill dependency-notices'],
  async run(rest) {
    const { readRoster } = await import('../product.ts');
    const { dependencyNotices } = await import('../dependency-notices.ts');
    const { realRunner } = await import('../runner.ts');

    const paths = await commandPaths();
    if (rest.length > 0) return 2;
    return dependencyNotices({
      paths,
      run: realRunner,
      roster: readRoster,
      env: process.env,
      out: (line) => process.stdout.write(`${line}\n`),
    })
      ? 0
      : 1;
  },
} satisfies Command;
