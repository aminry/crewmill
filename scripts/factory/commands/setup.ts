import type { Command } from '../command-registry.ts';

export default {
  names: ['setup'],
  usage: [
    'crewmill setup --paseo-questions [--undo]  preview and confirm the provider commands for unattended sessions in the owner terminal',
    "crewmill setup [<owner/repo>] [--dry-run] [--yes] [--answers <file>] [--only <step>] [--plan --json] [--approve <step>=<digest> --owner-words <words> | --owner-passkey <file>]  run the setup steps in order: each detects what is in place, asks what it still needs, previews its exact changes and makes them once confirmed (--yes), then verifies; --dry-run and --plan --json only preview; from the lead session an approval step (GitHub settings, the merge queue, jobs, paid sessions) applies only the plan digest the owner said yes to, which --approve records with --owner-words; Apply on the dashboard setup page passes a passkey yes to the digest of one step with --only <step> --owner-passkey -; a plan that writes a ruleset or a branch protection or stores an Actions or environment secret is passkey-only: from a session --owner-words never applies it, only the owner's passkey yes or their own shell does",
  ],
  async run(rest) {
    if (
      rest[0] === '--paseo-questions' &&
      (rest.length === 1 || (rest.length === 2 && rest[1] === '--undo'))
    ) {
      const { setupQuestions } = await import('../setup/question-tools.ts');
      return setupQuestions(rest[1] === '--undo');
    }
    const { setupCommand } = await import('../setup/cli.ts');
    return setupCommand(rest);
  },
} satisfies Command;
