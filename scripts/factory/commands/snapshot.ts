import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['snapshot'],
  usage: ['crewmill snapshot'],
  async run() {
    const { writeSnapshot } = await import('../state.ts');

    const paths = await commandPaths();
    const state = writeSnapshot(paths);
    process.stdout.write(
      `state.json: ${Object.keys(state.subjects).length} subjects to byte ${state.log_offset}\n`,
    );
    return 0;
  },
} satisfies Command;
