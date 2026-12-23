import { dirname } from 'node:path';
import type { Command } from '../command-registry.ts';

export default {
  names: ['offboard'],
  usage: [
    'crewmill offboard <id> --join <installation> [--dry-run] [--yes]',
    'crewmill offboard --new --name <name> [--dry-run] [--yes]',
  ],
  installation: true,
  async run(rest) {
    const onboard = await import('../onboard.ts');
    const deps = onboard.realOnboardDeps(dirname(import.meta.dirname));
    return onboard.offboardCommand(rest, deps);
  },
} satisfies Command;
