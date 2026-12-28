import { join } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['landed'],
  usage: [
    'crewmill landed [--write]         process landings from Mergify (dry by default; the tick passes --write)',
  ],
  async run(rest) {
    const { OPS_HOOKS, PRODUCT, PRODUCT_CONFIG_COMMIT } =
      await import('../project.ts');
    const { PRODUCT_DIR } = await import('../project-bootstrap.ts');
    const { readRoster, programDirectory } = await import('../product.ts');
    const { readTestAreas } = await import('../main-health-areas.ts');
    const { mergifyLanded, sessionOwner, tellLiveSession, TRAIN_LOG_ISSUE } =
      await import('../mergify-landed.ts');
    const { mergifyLeft, openPulls } = await import('../mergify-left.ts');
    const { describeLanding, readRedReport } =
      await import('../mergify-hook.ts');
    const { requeueStackedDrafts } = await import('../queue-requeue.ts');
    const { withAsyncLock } = await import('../lock.ts');
    const { ensureRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { ownerRolesOf } = await import('../watch-notify.ts');
    const { sendBehavior } = await import('../send.ts');
    const { current } = await import('../state.ts');
    const { recoverPull } = await import('../pr-recovery.ts');

    const paths = await commandPaths();
    if (rest.length > 1 || (rest[0] && rest[0] !== '--write')) {
      process.stderr.write('usage: crewmill landed [--write]\n');
      return 2;
    }
    ensureRoot(paths);
    const program = programDirectory();
    const write = rest[0] === '--write';
    const rawTrainLog = process.env.TRAIN_LOG_ISSUE;
    const trainLogIssue =
      rawTrainLog === undefined
        ? TRAIN_LOG_ISSUE
        : /^[1-9]\d*$/.test(rawTrainLog)
          ? Number(rawTrainLog)
          : null;
    return withAsyncLock(join(paths.root, 'mergify-landed.lock'), async () => {
      const state = current(paths);
      const roster = readRoster();
      const notify = (role: string, message: string) =>
        tellLiveSession(
          realRunner,
          roster,
          role,
          message,
          sendBehavior(process.env),
        );
      const landed = mergifyLanded({
        paths,
        run: realRunner,
        now: new Date(),
        write,
        releaseLog:
          process.env.FACTORY_RELEASE_LOG ??
          (program ? join(program, PRODUCT.releaseLog) : null),
        trainLogIssue,
        // Only the owning builder's live session; never the lead.
        notify: (role, message) =>
          tellLiveSession(
            realRunner,
            roster,
            role,
            message,
            sendBehavior(process.env),
          ),
        recordedOwner: (number, pull) =>
          sessionOwner(state.subjects[`pr:${number}`], roster, pull),
        describe: (input) => describeLanding(paths.root, input),
      });
      const recover = recoverPull(
        paths,
        realRunner,
        () => new Date(),
        (message) => notify('lead', message) === true,
      );
      const requeued = requeueStackedDrafts({
        allowLostJobs: true,
        paths,
        run: realRunner,
        now: new Date(),
        write,
        state,
        notify,
        readAreas: OPS_HOOKS.testAreas
          ? () =>
              readTestAreas(OPS_HOOKS.testAreas!, {
                product: PRODUCT_DIR,
                productCommit: PRODUCT_CONFIG_COMMIT,
              })
          : undefined,
      });
      const red = await readRedReport(
        paths,
        new Date(),
        write,
        state,
        notify,
        requeued.requeuedKeys,
        recover,
      );
      // After the stacked-draft requeue and red report, so drops handled above are seen as handled.
      const left = mergifyLeft({
        paths,
        run: realRunner,
        now: new Date(),
        write,
        pulls: openPulls(state, (subject) => ownerRolesOf(state, subject)),
        notify,
        recover,
      });
      for (const line of [
        ...landed.lines,
        ...requeued.lines,
        ...red.lines,
        ...left.lines,
      ])
        process.stdout.write(`${new Date().toISOString()} ${line}\n`);
      return landed.failed || requeued.failed || red.failed || left.failed
        ? 1
        : 0;
    });
  },
} satisfies Command;
