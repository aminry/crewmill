import { isDeepStrictEqual } from 'node:util';
import { type Collected, type Context, observeCollector } from './collect.ts';
import { COLLECT_LANES } from './collect-lanes.ts';
import { isEntryPoint } from './entry-point.ts';
import { PRODUCT_CONFIG_COMMIT, PROJECT_CONFIG } from './project.ts';
import { realRunner } from './runner.ts';
import { enableTickCommandMetrics, tickMetrics } from './tick-metrics.ts';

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

function runLaneInput({ names, context, configCommit, config }: LaneInput) {
  if (
    PRODUCT_CONFIG_COMMIT !== configCommit ||
    !isDeepStrictEqual(PROJECT_CONFIG, config)
  ) {
    // An update raced lane startup. The parent still holds the config
    // that it started with; do not observe using a different one.
    return {
      observed: [],
      metrics: tickMetrics(),
      moved: true,
    } satisfies LaneOutput;
  }
  const lane = COLLECT_LANES.flat();
  const observed = names.map((name) => {
    const collector = lane.find((one) => one.name === name);
    if (!collector) throw new Error('unknown concurrent collector');
    return observeCollector(collector, { ...context, run: realRunner });
  });
  return {
    observed,
    metrics: tickMetrics(),
  } satisfies LaneOutput;
}

if (isEntryPoint(import.meta.url) && typeof process.send === 'function') {
  const send = process.send.bind(process);
  enableTickCommandMetrics();
  let received = false;
  process.once('disconnect', () => {
    if (!received) process.exitCode = 1;
  });
  process.once('message', (input: LaneInput) => {
    received = true;
    const output = runLaneInput(input);
    send(output, undefined, undefined, (error) => {
      if (error) process.exitCode = 1;
      process.disconnect();
    });
  });
}
