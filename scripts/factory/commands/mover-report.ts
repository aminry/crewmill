import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['mover-report'],
  usage: [
    "crewmill mover-report [--days <1-8>]  the pull request mover's GitHub requests and actions, and the messages delivered to the lead by kind, over the last days (default 7; mover-report.ts)",
  ],
  async run(rest) {
    const { moverReport, REPORT_DAYS_MAX } = await import('../mover-report.ts');
    const days =
      rest.length === 0
        ? 7
        : rest.length === 2 && rest[0] === '--days' && /^\d$/.test(rest[1]!)
          ? Number(rest[1])
          : NaN;
    if (!(days >= 1 && days <= REPORT_DAYS_MAX)) {
      process.stderr.write(
        `usage: crewmill mover-report [--days <1-${REPORT_DAYS_MAX}>]\n`,
      );
      return 2;
    }
    process.stdout.write(moverReport(await commandPaths(), new Date(), days));
    return 0;
  },
} satisfies Command;
