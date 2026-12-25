// Agent runtime factory and re-exports (docs/plans/easy-setup-and-runtimes.md,
// section "The agent-runtime interface").
import { installationRoot } from '../projects.ts';
import type { Runner } from '../runner.ts';
import { createPaseoRuntime } from './paseo.ts';
import type { AgentRuntime, RuntimeKind } from './runtime.ts';
import { configuredRuntimeKind } from './settings.ts';
import { createStandaloneRuntime } from './standalone/runtime.ts';

export * from './runtime.ts';
export * from './settings.ts';
export * from './paseo.ts';
export { createStandaloneRuntime } from './standalone/runtime.ts';

export interface CreateRuntimeOptions {
  run: Runner;
  kind?: RuntimeKind;
  /** The installation home: its settings, and the standalone runtime's records. */
  root?: string;
  env?: NodeJS.ProcessEnv;
}

/** Instantiate the configured (or explicitly chosen) AgentRuntime. */
export function createRuntime(options: CreateRuntimeOptions): AgentRuntime {
  const env = options.env ?? process.env;
  const kind =
    options.kind ?? configuredRuntimeKind({ root: options.root, env });
  if (kind === 'paseo') return createPaseoRuntime(options.run);
  // Every job runs on the standalone runtime: reviews (step D4 of the
  // runtimes plan), builders (D5) and the lead with its standing seats (D6).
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
  },
): AgentRuntime {
  if (options?.runtime) return options.runtime;
  return createRuntime({ run, root: options?.root, env: options?.env });
}
