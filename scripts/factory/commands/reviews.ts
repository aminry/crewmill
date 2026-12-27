import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['reviews'],
  job: true,
  usage: [
    "crewmill reviews                  the review job's pass: start queued reviews in free slots (recycle/reviews-tick.sh; FACTORY_RECYCLE=on)",
  ],
  async run(rest) {
    const { readRoster } = await import('../product.ts');
    const { recordedLimits } = await import('../limit-resume.ts');
    const { sharedRoot } = await import('../log.ts');
    const { COMMAND_TIMEOUT, realRunner } = await import('../runner.ts');
    const {
      PASS_STEP_FD,
      passSteps,
      reviewPassLimit,
      STEP_LIMIT,
      supervisePass,
      timedRunner,
    } = await import('../pass-watchdog.ts');
    const { defaultScratchRoot } = await import('../scratch.ts');
    const { ROUTES } = await import('../recycle.ts');
    const { lostReviewNotice } = await import('../verdict.ts');
    const { dispatchReviews } = await import('../review-runner.ts');

    const paths = await commandPaths();
    const env = process.env.FACTORY_RECYCLE ?? 'off';
    if (rest.length > 0 || env !== 'on') {
      process.stderr.write(
        'factory: reviews takes no argument and runs only with FACTORY_RECYCLE=on\n',
      );
      return 2;
    }
    const out = (line: string) =>
      process.stdout.write(`${new Date().toISOString()} ${line}\n`);
    // The job's own run supervises the pass, which runs as its child.
    if (!process.env[PASS_STEP_FD])
      return supervisePass({
        name: 'reviews pass',
        command: process.execPath,
        args: [...process.execArgv, process.argv[1]!, 'reviews'],
        env: process.env,
        limitMs: reviewPassLimit(process.env),
        lockRoots: [paths.root, sharedRoot(paths)],
        out,
      });
    const steps = passSteps();
    // The commands the pass runs report no steps of their own.
    const { requireVerifiedRepository } =
      await import('../repository-boundary.ts');
    requireVerifiedRepository(paths);
    delete process.env[PASS_STEP_FD];
    const run = timedRunner(realRunner, steps, COMMAND_TIMEOUT);
    steps.during('reviews pass', STEP_LIMIT, () =>
      dispatchReviews({
        paths,
        run,
        now: () => new Date(),
        scratch: process.env.FACTORY_SCRATCH ?? defaultScratchRoot(),
        routes: ROUTES,
        seenLimits: () => recordedLimits(process.env, new Date()),
        out,
        lost: (review) =>
          lostReviewNotice(
            { run, roster: readRoster(), env: process.env, out },
            review,
          ),
        steps,
      }),
    );
    const { retireScratch } = await import('../retire-scratch.ts');
    const { programDirectory } = await import('../product.ts');
    const program = programDirectory();
    if (program) await retireScratch(paths, program, 'review');
    return 0;
  },
} satisfies Command;
