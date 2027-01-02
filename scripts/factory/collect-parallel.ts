import { type ChildProcess, spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serialize } from 'node:v8';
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

const WORKER_SCRIPT = fileURLToPath(
  new URL('./collect-worker.ts', import.meta.url),
);

function laneEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source };
  delete env.FACTORY_TICK_PROFILE;
  delete env.FACTORY_TICK_ACCOUNTING;
  return env;
}

/**
 * Serialize lane input into an unlinked 0o600 file and return a read-only fd at
 * offset 0. Passing input on stdin avoids IPC socketpair buffer stalls when a
 * large folded state is sent right before synchronous parent work (`github`).
 */
function openLaneInput(input: LaneInput): number {
  mkdirSync(input.context.paths.root, { recursive: true });
  const inputPath = join(
    input.context.paths.root,
    `.collect-lane-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const writeFd = openSync(
    inputPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
  try {
    writeFileSync(writeFd, serialize(input));
    return openSync(
      inputPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
  } finally {
    closeSync(writeFd);
    rmSync(inputPath, { force: true });
  }
}

/**
 * Run one collector lane in a separate Node child process over IPC.
 * Separate processes avoid concurrent `worker_threads` `.ts` startup under
 * `--experimental-strip-types`, which can hit V8 Wasm/icache SIGILL crashes
 * on macOS arm64, and isolate any fatal lane signal from the parent process.
 */
export function runLane(
  input: LaneInput,
  workerScript = WORKER_SCRIPT,
): Promise<LaneOutput | undefined> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    let readFd: number | undefined;
    try {
      readFd = openLaneInput(input);
      child = spawn(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          workerScript,
        ],
        {
          // Overwriting slot 3 with the IPC channel ensures the child (and
          // hooks it spawns) never inherits the tick's accounting fd 3.
          stdio: [readFd, 'ignore', 'ignore', 'ipc'],
          serialization: 'advanced',
          env: laneEnv(process.env),
        },
      );
    } catch {
      resolve(undefined);
      return;
    } finally {
      if (readFd !== undefined) closeSync(readFd);
    }
    let result: LaneOutput | undefined;
    let settled = false;
    const finish = (output: LaneOutput | undefined) => {
      if (settled) return;
      settled = true;
      resolve(output);
    };
    child.on('message', (output: LaneOutput) => {
      result = output;
    });
    child.on('error', () => {
      result = undefined;
      if (child.pid === undefined) {
        finish(undefined);
      } else {
        child.kill();
      }
    });
    // Keep the collect lock until all lane processes have exited. A failed
    // lane gets the same heartbeat treatment as a collector that threw.
    child.once('close', (code, signal) =>
      finish(code === 0 && signal === null ? result : undefined),
    );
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
      context: { state, paths, env: laneEnv(env), now },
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
