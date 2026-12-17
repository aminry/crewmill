import { runOpsHook } from './ops-hook.ts';
import { PRODUCT_DIR } from './project-bootstrap.ts';
import { OPS_HOOKS, PRODUCT_CONFIG_COMMIT } from './project.ts';

export type RunWatchHook = (
  id: string,
  args: readonly string[],
  input?: string,
) => { code: number; stdout: string };

export const runWatchHook: RunWatchHook = (id, args, input) => {
  const hook = OPS_HOOKS.watchProbes.find((operation) => operation.id === id);
  if (hook) {
    const [factoryHome] = args;
    try {
      return runOpsHook(
        hook,
        {
          product: PRODUCT_DIR,
          productCommit: PRODUCT_CONFIG_COMMIT,
        },
        args,
        { factoryHome, input },
      );
    } catch {
      // Paths and arguments stay out of the watch and collector diagnostics.
    }
  }
  return { code: 1, stdout: '' };
};

export function hookRecord(stdout: string): Record<string, unknown> | null {
  try {
    const result: unknown = JSON.parse(stdout);
    return isRecord(result) ? result : null;
  } catch {
    return null;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
