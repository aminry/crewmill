import { join } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['refresh-workflows'],
  usage: ['crewmill refresh-workflows --write'],
  async run(rest) {
    const { PRODUCT_CONFIG_COMMIT } = await import('../project.ts');
    const { readRoster, PRODUCT_DIR } = await import('../product.ts');
    const { approvedAt, refreshWorkflows } =
      await import('../workflow-refresh.ts');
    const { tellLiveSession, tellPullOwner } =
      await import('../mergify-landed.ts');
    const { withLock } = await import('../lock.ts');
    const { ensureRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');
    const { sendBehavior } = await import('../send.ts');
    const { current } = await import('../state.ts');
    const { inRevertLane } = await import('../revert-lane.ts');

    const paths = await commandPaths();
    if (rest.length !== 1 || rest[0] !== '--write') {
      process.stderr.write('usage: crewmill refresh-workflows --write\n');
      return 2;
    }
    ensureRoot(paths);
    let factoryState: ReturnType<typeof current> | null | undefined;
    const ok = withLock(join(paths.root, 'workflow-refresh.lock'), () => {
      const roster = readRoster();
      return refreshWorkflows({
        root: paths.root,
        checkout: PRODUCT_DIR,
        base: PRODUCT_CONFIG_COMMIT,
        run: realRunner,
        now: () => new Date(),
        notify: (pull, message) =>
          tellPullOwner(
            realRunner,
            roster,
            pull,
            message,
            sendBehavior(process.env),
          ),
        lead: (message) =>
          tellLiveSession(
            realRunner,
            roster,
            'lead',
            message,
            sendBehavior(process.env),
          ) === true,
        out: (line) => process.stdout.write(`${line}\n`),
        fastLane: (number, head, labels) =>
          inRevertLane(
            paths.root,
            realRunner,
            { number, head, labels },
            (line) => process.stdout.write(`${line}\n`),
          ),
        approved: (number, head) => {
          // Read once per run; an unreadable state approves nothing, which
          // only skips a draft's refresh.
          if (factoryState === undefined) {
            try {
              factoryState = current(paths);
            } catch {
              factoryState = null;
            }
          }
          return (
            factoryState !== null && approvedAt(factoryState, number, head)
          );
        },
      });
    });
    return ok ? 0 : 1;
  },
} satisfies Command;
