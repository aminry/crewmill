import { join } from 'node:path';
import process from 'node:process';
import type { Collector } from '../collect.ts';
import { commandPaths, type Command } from '../command-registry.ts';

/** How long the scheduled tick's collect waits for another holder of the collect lock. */
const TICK_LOCK_WAIT_MS = 90_000;

export default {
  names: ['collect'],
  usage: [
    'crewmill collect [--only github,review-tier,actions,queue-runs,deploys,paseo,slots,plan,history,backlog,desk-issues,escapes]',
  ],
  async run(rest) {
    const { collect } = await import('../collect.ts');
    const { collectParallel } = await import('../collect-parallel.ts');
    const { tickAccountingEnabled, tickProfileEnabled } =
      await import('../tick-metrics.ts');
    const { actions } = await import('../collectors/actions.ts');
    const { queueRuns } = await import('../queue-runs.ts');
    const { backlog } = await import('../collectors/backlog.ts');
    const { deskIssues } = await import('../desk-issues.ts');
    const { deploys } = await import('../collectors/deploys.ts');
    const { github } = await import('../collectors/github.ts');
    const { reviewTier } = await import('../collectors/review-tier.ts');
    const { paseo, slots } = await import('../collectors/local.ts');
    const { history } = await import('../collectors/history.ts');
    const { plan } = await import('../collectors/plan.ts');
    const { withAsyncLock } = await import('../lock.ts');
    const { realRunner } = await import('../runner.ts');
    const { escapes } = await import('../collectors/escapes.ts');

    const paths = await commandPaths();
    const COLLECTORS: Collector[] = [
      github,
      // Shadow review tiers of the pull requests github observed on earlier passes.
      reviewTier,
      actions,
      queueRuns,
      deploys,
      paseo,
      slots,
      plan,
      // After plan: in one pass the plan seeds `next`, then history's `done` lands.
      history,
      backlog,
      deskIssues,
      escapes,
    ];
    let chosen = COLLECTORS;
    if (rest[0] === '--only' && rest[1]) {
      const names = new Set(rest[1].split(','));
      chosen = COLLECTORS.filter((collector) => names.has(collector.name));
      if (chosen.length !== names.size) {
        process.stderr.write(
          `factory: collectors are ${COLLECTORS.map((c) => c.name).join(', ')}\n`,
        );
        return 2;
      }
    }
    // An interactive run that finds another collecting exits at once, so slow
    // GitHub calls never stack up. The scheduled tick has already reserved
    // its paced start, so it waits briefly for a short holder (the truth job's
    // fresh collect) instead of losing a whole pacing interval.
    const scheduled = process.env.FACTORY_TICK_PARALLEL === '1';
    try {
      await withAsyncLock(
        join(paths.root, 'collect.lock'),
        async () => {
          const started = Date.now();
          const options = {
            paths,
            run: realRunner,
            forceHeartbeat: tickAccountingEnabled,
          };
          const reports = scheduled
            ? await collectParallel(chosen, options)
            : collect(chosen, options);
          for (const report of reports) {
            process.stdout.write(
              `${new Date().toISOString()} ${report.name}: ${report.ok ? 'ok' : `NOT OK (${report.error})`}, ${report.events} events, ${report.calls} calls\n`,
            );
            if (tickProfileEnabled)
              process.stdout.write(
                `${new Date().toISOString()} tick profile collector ${report.name}: ${report.elapsedMs} ms, ${report.githubCommands} gh commands, ${report.delegatedCalls} delegated calls\n`,
              );
          }
          process.stdout.write(`collect took ${Date.now() - started} ms\n`);
        },
        { timeoutMs: scheduled ? TICK_LOCK_WAIT_MS : 0 },
      );
    } catch (error) {
      if (String((error as Error).message).includes('is held by')) {
        process.stdout.write('another collect run is in progress; skipped\n');
        return 0;
      }
      throw error;
    }
    return 0;
  },
} satisfies Command;
