// The project's queue gate (project.yml `ops.queueGate`): lanes that otherwise
// run only in the merge queue run once on a head before it is queued, from the
// final G5 request on, and the factory asks for queue entry only when they
// passed. The project decides which lanes a change needs and runs them; the
// factory only asks, and reads back a state and run numbers, so no text of a
// pull request reaches a notice.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './lock.ts';
import type { Paths } from './log.ts';
import { opsHookFailure, runOpsHook } from './ops-hook.ts';
import { PRODUCT_DIR } from './project-bootstrap.ts';
import { OPS_HOOKS, PRODUCT, PRODUCT_CONFIG_COMMIT } from './project.ts';

export type QueueGateResult = {
  state: 'passed' | 'pending' | 'failed';
  /** The workflow runs that decided a failure. */
  runs: number[];
};

export type QueueGate = (
  number: number,
  head: string,
  branch: string,
  /** The head will not be queued any more: stop what runs for it. */
  stop?: boolean,
) => QueueGateResult;

/** `touch` this file in the factory home to queue without the gate. */
export const QUEUE_GATE_OFF = 'queue-gate.off';

const STATES = new Set(['passed', 'pending', 'failed']);
const MAX_RUNS = 20;
/** The hook runs inside the factory's tick: a hung one must not hold it long. */
const HOOK_TIMEOUT_MS = 90_000;

// Every failure is one of a few fixed texts: it reaches the lead's session, and
// what a hook writes can quote a pull request.
const INVALID_RESULT = 'the queue gate hook returned an invalid result';

export function parseQueueGate(stdout: string): QueueGateResult {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    // The parser's own message quotes the text.
    throw new Error(INVALID_RESULT);
  }
  const { state, runs } = (value ?? {}) as { state?: unknown; runs?: unknown };
  if (
    typeof state !== 'string' ||
    !STATES.has(state) ||
    !Array.isArray(runs) ||
    runs.length > MAX_RUNS ||
    !runs.every((run) => Number.isSafeInteger(run) && (run as number) > 0)
  )
    throw new Error(INVALID_RESULT);
  return { state: state as QueueGateResult['state'], runs: runs as number[] };
}

export const gateRunLinks = (runs: number[]) =>
  runs
    .map((run) => `https://github.com/${PRODUCT.repo}/actions/runs/${run}`)
    .join(' ');

/** The declared gate, or undefined for a project without one. */
export function projectQueueGate(
  paths: Paths,
  out: (line: string) => void,
): QueueGate | undefined {
  const hook = OPS_HOOKS.queueGate;
  if (!hook) return;
  return (number, head, branch, stop = false) => {
    // Off passes every head, and still stops what an earlier pass started.
    if (!stop && existsSync(join(paths.root, QUEUE_GATE_OFF))) {
      out(`#${number}: the queue gate is off (${QUEUE_GATE_OFF})`);
      return { state: 'passed', runs: [] };
    }
    const state = join(paths.root, 'queue-gate');
    mkdirSync(state, { recursive: true, mode: 0o700 });
    // One call at a time: the tick and `crewmill queue` share the state folder.
    return withLock(
      join(paths.root, 'queue-gate.lock'),
      () => {
        let result;
        try {
          result = runOpsHook(
            hook,
            { product: PRODUCT_DIR, productCommit: PRODUCT_CONFIG_COMMIT },
            [String(number), head, branch, state, ...(stop ? ['stop'] : [])],
            {
              timeoutMs: HOOK_TIMEOUT_MS,
              factoryHome: paths.root,
              captureStderr: true,
            },
          );
        } catch (error) {
          throw new Error(
            opsHookFailure('the queue gate hook could not start', error),
            { cause: error },
          );
        }
        if (result.code !== 0)
          throw new Error(
            `the queue gate hook failed: ${
              result.spawnError === 'ETIMEDOUT'
                ? `timed out after ${HOOK_TIMEOUT_MS / 1000} s`
                : `exit ${result.code}`
            }`,
          );
        return parseQueueGate(result.stdout);
      },
      { timeoutMs: HOOK_TIMEOUT_MS + 30_000 },
    );
  };
}
