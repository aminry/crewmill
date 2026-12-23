import { parentPort, workerData } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import { type Collected, type Context, observeCollector } from './collect.ts';
import { COLLECT_LANES } from './collect-lanes.ts';
import { PRODUCT_CONFIG_COMMIT, PROJECT_CONFIG } from './project.ts';
import { realRunner } from './runner.ts';
import { tickMetrics } from './tick-metrics.ts';

export interface LaneInput {
  names: string[];
  context: Omit<Context, 'run'>;
  configCommit: string;
  config: typeof PROJECT_CONFIG;
}

export interface LaneOutput {
  observed: Collected[];
  metrics: ReturnType<typeof tickMetrics>;
  moved?: true;
}

if (parentPort) {
  const { names, context, configCommit, config } = workerData as LaneInput;
  if (
    PRODUCT_CONFIG_COMMIT !== configCommit ||
    !isDeepStrictEqual(PROJECT_CONFIG, config)
  ) {
    // An update raced worker startup. The parent still holds the config
    // that it started with; do not observe using a different one.
    parentPort.postMessage({
      observed: [],
      metrics: tickMetrics(),
      moved: true,
    } satisfies LaneOutput);
  } else {
    const lane = COLLECT_LANES.flat();
    const observed = names.map((name) => {
      const collector = lane.find((one) => one.name === name);
      if (!collector) throw new Error('unknown concurrent collector');
      return observeCollector(collector, { ...context, run: realRunner });
    });
    parentPort.postMessage({
      observed,
      metrics: tickMetrics(),
    } satisfies LaneOutput);
  }
}
