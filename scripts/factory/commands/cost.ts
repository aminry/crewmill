import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['cost'],
  job: true,
  usage: [
    'crewmill cost rounds <first> <last>        CHANGES rate, verdicts per pull request and new/repeat/miss findings, beside the days before one-round reviews',
    "crewmill cost [tick|week|day <YYYY-MM-DD>]  the daily cost report: snapshot, write yesterday's; or print the last 7 days, or one day (dollars, and tokens by billing class)",
    'crewmill cost recover <first> <last> [--write]  preview or append missing UTC session-days from transcripts',
    'crewmill cost reviews <first UTC day> <last UTC day>',
    'crewmill cost escapes [<first UTC day> [<last UTC day>]]',
    'crewmill cost tasks [--days N]          per task finished in the last N days (default 7): builder cost, review cost by gate and round, claim to landing; the median and the top tasks',
  ],
  async run(rest) {
    const { realRunner } = await import('../runner.ts');
    const {
      recoverTokens,
      isCalendarDay,
      oneDayReport,
      reviewCostReport,
      tick: costTick,
      weekReport,
    } = await import('../cost.ts');
    const { defaultContextDirs } = await import('../context.ts');
    const { reviewRounds } = await import('../review-rounds.ts');
    const { ESCAPE_FIRST_DAY, escapeReport } = await import('../escapes.ts');
    const { current } = await import('../state.ts');

    const paths = await commandPaths();
    if (rest[0] === 'rounds') {
      try {
        if (rest.length !== 3) throw new Error('name two days');
        process.stdout.write(reviewRounds(realRunner, rest[1]!, rest[2]!));
        return 0;
      } catch (error) {
        process.stderr.write(
          `crewmill cost rounds: ${(error as Error).message}; usage: crewmill cost rounds <first UTC day> <last UTC day> (up to 14 days)\n`,
        );
        return 2;
      }
    }
    const state = current(paths);
    const { sharedRoot } = await import('../log.ts');
    // The standalone runtime's sessions are in the installation home.
    const dirs = { ...defaultContextDirs(), standaloneHome: sharedRoot(paths) };
    if (rest[0] === 'reviews') {
      try {
        if (rest.length !== 3) throw new Error();
        process.stdout.write(
          reviewCostReport(paths, state, rest[1]!, rest[2]!, dirs),
        );
        return 0;
      } catch {
        process.stderr.write(
          'Usage: crewmill cost reviews <first UTC day> <last UTC day> (up to seven days after 2026-12-11)\n',
        );
        return 2;
      }
    }
    if (rest[0] === 'escapes') {
      const today = new Date().toISOString().slice(0, 10);
      const [first = ESCAPE_FIRST_DAY, last = today] = rest.slice(1);
      if (
        rest.length > 3 ||
        !isCalendarDay(first) ||
        !isCalendarDay(last) ||
        first > last
      ) {
        process.stderr.write(
          `Usage: crewmill cost escapes [<first UTC day> [<last UTC day>]] (default ${ESCAPE_FIRST_DAY} to today)\n`,
        );
        return 2;
      }
      process.stdout.write(escapeReport(state, first, last));
      return 0;
    }
    if (rest[0] === 'tasks') {
      const { MAX_DAYS, taskCostReport } =
        await import('../task-cost-report.ts');
      const days =
        rest.length === 1
          ? 7
          : rest.length === 3 &&
              rest[1] === '--days' &&
              /^[1-9]\d{0,2}$/.test(rest[2]!) &&
              Number(rest[2]) <= MAX_DAYS
            ? Number(rest[2])
            : undefined;
      if (days === undefined) {
        process.stderr.write(
          `Usage: crewmill cost tasks [--days N] (N from 1 to ${MAX_DAYS}, default 7)\n`,
        );
        return 2;
      }
      process.stdout.write(taskCostReport(paths, state, new Date(), days));
      return 0;
    }
    if (rest[0] === 'week') {
      process.stdout.write(
        weekReport(paths, state, new Date().toISOString().slice(0, 10), dirs),
      );
      return 0;
    }
    if (rest[0] === 'day') {
      const day = rest[1] ?? '';
      if (!isCalendarDay(day)) {
        process.stderr.write(
          day
            ? `crewmill cost day: invalid date ${JSON.stringify(day)} (expected YYYY-MM-DD)\n`
            : 'usage: crewmill cost day <YYYY-MM-DD>\n',
        );
        return 2;
      }
      process.stdout.write(oneDayReport(paths, state, day, dirs));
      return 0;
    }
    const deps = { paths, run: realRunner, now: () => new Date(), dirs };
    if (rest[0] === 'recover') {
      if (rest.length !== 3 && !(rest.length === 4 && rest[3] === '--write'))
        return 2;
      console.log(
        JSON.stringify(
          recoverTokens(deps, rest[1]!, rest[2]!, rest[3] === '--write'),
        ),
      );
      return 0;
    }
    const { sendToRole, deskTag } = await import('../send.ts');
    const { readRoster } = await import('../product.ts');

    costTick(
      {
        ...deps,
        incident: (message) =>
          sendToRole(
            {
              run: realRunner,
              roster: readRoster(),
              env: process.env,
              out: () => {},
            },
            'lead',
            deskTag('lead', process.env) + message,
          ).code === 0,
      },
      state,
      (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    );
    return 0;
  },
} satisfies Command;
