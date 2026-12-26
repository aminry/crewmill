import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['send'],
  usage: [
    'crewmill send [--interrupt] <role> "<message>"  a message to the live session of a role (rm, g5, g6, lead, backend-a ...): refuses an archived or closed one',
  ],
  async run(rest) {
    const { REVIEW_ROLES } = await import('../project.ts');
    const { readRoster } = await import('../product.ts');
    const { realRunner } = await import('../runner.ts');
    const { commandRole, sendToRole } = await import('../send.ts');
    const { reviewsEnabled } = await import('../review-request.ts');
    const { current } = await import('../state.ts');
    const { decisionsSinceTurn } = await import('../decision-context.ts');

    const paths = await commandPaths();
    // `--interrupt` (before the role or right after it) replaces the session's
    // running turn: for a stop order, which would else wait for the turn's end.
    // One flag only: a second is a usage error, not a silent repeat.
    const flags = rest.slice(0, 2).filter((word) => word === '--interrupt');
    const interrupt = flags.length === 1;
    const [role, ...words] = interrupt
      ? [
          ...rest.slice(0, 2).filter((word) => word !== '--interrupt'),
          ...rest.slice(2),
        ]
      : rest;
    if (flags.length > 1 || !role || words.length === 0) {
      process.stderr.write(
        'usage: crewmill send [--interrupt] <role> "<message>"\n',
      );
      return 2;
    }
    if (
      reviewsEnabled(paths) &&
      Object.values(REVIEW_ROLES).some(
        (entry) => entry.role === commandRole(role),
      )
    ) {
      process.stderr.write(
        'Review requests use crewmill review <owner/repo>#<pr> --head <sha>, once on the final head; the proof plan at the top of the body gets no review of its own.\n',
      );
      return 2;
    }
    const sent = sendToRole(
      {
        run: realRunner,
        roster: readRoster(),
        env: process.env,
        out: (line) => process.stdout.write(`${line}\n`),
        deskContext: (id) =>
          decisionsSinceTurn(realRunner, id, () => current(paths)),
        interrupt,
      },
      role,
      words.join(' '),
    );
    const message = words.join(' ').trim();
    if (
      sent.code === 0 &&
      commandRole(role) === 'lead' &&
      /^OWNER:\s*\S/.test(message)
    ) {
      const { randomUUID } = await import('node:crypto');
      const { run } = await import('../task-main.ts');
      return run(
        [
          'decision',
          'owner-msg-' + randomUUID(),
          '--for',
          'owner',
          '--question',
          message,
          '--summary',
          'Reply to the message sent to the lead.',
        ],
        { paths, env: process.env, out: console.log, err: console.error },
      );
    }
    return sent.code;
  },
} satisfies Command;
