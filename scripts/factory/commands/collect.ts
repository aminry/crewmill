import { join } from 'node:path';
import process from 'node:process';
import type { Collector } from '../collect.ts';
import { commandPaths, type Command } from '../command-registry.ts';

/** How long the scheduled tick's collect waits for another holder of the collect lock. */
const TICK_LOCK_WAIT_MS = 90_000;

/** Every collector, in pass order, each module loaded only for a pass that runs it. */
const COLLECTORS: readonly {
  name: string;
  load: () => Promise<Collector>;
}[] = [
  {
    name: 'github',
    load: async () => (await import('../collectors/github.ts')).github,
  },
  // Shadow review tiers of the pull requests github observed on earlier passes.
  {
    name: 'review-tier',
    load: async () => (await import('../collectors/review-tier.ts')).reviewTier,
  },
  {
    name: 'actions',
    load: async () => (await import('../collectors/actions.ts')).actions,
  },
  {
    name: 'queue-runs',
    load: async () => (await import('../queue-runs.ts')).queueRuns,
  },
  {
    name: 'deploys',
    load: async () => (await import('../collectors/deploys.ts')).deploys,
  },
  {
    name: 'paseo',
    load: async () => (await import('../collectors/local.ts')).paseo,
  },
  {
    name: 'slots',
    load: async () => (await import('../collectors/local.ts')).slots,
  },
  {
    name: 'plan',
    load: async () => (await import('../collectors/plan.ts')).plan,
  },
  // After plan: in one pass the plan seeds `next`, then history's `done` lands.
  {
    name: 'history',
    load: async () => (await import('../collectors/history.ts')).history,
  },
  {
    name: 'backlog',
    load: async () => (await import('../collectors/backlog.ts')).backlog,
  },
  {
    name: 'desk-issues',
    load: async () => (await import('../desk-issues.ts')).deskIssues,
  },
  {
    name: 'escapes',
    load: async () => (await import('../collectors/escapes.ts')).escapes,
  },
];

async function loadCollectors(names: readonly string[]) {
  const collectors: Collector[] = [];
  for (const { name, load } of COLLECTORS) {
    if (!names.includes(name)) continue;
    const collector = await load();
    if (collector.name !== name)
      throw new Error(`factory: collector ${name} is named ${collector.name}`);
    collectors.push(collector);
  }
  return collectors;
}

export default {
  names: ['collect'],
  usage: [
    'crewmill collect [--only github,review-tier,actions,queue-runs,deploys,paseo,slots,plan,history,backlog,desk-issues,escapes]',
  ],
  async run(rest) {
    const paths = await commandPaths();
    const names = COLLECTORS.map(({ name }) => name);
    let chosen = names;
    if (rest[0] === '--only' && rest[1]) {
      const only = new Set(rest[1].split(','));
      chosen = names.filter((name) => only.has(name));
      if (chosen.length !== only.size) {
        process.stderr.write(`factory: collectors are ${names.join(', ')}\n`);
        return 2;
      }
    }
    const { collect } = await import('../collect.ts');
    const { tickAccountingEnabled, tickProfileEnabled } =
      await import('../tick-metrics.ts');
    const { withAsyncLock } = await import('../lock.ts');
    const { realRunner } = await import('../runner.ts');
    const collectors = await loadCollectors(chosen);
    // An interactive run that finds another collecting exits at once, so slow
    // GitHub calls never stack up. The scheduled tick has already reserved
    // its paced start, so it waits briefly for a short holder (the truth job's
    // fresh collect) instead of losing a whole pacing interval.
    const parallel = process.env.FACTORY_TICK_PARALLEL === '1';
    const scheduled = parallel || process.env.FACTORY_TICK_PARALLEL === '0';
    try {
      await withAsyncLock(
        join(paths.root, 'collect.lock'),
        async () => {
          const { collectRepository } =
            await import('../repository-boundary.ts');
          const { current } = await import('../state.ts');
          const state = current(paths);
          if (
            !rest.length ||
            state.boundary ||
            chosen.some((name) =>
              [
                'backlog',
                'github',
                'history',
                'escapes',
                'desk-issues',
              ].includes(name),
            )
          ) {
            const { sendToRole, deskTag } = await import('../send.ts');
            const { readRoster } = await import('../product.ts');
            collectRepository(
              paths,
              realRunner,
              (message) =>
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
            );
          }
          const started = Date.now();
          const options = {
            paths,
            run: realRunner,
            forceHeartbeat: tickAccountingEnabled,
          };
          const reports = parallel
            ? await (
                await import('../collect-parallel.ts')
              ).collectParallel(collectors, options)
            : collect(collectors, options);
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
