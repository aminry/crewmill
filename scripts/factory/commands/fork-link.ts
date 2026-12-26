import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['fork-link'],
  usage: [
    "crewmill fork-link <repo>#<pr> <issue>  (the lead only: link a fork's pull request to an open issue, which its Fixes: issue N line then closes when it lands)",
  ],
  async run(rest) {
    const { leadOrOwner } = await import('../lead-check.ts');
    const { readRoster } = await import('../product.ts');
    const { rosterPath } = await import('../seat-state.ts');
    const { realRunner } = await import('../runner.ts');
    const { FACTORY } = await import('../project.ts');
    const { linkFork } = await import('../fork-link.ts');
    const paths = await commandPaths();
    return linkFork(rest, {
      run: realRunner,
      project: FACTORY,
      lead: leadOrOwner(
        process.env,
        () => readRoster(rosterPath(paths.root))?.lead,
      ),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  },
} satisfies Command;
