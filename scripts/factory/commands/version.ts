import type { Command } from '../command-registry.ts';

export default {
  names: ['version'],
  usage: [
    "crewmill --version | version     the factory's version from its package.json, and the commit when it runs from a Git checkout or an installation's app",
  ],
  installation: true,
  async run(rest) {
    const { factoryVersion } = await import('../version.ts');
    if (rest.length) {
      process.stderr.write('usage: crewmill --version\n');
      return 2;
    }
    process.stdout.write(`${factoryVersion()}\n`);
    return 0;
  },
} satisfies Command;
