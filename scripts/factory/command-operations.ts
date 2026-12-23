import { PRODUCT_CONFIG_COMMIT } from './project.ts';
import process from 'node:process';
import { opsHookFailure, runOpsHook } from './ops-hook.ts';
import type { ScheduledHook } from './project-types.ts';
import { PRODUCT_DIR } from './product.ts';

export const opsCheckout = {
  product: PRODUCT_DIR,
  productCommit: PRODUCT_CONFIG_COMMIT,
};

export function runFleetHook(
  id: string,
  hook: ScheduledHook | undefined,
  factoryHome: string,
  args: readonly string[],
): number {
  if (!hook) {
    process.stderr.write(
      `${id} product hook is missing from project settings\n`,
    );
    return 1;
  }
  try {
    return runOpsHook(hook, opsCheckout, args, {
      inheritOutput: true,
      factoryHome,
    }).code;
  } catch (error) {
    process.stderr.write(
      `${opsHookFailure(`${id} hook could not start`, error)}\n`,
    );
    return 1;
  }
}
