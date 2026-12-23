import { resolve } from 'node:path';
import { opsHookFailure, runOpsHook, type OpsCheckout } from './ops-hook.ts';
import { runWatchHook, type RunWatchHook } from './watch-hook.ts';

const staleAlert =
  /^ACTION release-freeze-stale freeze:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12} stale [0-9]{1,8}$(?![\s\S])/;

export function readReleaseFreezeAlerts(
  root: string,
  now: Date,
  invoke: RunWatchHook = runWatchHook,
): string[] | null {
  const result = invoke('release-freeze', [resolve(root), now.toISOString()]);
  if (!result) return [];
  if (result.code !== 0) return null;
  try {
    const lines: unknown = JSON.parse(result.stdout);
    if (
      Array.isArray(lines) &&
      lines.every(
        (line): line is string =>
          typeof line === 'string' && staleAlert.test(line),
      )
    )
      return lines;
  } catch {
    // Only validated alerts cross from the reviewed product probe to the lead.
  }
  return null;
}

export function releaseFreezeCommand(
  args: readonly string[],
  entrypoint: string | undefined,
  checkout: OpsCheckout,
  root: string,
  invoke = runOpsHook,
  err = (line: string) => process.stderr.write(`${line}\n`),
) {
  if (args.length !== 1 || args[0] !== 'off') {
    err('usage: crewmill release-freeze off');
    return 2;
  }
  if (!entrypoint) {
    err('Release command is missing from project settings');
    return 1;
  }
  const home = resolve(root);
  try {
    return invoke(
      { id: 'release', source: 'product', entrypoint },
      checkout,
      ['freeze', 'off'],
      {
        factoryHome: home,
        env: { ...process.env, FACTORY_HOME: home },
        inheritOutput: true,
        timeoutMs: 90_000,
      },
    ).code;
  } catch (error) {
    err(opsHookFailure('Release freeze recovery failed', error));
    return 1;
  }
}
