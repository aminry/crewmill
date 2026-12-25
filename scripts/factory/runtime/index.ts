// Agent runtime factory and re-exports (docs/plans/easy-setup-and-runtimes.md,
// section "The agent-runtime interface").
import type { Runner } from '../runner.ts';
import { createPaseoRuntime } from './paseo.ts';
import {
  RuntimeError,
  type AgentRuntime,
  type RuntimeKind,
} from './runtime.ts';
import { configuredRuntimeKind } from './settings.ts';

export * from './runtime.ts';
export * from './settings.ts';
export * from './paseo.ts';
// Not chosen by createRuntime yet: the factory's jobs fail closed on an
// installation set to `standalone` until reviews, builders and the lead run on it.
export { createStandaloneRuntime } from './standalone/runtime.ts';

export interface CreateRuntimeOptions {
  run: Runner;
  kind?: RuntimeKind;
  root?: string;
  env?: NodeJS.ProcessEnv;
}

/** Instantiate the configured (or explicitly chosen) AgentRuntime. */
export function createRuntime(options: CreateRuntimeOptions): AgentRuntime {
  const kind =
    options.kind ??
    configuredRuntimeKind({ root: options.root, env: options.env });
  if (kind === 'paseo') return createPaseoRuntime(options.run);
  throw new RuntimeError(
    `Runtime "${kind}" is not implemented yet; only "paseo" is available`,
    { reason: 'not-implemented' },
  );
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
