import process from 'node:process';
import type { Command } from '../command-registry.ts';

export default {
  names: ['land-as-is'],
  usage: [
    "crewmill land-as-is <repo>#<pr> --head <sha> [--reason <text>]  (the lead only: queue this exact head with its approval's fold-in items deferred)",
  ],
  async run(rest) {
    const { leadOrOwner } = await import('../lead-check.ts');
    const { readRoster } = await import('../product.ts');
    const { realRunner } = await import('../runner.ts');
    const { landAsIs } = await import('../land-as-is.ts');
    return landAsIs(rest, {
      run: realRunner,
      lead: leadOrOwner(process.env, () => readRoster()?.lead),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  },
} satisfies Command;
