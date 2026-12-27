// Project validation and setup can read the watch snapshot before a project is installed.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HealthState, RunRecord } from './main-health.ts';
import type { MainHealthSources } from './project-types.ts';

/**
 * A main push run or queue draft names a failing test for this long: a
 * failure that follows main fails again in later runs and drafts.
 */
export const SIGNAL_COUNT_MS = 24 * 3_600_000;
export const stateFile = (root: string) => join(root, 'main-health.json');
export const offFile = (root: string) => join(root, 'main-health.off');

export function readHealth(root: string): HealthState | null {
  try {
    const value = JSON.parse(
      readFileSync(stateFile(root), 'utf8'),
    ) as HealthState;
    return Array.isArray(value.records) && Array.isArray(value.reasons)
      ? value
      : null;
  } catch {
    return null;
  }
}

/** Oldest first; a dispatch's commit is main's head at its creation. */
export const byStart = (
  a: Pick<RunRecord, 'created' | 'id'>,
  b: Pick<RunRecord, 'created' | 'id'>,
) => Date.parse(a.created) - Date.parse(b.created) || a.id - b.id;

export function signalFloor(state: HealthState, now: Date) {
  const greenFull = state.records
    .filter(({ verdict }) => verdict === 'green')
    .map(({ created }) => Date.parse(created));
  return Math.max(now.getTime() - SIGNAL_COUNT_MS, ...greenFull);
}

/** The last conclusive evidence check per configured job, within the watch window. */
export function signalWarnings(
  root: string,
  now: Date,
  sources?: MainHealthSources,
): string[] {
  if (!sources || existsSync(offFile(root))) return [];
  const state = readHealth(root);
  if (!Array.isArray(state?.signals)) return [];
  const floor = signalFloor(state, now);
  const warnings: string[] = [];
  for (const source of ['push', 'queue'] as const) {
    const job = sources[source]?.evidenceJob;
    if (!job) continue;
    // The watch retains signals in start order.
    const latest = [...state.signals]
      .reverse()
      .find(
        (run) =>
          run.source === source &&
          (run.conclusion === 'failure' ||
            (source === 'queue' && run.conclusion === 'cancelled')) &&
          run.evidence?.job === job &&
          Date.parse(run.created) > floor,
      );
    if (!latest?.evidence || latest.evidence.result === 'logged') continue;
    const problem =
      latest.evidence.result === 'invalid list'
        ? 'logged a MAIN_SAFETY_SPECS list with no recognized tests'
        : latest.evidence.result === 'no marker'
          ? 'logged no valid MAIN_SAFETY_SPECS line'
          : 'was ' + latest.evidence.result;
    warnings.push(
      `mainHealth.sources.${source}.evidenceJob "${job}" ${problem} in run ${latest.id} (${latest.conclusion})`,
    );
  }
  return warnings;
}
