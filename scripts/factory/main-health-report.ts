// The project's own reader of a full run's per-test report (`ops.fullRunReport`,
// issue 40). Main health runs it with the run ID before it falls back to the
// run's Actions artifact (main-health-github.ts), so a report the project keeps
// in its own storage is read even when the artifact upload failed.
import { OpsHookRefusal, runOpsHook, type OpsCheckout } from './ops-hook.ts';
import type { OpsHook } from './project-types.ts';

/** One read: the reader's standard output, or why there is none. */
export type ReaderAnswer = { text: string } | { reason: string };

/** A full run's report reader, bound to one tick. */
export type ReportReader = (runId: number) => ReaderAnswer;

/** One reader run's limit. */
export const READER_TIMEOUT_MS = 20_000;
/**
 * All reader runs of one tick. The routed watch runs its declared probes (60 s
 * a pass) and then main health in one process every 2 minutes, so this keeps
 * a slow store from pushing the tick far past that; a late tick is delayed,
 * since launchd does not overlap runs.
 */
export const READER_TICK_MS = 40_000;
/** The same limit as the artifact's file. */
export const MAX_READER_BYTES = 2_000_000;

type Run = typeof runOpsHook;

/**
 * A reader of the declared hook for one tick. It runs the hook from the
 * reviewed product checkout with the installation's environment and the run
 * ID as its only argument, and gives up on the rest of the tick once one run
 * timed out or the tick's time is spent. The reasons are fixed words: the
 * hook's own output is never repeated.
 */
export function fullRunReader(
  hook: OpsHook,
  checkout: OpsCheckout,
  {
    env = process.env,
    factoryHome,
    run = runOpsHook,
    clock = Date.now,
  }: {
    env?: NodeJS.ProcessEnv;
    factoryHome?: string;
    run?: Run;
    clock?: () => number;
  } = {},
): ReportReader {
  let spent = 0;
  let stopped: string | undefined;
  return (runId) => {
    if (!Number.isSafeInteger(runId) || runId <= 0)
      return { reason: 'not run for an invalid run ID' };
    if (stopped) return { reason: stopped };
    const left = READER_TICK_MS - spent;
    if (left <= 0) {
      stopped = 'not run: the tick reader time is spent';
      return { reason: stopped };
    }
    const timeoutMs = Math.min(READER_TIMEOUT_MS, left);
    const began = clock();
    let result: ReturnType<Run>;
    try {
      result = run(hook, checkout, [String(runId)], {
        env,
        timeoutMs,
        captureStderr: true,
        ...(factoryHome ? { factoryHome } : {}),
      });
    } catch (error) {
      return {
        reason:
          error instanceof OpsHookRefusal
            ? `refused (${error.reason})`
            : 'could not start',
      };
    } finally {
      spent += Math.max(0, clock() - began);
    }
    if (result.spawnError === 'ETIMEDOUT') {
      // Cut short by what was left of the tick, the hook was not slow.
      if (timeoutMs < READER_TIMEOUT_MS) {
        stopped = 'not run: the tick reader time is spent';
        return { reason: 'stopped: the tick reader time is spent' };
      }
      stopped = 'not run: it timed out earlier this tick';
      return { reason: 'timed out' };
    }
    if (result.spawnError === 'ENOBUFS') return { reason: 'output too large' };
    if (result.spawnError) return { reason: 'could not start' };
    if (result.signal) return { reason: 'stopped by a signal' };
    if (result.code !== 0) return { reason: `exited ${result.code}` };
    if (Buffer.byteLength(result.stdout) > MAX_READER_BYTES)
      return { reason: 'output too large' };
    return { text: result.stdout };
  };
}
