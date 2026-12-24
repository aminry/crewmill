import type { Command } from '../command-registry.ts';

export default {
  names: ['setup'],
  usage: [
    'crewmill setup [<owner/repo>] [--dry-run] [--yes] [--answers <file>] [--only <step>] [--plan --json]  run the setup steps in order: each detects what is in place, asks what it still needs, previews its exact changes and makes them once confirmed (--yes), then verifies; --dry-run and --plan --json only preview',
  ],
  async run(rest) {
    const { setupCommand } = await import('../setup/cli.ts');
    return setupCommand(rest);
  },
} satisfies Command;
