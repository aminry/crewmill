import { join } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['close-tasks'],
  usage: [
    'crewmill close-tasks [--write]    close the issues of proven tasks (dry by default; the tick passes --write)',
  ],
  async run(rest) {
    const { closeTasks } = await import('../close-tasks.ts');
    const { withLock } = await import('../lock.ts');
    const { ensureRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');

    const paths = await commandPaths();
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill close-tasks [--write]\n');
      return 2;
    }
    ensureRoot(paths);
    const result = withLock(join(paths.root, 'close-tasks.lock'), () =>
      closeTasks({
        paths,
        run: realRunner,
        now: new Date(),
        write: rest[0] === '--write',
      }),
    );
    for (const line of result.lines)
      process.stdout.write(`${new Date().toISOString()} ${line}\n`);
    return result.failed ? 1 : 0;
  },
} satisfies Command;
