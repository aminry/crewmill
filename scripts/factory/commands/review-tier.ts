import process from 'node:process';
import { unknownCommand } from '../legacy-usage.ts';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['review-tier'],
  usage: [
    'crewmill review-tier replay <first UTC day> <last UTC day> [--write <file>]   the review tiers over merged pull requests, to check the rules (shadow mode)',
  ],
  async run(rest) {
    const { realRunner } = await import('../runner.ts');
    const { replayCommand } = await import('../review-tier-replay.ts');
    const { PRODUCT_DIR } = await import('../product.ts');

    await commandPaths();
    if (rest[0] !== 'replay') return unknownCommand();
    try {
      return replayCommand(realRunner, PRODUCT_DIR, rest.slice(1), (text) =>
        process.stdout.write(text),
      );
    } catch (error) {
      process.stderr.write(
        `crewmill review-tier replay: ${(error as Error).message}\n`,
      );
      return 1;
    }
  },
} satisfies Command;
