import process from 'node:process';
import type { Command } from '../command-registry.ts';

export default {
  names: ['fork-release'],
  usage: [
    'crewmill fork-release <repo>#<pr> --head <sha>  (the lead only: release a fork head G6 approved for the contract runs on the installation; a later head needs its own release)',
  ],
  async run(rest) {
    const { leadOrOwner } = await import('../lead-check.ts');
    const { readRoster } = await import('../product.ts');
    const { realRunner } = await import('../runner.ts');
    const { FACTORY, G6_NAME } = await import('../project.ts');
    const { releaseFork } = await import('../fork-release.ts');
    return releaseFork(rest, {
      run: realRunner,
      project: FACTORY,
      g6: G6_NAME,
      lead: leadOrOwner(process.env, () => readRoster()?.lead),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  },
} satisfies Command;
