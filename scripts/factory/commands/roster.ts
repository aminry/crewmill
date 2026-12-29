import process from 'node:process';
import type { PaseoAgent } from '../roster.ts';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['roster'],
  usage: [
    'crewmill roster [--write]         show the private roster and stop intent; --write refreshes the generated table',
  ],
  async run(rest) {
    const { waitingLines } = await import('../pending-requests.ts');
    const { rosterRole } = await import('../collectors/roster.ts');
    const { withLock } = await import('../lock.ts');
    const { sharedRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { runtimeFor } = await import('../runtime/index.ts');
    const { KEY, run: roster } = await import('../roster.ts');
    const { rosterLockPath, rosterPath } = await import('../seat-state.ts');
    const { current } = await import('../state.ts');
    const { projectScope } = await import('../session-listing.ts');

    const paths = await commandPaths();
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill roster [--write]\n');
      return 2;
    }
    return withLock(rosterLockPath(paths.root), () => {
      // A session Paseo created late counts as listed too (session-listing.ts).
      const agents = runtimeFor(realRunner, {
        root: sharedRoot(paths),
        env: process.env,
      }).list({ lateStarts: projectScope() }) as PaseoAgent[];
      const folded = current(paths);
      const observed = Object.fromEntries(
        Object.values(KEY).flatMap((role) => {
          const name = rosterRole(role);
          const id = name && folded.subjects[`agent:${name}`]?.fields.agent;
          return typeof id === 'string' ? [[role, id]] : [];
        }),
      );
      for (const line of waitingLines(paths.root, new Date()))
        process.stdout.write(line + '\n');
      return roster(
        agents,
        {
          write: rest[0] === '--write',
          path: rosterPath(paths.root),
          observed,
        },
        (line) => process.stdout.write(`${line}\n`),
      );
    });
  },
} satisfies Command;
