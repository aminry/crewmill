import type { Command } from '../command-registry.ts';

export default {
  names: ['doctor'],
  usage: [
    'crewmill doctor --publisher <owner/repo> <passing-sha> <failing-sha>  verify the existing Review gates App before setup',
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
    if (rest[0] === '--publisher') {
      const { publisherDoctor } = await import('../setup/publisher.ts');
      const { realRunner } = await import('../runner.ts');
      return publisherDoctor(realRunner, rest.slice(1), console.log);
    }
    if (rest[0] === '--repository-boundary') {
      const { readRoster } = await import('../product.ts');
      const { commandPaths } = await import('../command-registry.ts');
      const { boundaryCommand } = await import('../repository-boundary.ts');
      const { realRunner } = await import('../runner.ts');
      return boundaryCommand(
        await commandPaths(),
        realRunner,
        rest.slice(1),
        process.env,
        () => readRoster()?.lead,
        (line) => console.log(line),
      );
    }
    const { doctorCommand } = await import('../setup/cli.ts');
    return doctorCommand(rest);
  },
} satisfies Command;
