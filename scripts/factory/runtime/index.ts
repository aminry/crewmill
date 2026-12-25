// Agent runtime factory and re-exports (docs/plans/easy-setup-and-runtimes.md,
// section "The agent-runtime interface").
import { installationRoot } from '../projects.ts';
import type { Runner } from '../runner.ts';
import { createPaseoRuntime } from './paseo.ts';
import {
  RuntimeError,
  type AgentRuntime,
  type RuntimeKind,
} from './runtime.ts';
import { configuredRuntimeKind } from './settings.ts';
import { createStandaloneRuntime } from './standalone/runtime.ts';

export * from './runtime.ts';
export * from './settings.ts';
export * from './paseo.ts';
export { createStandaloneRuntime } from './standalone/runtime.ts';

/**
 * The factory jobs that run on the standalone runtime so far: the review job
 * (step D4 of the runtimes plan), the task runner's builder sessions with
 * the commands and notices they use (D5), and the cost report's snapshot and
 * the collect job's quota poll (D8). Every other caller fails closed on an
 * installation set to it, and the task runner starts no standing seat there,
 * until the lead runs on it (D6).
 */
export const STANDALONE_JOBS = ['reviews', 'tasks', 'cost', 'usage'] as const;

export type StandaloneJob = (typeof STANDALONE_JOBS)[number];

export interface CreateRuntimeOptions {
  run: Runner;
  kind?: RuntimeKind;
  /** The installation home: its settings, and the standalone runtime's records. */
  root?: string;
  env?: NodeJS.ProcessEnv;
  /** The job asking, when it is one that runs on the standalone runtime. */
  job?: StandaloneJob;
}

/** Instantiate the configured (or explicitly chosen) AgentRuntime. */
export function createRuntime(options: CreateRuntimeOptions): AgentRuntime {
  const env = options.env ?? process.env;
  const kind =
    options.kind ?? configuredRuntimeKind({ root: options.root, env });
  if (kind === 'paseo') return createPaseoRuntime(options.run);
  if (!options.job || !STANDALONE_JOBS.includes(options.job))
    throw new RuntimeError(
      `Runtime "${kind}" is not implemented yet for this job; only ${STANDALONE_JOBS.join(', ')} run on it, and every other job needs "paseo"`,
      { reason: 'not-implemented' },
    );
  return createStandaloneRuntime({
    home: options.root ?? installationRoot(env),
    run: options.run,
    env,
  });
}

/** Use an explicit runtime when injected, else create the installation's runtime. */
export function runtimeFor(
  run: Runner,
  options?: {
    runtime?: AgentRuntime;
    root?: string;
    env?: NodeJS.ProcessEnv;
    job?: StandaloneJob;
  },
): AgentRuntime {
  if (options?.runtime) return options.runtime;
  return createRuntime({
    run,
    root: options?.root,
    env: options?.env,
    ...(options?.job ? { job: options.job } : {}),
  });
}
