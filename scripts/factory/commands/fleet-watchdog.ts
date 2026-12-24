import { existsSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { commandPaths, type Command } from '../command-registry.ts';

export default {
  names: ['fleet-watchdog'],
  usage: [
    'crewmill fleet-watchdog [--write]  cancel and re-run Crewmill CI runs stuck queued on the spot fleet (dry by default; --write acts, and the watch tick no longer runs it; fleet-watchdog.off stops writes)',
  ],
  async run(rest) {
    const write = rest.includes('--write');
    if (rest.some((arg) => arg !== '--write')) {
      process.stderr.write('usage: crewmill fleet-watchdog [--write]\n');
      return 2;
    }
    const { FACTORY, FACTORY_CI, PRODUCT, RUNNER_CONFIG } =
      await import('../project.ts');
    const { FLEET_WATCHDOG_STATE, fleetWatchdog } =
      await import('../fleet-watchdog.ts');
    const { withLock } = await import('../lock.ts');
    const { ensureRoot } = await import('../log.ts');
    const { realRunner } = await import('../runner.ts');

    const paths = await commandPaths(false);
    // Crewmill owns the watchdog only for its own CI runs, not other projects.
    if (PRODUCT.repo !== FACTORY.repo) return 0;
    // A project with no runner fleet has nothing to watch.
    const fleetLabel = RUNNER_CONFIG?.fleetLabels.train;
    if (!fleetLabel || fleetLabel === RUNNER_CONFIG.fleetLabels.light) return 0;
    if (write && existsSync(join(paths.root, 'fleet-watchdog.off'))) {
      process.stdout.write(
        `${new Date().toISOString()} fleet-watchdog: paused by fleet-watchdog.off\n`,
      );
      return 0;
    }
    const invoke = () =>
      fleetWatchdog({
        run: realRunner,
        repo: FACTORY.repo,
        workflow: FACTORY_CI,
        fleetLabel,
        stateFile: join(paths.root, FLEET_WATCHDOG_STATE),
        write,
        out: (line) =>
          process.stdout.write(`${new Date().toISOString()} ${line}\n`),
      }).ok;
    if (!write) return invoke() ? 0 : 1;
    ensureRoot(paths);
    const ok = withLock(join(paths.root, 'fleet-watchdog.lock'), invoke);
    return ok ? 0 : 1;
  },
} satisfies Command;
