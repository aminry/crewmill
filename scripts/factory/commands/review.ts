import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['review'],
  usage: [
    "crewmill review <repo>#<pr> [--as g5|g6] [--head <sha>] [--again <reason>] [--extra-round] [--checklist]  (--extra-round: the lead only, a G5 round past one-review mode's one re-review)",
  ],
  async run(rest) {
    const { leadOrOwner } = await import('../review-cap.ts');
    const { callerSessionId } = await import('../runtime/runtime.ts');
    const { readRoster } = await import('../product.ts');
    const { realRunner } = await import('../runner.ts');
    const { sendToRole } = await import('../send.ts');
    const { requestReview, reviewTarget } =
      await import('../review-request.ts');

    const paths = await commandPaths(false);
    return requestReview(rest, {
      paths,
      run: realRunner,
      now: () => new Date(),
      lead: leadOrOwner(process.env, () => readRoster()?.lead),
      session: callerSessionId(process.env),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      legacy: (target) =>
        sendToRole(
          {
            run: realRunner,
            roster: readRoster(),
            env: process.env,
            out: (line) => process.stdout.write(`${line}\n`),
          },
          target.reviewer,
          `Please review ${reviewTarget(target)} at ${target.head}.`,
        ).code,
    });
  },
} satisfies Command;
