import { join } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['factory-merge'],
  usage: [
    "crewmill factory-merge [--write]  merge this repository's approved, green pull requests (merges only with --write and factory-merge.on in the factory home; the tick passes --write)",
  ],
  async run(rest) {
    const { readRoster } = await import('../product.ts');
    const { factoryMerge } = await import('../factory-merge.ts');
    const { tellLiveBuilder } = await import('../mergify-landed.ts');
    const { withLock } = await import('../lock.ts');
    const { ensureRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { sendBehavior, sendToRole } = await import('../send.ts');
    const { recoverPull } = await import('../pr-recovery.ts');

    const paths = await commandPaths();
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill factory-merge [--write]\n');
      return 2;
    }
    ensureRoot(paths);
    const notifyDesk = (message: string) =>
      sendToRole(
        {
          run: realRunner,
          roster: readRoster(),
          env: process.env,
          out: () => undefined,
        },
        'lead',
        message,
      ).code === 0;
    const result = withLock(join(paths.root, 'factory-merge.lock'), () =>
      factoryMerge({
        paths,
        run: realRunner,
        now: new Date(),
        write: rest[0] === '--write',
        notify: (owner, message) =>
          tellLiveBuilder(
            realRunner,
            readRoster(),
            owner,
            message,
            sendBehavior(process.env),
          ),
        notifyDesk,
        recover: recoverPull(paths, realRunner, () => new Date(), notifyDesk),
      }),
    );
    for (const line of result.lines)
      process.stdout.write(`${new Date().toISOString()} ${line}\n`);
    return result.failed ? 1 : 0;
  },
} satisfies Command;
