import { resolve } from 'node:path';
import { CPU_NOTE } from './cpu-pressure.ts';
import { OpsHookRefusal, runOpsHook } from './ops-hook.ts';
import { PRODUCT_DIR } from './project-bootstrap.ts';
import { OPS_HOOKS, PRODUCT_CONFIG_COMMIT, RUNNER_CONFIG } from './project.ts';
import { ROUTES } from './watch-notify.ts';

interface HookResult {
  code: number;
  stdout: string;
  refusal?: OpsHookRefusal;
}

const { hosts, rootCollectorHosts } = RUNNER_CONFIG;
const settings = JSON.stringify({ hosts, rootCollectorHosts });
const subjects = new Set(hosts.map(({ name }) => `host:${name}`));
export const hardwareHook = OPS_HOOKS.watchProbes.find(
  (operation) => operation.id === 'hardware',
);

export function hardwareCommand(
  root: string,
  now: Date,
  args: readonly string[],
): HookResult {
  if (hardwareHook) {
    try {
      return runOpsHook(
        hardwareHook,
        {
          product: PRODUCT_DIR,
          productCommit: PRODUCT_CONFIG_COMMIT,
        },
        [resolve(root), settings, now.toISOString(), ...args],
        { factoryHome: root },
      );
    } catch (error) {
      if (error instanceof OpsHookRefusal)
        return { code: 1, stdout: '', refusal: error };
    }
  }
  return { code: 1, stdout: '' };
}

/** Accept only fixed, routable hardware alerts from the declared hook. */
export function hardwareOutput(result: HookResult): string[] | null {
  if (result.code !== 0) return null;
  const lines = result.stdout.split('\n').filter(Boolean);
  for (const line of lines) {
    const note = CPU_NOTE.exec(line);
    if (note && subjects.has(note[1]!)) continue;
    const pressure =
      /^ACTION hw-cpu-pressure (host:[a-z0-9-]+) busy (?:100|[1-9]?[0-9]) load-unreadable$/.exec(
        line,
      );
    if (
      pressure &&
      subjects.has(pressure[1]!) &&
      Object.hasOwn(ROUTES, 'hw-cpu-pressure')
    )
      continue;
    const match =
      /^(?:INCIDENT|ACTION) (hw-[a-z-]+) (host:[a-z0-9-]+) [a-z-]+ \d+(?:\.\d+)?(?:e[+-]\d+)?$/.exec(
        line,
      );
    if (!match || !Object.hasOwn(ROUTES, match[1]!) || !subjects.has(match[2]!))
      return null;
  }
  return lines;
}

const REMINDER_LINE = /^ACTION hw-battery-acked host:([a-z0-9-]+) faults \d+$/;

/** Extract host names only from reminders that the router delivered. */
export function remindedBatteryHosts(lines: readonly string[]): string[] {
  const hosts = new Set<string>();
  for (const line of lines) {
    const match = REMINDER_LINE.exec(line);
    if (match) hosts.add(match[1]!);
  }
  return [...hosts];
}
