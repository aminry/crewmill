import { dirname } from 'node:path';
import type { Command } from '../command-registry.ts';

export default {
  names: ['onboard'],
  usage: [
    'crewmill onboard <owner/repo> (--join <installation> | --new --name <name> [--checkout <path>]) [--id <id>] [--lead <session>] [--dry-run] [--yes] [--check] [--skip <part>...]',
  ],
  installation: true,
  async run(rest) {
    const onboard = await import('../onboard.ts');
    const deps = onboard.realOnboardDeps(dirname(import.meta.dirname));
    return onboard.onboardCommand(rest, deps);
  },
} satisfies Command;
