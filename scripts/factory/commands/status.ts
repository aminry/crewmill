import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['status'],
  usage: [
    "crewmill status                   how things are going, for the owner's desk: claims, pull requests, landings, red items, incidents, capacity, cost (reads local state only, sends nothing)",
  ],
  async run(rest) {
    const { current } = await import('../state.ts');
    const { reportStatus } = await import('../status-report.ts');
    const { diskStatus } = await import('../disk-sweep.ts');
    const { sharedRoot } = await import('../log.ts');
    const paths = await commandPaths();
    if (rest.length > 0) {
      process.stderr.write('usage: crewmill status\n');
      return 2;
    }
    // Local state only: nothing is read from GitHub, and nothing is sent.
    const now = new Date();
    const state = current(paths);
    for (const line of reportStatus(paths, state, now))
      process.stdout.write(`${line}\n`);
    process.stdout.write(diskStatus(sharedRoot(paths)) + '\n');
    return 0;
  },
} satisfies Command;
