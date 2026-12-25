import type { Command } from '../command-registry.ts';

export default {
  names: ['setup'],
  usage: [
    'crewmill setup [<owner/repo>] [--dry-run] [--yes] [--answers <file>] [--only <step>] [--plan --json] [--approve <step>=<digest> --owner-words <words>]  run the setup steps in order: each detects what is in place, asks what it still needs, previews its exact changes and makes them once confirmed (--yes), then verifies; --dry-run and --plan --json only preview; from the lead session an approval step (GitHub settings, the merge queue, jobs, paid sessions) applies only the plan digest the owner said yes to, which --approve records with --owner-words',
  ],
  async run(rest) {
    const { setupCommand } = await import('../setup/cli.ts');
    return setupCommand(rest);
  },
} satisfies Command;
