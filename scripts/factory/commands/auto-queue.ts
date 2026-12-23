import { join } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['auto-queue'],
  usage: ['crewmill auto-queue [--write]'],
  async run(rest) {
    const { readRoster } = await import('../product.ts');
    const { autoQueue } = await import('../auto-queue.ts');
    const { tellLiveBuilder } = await import('../mergify-landed.ts');
    const { projectQueueGate } = await import('../queue-gate.ts');
    const { withLock } = await import('../lock.ts');
    const { ensureRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { sendBehavior, sendToRole } = await import('../send.ts');

    const paths = await commandPaths();
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill auto-queue [--write]\n');
      return 2;
    }
    ensureRoot(paths);
    const out = (line: string) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`);
    const ok = withLock(join(paths.root, 'auto-queue.lock'), () =>
      autoQueue({
        paths,
        run: realRunner,
        write: rest[0] === '--write',
        out,
        gate: projectQueueGate(paths, out),
        // The owning session, or the lead when it is gone.
        notify: (owner, message) => {
          const told = owner
            ? tellLiveBuilder(
                realRunner,
                readRoster(),
                owner,
                message,
                sendBehavior(process.env),
              )
            : 'absent';
          return told === 'absent'
            ? sendToRole(
                {
                  run: realRunner,
                  roster: readRoster(),
                  env: process.env,
                  out: () => undefined,
                },
                'lead',
                message,
              ).code === 0
            : told;
        },
      }),
    );
    return ok ? 0 : 1;
  },
} satisfies Command;
