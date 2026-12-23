// Whether a scheduled freeze holds merges to the base branch. The project's
// `merge-freeze` probe answers; only the time of the last yes is kept, so a
// green train waits its usual time again once the freeze lifts.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hookRecord, runWatchHook, type RunWatchHook } from './watch-hook.ts';

const seenFile = (root: string) => join(root, 'merge-freeze.json');

/** When the base was last seen frozen. A time after `now` is not believed. */
export function mergeFreezeSeen(root: string, now: Date): string | null {
  try {
    const at = hookRecord(readFileSync(seenFile(root), 'utf8'))?.at;
    return typeof at === 'string' && Date.parse(at) <= now.getTime()
      ? at
      : null;
  } catch {
    return null;
  }
}

/** Read the current freeze state without updating the green-train grace period. */
export function readMergeFreeze(
  root: string,
  now: Date,
  invoke: RunWatchHook = runWatchHook,
): boolean | null {
  const result = invoke('merge-freeze', [resolve(root), now.toISOString()]);
  const frozen =
    result?.code === 0 ? hookRecord(result.stdout)?.frozen : undefined;
  return typeof frozen === 'boolean' ? frozen : null;
}

/**
 * Ask the project and remember a yes. False when there is no usable answer or
 * it could not be recorded.
 */
export function recordMergeFreeze(
  root: string,
  now: Date,
  invoke: RunWatchHook = runWatchHook,
): boolean {
  const frozen = readMergeFreeze(root, now, invoke);
  if (frozen === null) return false;
  return !frozen || remember(seenFile(root), now);
}

/** Two watch runs can record at once, and neither may stop the other's run. */
function remember(file: string, now: Date): boolean {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ at: now.toISOString() })}\n`, {
      mode: 0o600,
    });
    renameSync(temp, file);
    return true;
  } catch {
    // The next tick asks again.
    rmSync(temp, { force: true });
    return false;
  }
}
