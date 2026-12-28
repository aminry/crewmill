import { installationScratch } from '../scratch-root.ts';
import type { Command } from '../command-registry.ts';

export default {
  names: ['init'],
  usage: ['crewmill init <owner/repo>'],
  installation: true,
  async run(rest) {
    const { factoryInit, initScratchRoot } = await import('../init.ts');
    const { realRunner } = await import('../runner.ts');
    return factoryInit(rest, {
      run: realRunner,
      scratch: installationScratch(
        process.env.FACTORY_SCRATCH || initScratchRoot(),
      ),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  },
} satisfies Command;
