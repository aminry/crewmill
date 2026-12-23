import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['fork-link'],
  usage: [
    "crewmill fork-link <repo>#<pr> <issue>  (the lead only: link a fork's pull request to an open issue, which its Fixes: issue N line then closes when it lands)",
  ],
  async run(rest) {
    const { leadOrOwner } = await import('../config-command.ts');
    const { realRunner } = await import('../runner.ts');
    const { FACTORY } = await import('../project.ts');
    const { linkFork } = await import('../fork-link.ts');
    return linkFork(rest, {
      run: realRunner,
      project: FACTORY,
      lead: leadOrOwner(process.env, await commandPaths()),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  },
} satisfies Command;
