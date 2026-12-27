import { fleetProgress } from './fleet-progress.ts';
import { opsHookFailure } from './ops-hook.ts';
import type { WatchProbe } from './project-types.ts';
import type { Runner } from './runner.ts';

export const FLEET_READINESS_ALERT = 'fleet-readiness-stale';
const INCIDENT = `INCIDENT ${FLEET_READINESS_ALERT} fleet:ci stale 0`;
const READINESS = /^[1-9][0-9]{9,10} (?:0|[1-9][0-9]{0,5})$(?![\s\S])/;

function variable(
  run: Runner,
  repo: string,
  name: 'FLEET_TRAIN_ROUTING' | 'FLEET_READY',
): string | undefined {
  const result = run(
    'gh',
    ['api', '--method', 'GET', `repos/${repo}/actions/variables/${name}`],
    {
      timeoutMs: 10_000,
    },
  );
  if (result.code !== 0) return undefined;
  try {
    const record = JSON.parse(result.stdout) as {
      name?: unknown;
      value?: unknown;
    } | null;
    if (record?.name === name && typeof record.value === 'string')
      return record.value;
  } catch {
    // An unreadable response is no reading.
  }
  return undefined;
}

interface Options {
  home?: string;
  hook: WatchProbe | undefined;
  repo: string;
  now: Date;
  run: Runner;
  invoke: (
    hook: WatchProbe,
    args: string[],
  ) => { code: number; stdout: string };
  note: (line: string) => void;
}

export function fleetReadinessLines({
  home,
  hook,
  repo,
  now,
  run,
  invoke,
  note,
}: Options): string[] {
  if (!hook) {
    note('Fleet readiness probe not declared');
    return [];
  }
  const mode = variable(run, repo, 'FLEET_TRAIN_ROUTING');
  if (mode !== 'true' && mode !== 'overflow') return [];
  const readiness = variable(run, repo, 'FLEET_READY');
  if (readiness === undefined || !READINESS.test(readiness)) return [];

  try {
    const result = invoke(hook, [
      String(Math.floor(now.getTime() / 1000)),
      mode,
      readiness,
    ]);
    if (result.code === 0) {
      if (result.stdout === '') return [];
      if (result.stdout === `${INCIDENT}\n`) {
        const detail = home && fleetProgress(home, run);
        return [detail ? INCIDENT + ' ' + detail : INCIDENT];
      }
    }
  } catch (error) {
    note(opsHookFailure('Fleet readiness probe failed', error));
    return [];
  }
  note('Fleet readiness probe failed');
  return [];
}
