import type { Command } from '../command-registry.ts';

export default {
  names: ['doctor'],
  usage: [
    'crewmill doctor --repository-boundary <UTC> [--confirm]  lead preview or apply the last time belonging to a previous repository',
    "crewmill doctor --auto             the watch job's repair pass: every 10 minutes, with watch.repairs (watchRepairs in config apply) dry it logs the lead-safe repairs it would make to repairs.log in the project home, and on it applies them, logs each one and tells the lead; off does nothing",
    "crewmill doctor [--fix] [--dry-run]  preview repairs with --dry-run, confirm each with --fix (owner-only repairs require an owner shell), or run every setup step's detect and verify, changing nothing: GitHub settings, launchd jobs, the product checkout, the registered owner passkey fingerprints from origin/main and the unverified owner resolves in events.jsonl, and an alert when a public repository it serves has a self-hosted runner or runs outside contributors' workflows unapproved",
  ],
  async run(rest) {
    // The watch job runs this every 2 minutes: the pass loads the doctor
    // only when it is due.
    if (rest.length === 1 && rest[0] === '--auto') {
      const { realAutoRepairPass } = await import('../auto-repairs.ts');
      return realAutoRepairPass();
    }
    if (rest[0] === '--repository-boundary') {
      const { isCurrentLeadSession } = await import('../lead-check.ts');
      const { readRoster } = await import('../product.ts');
      if (!isCurrentLeadSession(process.env, readRoster()?.lead))
        throw new Error('Only the current lead can set a repository boundary.');
      const { commandPaths } = await import('../command-registry.ts');
      const { ensureRepository, preview } =
        await import('../repository-boundary.ts');
      const { realRunner } = await import('../runner.ts');
      if (
        !rest[1] ||
        rest.length > 3 ||
        (rest.length === 3 && rest[2] !== '--confirm')
      )
        return 2;
      const paths = await commandPaths();
      for (const line of preview(paths, rest[1])) console.log(line);
      if (rest[2] === '--confirm')
        ensureRepository(paths, realRunner, undefined, new Date(), rest[1]);
      return 0;
    }
    const { doctorCommand } = await import('../setup/cli.ts');
    return doctorCommand(rest);
  },
} satisfies Command;
