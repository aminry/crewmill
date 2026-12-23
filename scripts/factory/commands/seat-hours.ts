import { readFileSync } from 'node:fs';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['seat-hours'],
  usage: [
    "crewmill seat-hours <from> <to> [--seats a,b]  the builder seats' working, idle and gone hours and the landed pull requests between two times (seat-hours.ts)",
  ],
  async run(rest) {
    const { FACTORY, SEATS, pairedRole } = await import('../project.ts');
    const { seatHoursReport } = await import('../seat-hours.ts');
    const { realRunner } = await import('../runner.ts');
    const { current } = await import('../state.ts');

    const paths = await commandPaths();
    const [first, last, flag, list] = rest;
    const from = Date.parse(first ?? '');
    const to = Date.parse(last ?? '');
    const named = flag === '--seats' ? list?.split(',') : undefined;
    const seats = SEATS.map(({ role }) => role);
    if (
      !(from < to) ||
      rest.length !== (named ? 4 : 2) ||
      named?.some((seat) => !seats.includes(seat))
    ) {
      process.stderr.write(
        'usage: crewmill seat-hours <from ISO time> <to ISO time> [--seats <seat,seat>]\n',
      );
      return 2;
    }
    const merged = realRunner('gh', [
      'api',
      `search/issues?q=repo:${FACTORY.repo}+is:pr+is:merged+merged:${new Date(from).toISOString()}..${new Date(to).toISOString()}&per_page=1`,
      '--jq',
      '.total_count',
    ]);
    process.stdout.write(
      seatHoursReport({
        lines: readFileSync(paths.log, 'utf8').split('\n'),
        state: current(paths),
        seats: (named ?? seats).map((seat) => ({
          seat,
          second: pairedRole(seat) ?? null,
        })),
        from,
        to,
        factoryMerged:
          merged.code === 0 && /^\d+$/.test(merged.stdout.trim())
            ? Number(merged.stdout)
            : null,
      }),
    );
    return 0;
  },
} satisfies Command;
