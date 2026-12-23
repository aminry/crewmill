import { Worker } from 'node:worker_threads';
import {
  appendCollected,
  collectContext,
  type Collected,
  type Collector,
  type CollectOptions,
  observeCollector,
} from './collect.ts';
import { COLLECT_LANES } from './collect-lanes.ts';
import type { LaneInput, LaneOutput } from './collect-worker.ts';
import { PRODUCT_CONFIG_COMMIT, PROJECT_CONFIG } from './project.ts';
import { realRunner } from './runner.ts';
import { mergeTickMetrics } from './tick-metrics.ts';

export function runLane(input: LaneInput): Promise<LaneOutput | undefined> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./collect-worker.ts', import.meta.url), {
        workerData: input,
      });
    } catch {
      resolve(undefined);
      return;
    }
    let result: LaneOutput | undefined;
    worker.on('message', (output: LaneOutput) => {
      result = output;
    });
    worker.on('error', () => {
      result = undefined;
    });
    // Keep the collect lock until all workers have exited. A failed worker
    // gets the same heartbeat treatment as a collector that threw.
    worker.once('exit', (code) => resolve(code === 0 ? result : undefined));
  });
}

/** Run two read-only lanes alongside GitHub, then finish the other collectors.
 * Only the parent appends to the ledger, in the original collector order. */
export async function collectParallel(
  collectors: Collector[],
  options: Omit<CollectOptions, 'run'>,
  observeLane = runLane,
) {
  const clock = options.now ?? (() => new Date());
  const context = collectContext({ ...options, run: realRunner }, clock());
  const { state, paths, env, now } = context;
  const results = new Map<string, Collected>();
  const lanes = COLLECT_LANES.map((lane) =>
    lane.filter(({ name }) =>
      collectors.some((collector) => collector.name === name),
    ),
  ).filter((lane) => lane.length > 0);
  const pending = lanes.map(async (lane) => {
    const output = await observeLane({
      names: lane.map(({ name }) => name),
      context: { state, paths, env, now },
      configCommit: PRODUCT_CONFIG_COMMIT,
      config: PROJECT_CONFIG,
    });
    if (output) mergeTickMetrics(output.metrics);
    if (output?.moved) {
      // No observations ran on the moved config; preserve the parent's view.
      for (const collector of lane)
        results.set(collector.name, observeCollector(collector, context));
      return;
    }
    for (const collector of lane) {
      const observed = output?.observed.find(
        ({ name }) => name === collector.name,
      );
      results.set(
        collector.name,
        observed ??
          observeCollector(
            {
              name: collector.name,
              collect() {
                throw new Error('collector worker failed');
              },
            },
            context,
          ),
      );
    }
  });

  const github = collectors.find(({ name }) => name === 'github');
  if (github) results.set(github.name, observeCollector(github, context));
  await Promise.all(pending);
  // The local checkout and desk operations historically follow the hooks
  // and issue reads; keep that order even when the reads were concurrent.
  for (const collector of collectors)
    if (!results.has(collector.name))
      results.set(collector.name, observeCollector(collector, context));
  return appendCollected(
    collectors.map(({ name }) => results.get(name)!),
    paths,
    clock,
    options.forceHeartbeat,
  );
}
