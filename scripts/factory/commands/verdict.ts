import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['verdict'],
  usage: [
    'crewmill verdict <repo>#<pr> --as g5|g6 APPROVE|CHANGES|WITHDRAWN --body-file <file> [--head <sha>]',
  ],
  async run(rest) {
    const { readRoster } = await import('../product.ts');
    const { realRunner } = await import('../runner.ts');
    const { installedGuard } = await import('../public-text.ts');
    const { reviewsEnabled } = await import('../review-request.ts');
    const { postVerdict } = await import('../verdict.ts');
    const { recoverPull } = await import('../pr-recovery.ts');
    const { sendToRole } = await import('../send.ts');

    const paths = await commandPaths(false);
    const base = {
      run: realRunner,
      roster: readRoster(),
      env: process.env,
      out: (line: string) => process.stdout.write(`${line}\n`),
      err: (line: string) => process.stderr.write(`${line}\n`),
      publicText: installedGuard(),
    };
    const deps = {
      ...base,
      recover: recoverPull(
        paths,
        realRunner,
        () => new Date(),
        (message) => sendToRole(base, 'lead', message).code === 0,
      ),
    };
    if (!reviewsEnabled(paths)) return postVerdict(rest, deps);
    return postVerdict(rest, {
      ...deps,
      standingDisabled: true,
      reviewSessions: { paths, now: () => new Date() },
    });
  },
} satisfies Command;
