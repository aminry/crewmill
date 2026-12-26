import type { Command } from '../command-registry.ts';

export default {
  names: ['doctor'],
  usage: [
    "crewmill doctor [--fix] [--dry-run]  preview repairs with --dry-run, confirm each with --fix (owner-only repairs require an owner shell), or run every setup step's detect and verify, changing nothing: GitHub settings, launchd jobs, the product checkout, the registered owner passkey fingerprints from origin/main and the unverified owner resolves in events.jsonl, and an alert when a public repository it serves has a self-hosted runner or runs outside contributors' workflows unapproved",
  ],
  async run(rest) {
    const { doctorCommand } = await import('../setup/cli.ts');
    return doctorCommand(rest);
  },
} satisfies Command;
