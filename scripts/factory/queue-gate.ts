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

export type QueueGateWaiting = 'capacity' | 'running' | 'fault';

export type QueueGateResult = {
  state: 'passed' | 'pending' | 'failed';
  /** The workflow runs that decided a failure. */
  runs: number[];
  /** Why a pending head is waiting, when the hook distinguishes it. */
  waiting?: QueueGateWaiting;
  /** Machine-readable fault code when waiting is `fault`. */
  reason?: string;
};

export type QueueGate = (
  number: number,
  head: string,
  branch: string,
  /** The head will not be queued any more: stop what runs for it. */
  stop: boolean,
  /** The pull request's base branch, the hook's last argument. */
  base: string,
) => QueueGateResult;

/** `touch` this file in the factory home to queue without the gate. */
export const QUEUE_GATE_OFF = 'queue-gate.off';

const STATES = new Set(['passed', 'pending', 'failed']);
const WAITING = new Set<QueueGateWaiting>(['capacity', 'running', 'fault']);
const FAULT_REASON = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_RUNS = 20;

export const isQueueGateFaultReason = (value: unknown): value is string =>
  typeof value === 'string' && FAULT_REASON.test(value);
/** The hook runs inside the factory's tick: a hung one must not hold it long. */
const HOOK_TIMEOUT_MS = 90_000;

// Every failure is one of a few fixed texts: it reaches the lead's session, and
// what a hook writes can quote a pull request.
const INVALID_RESULT = 'the queue gate hook returned an invalid result';

/** Characters at the end of the hook's stderr that are searched. */
const STDERR_SEARCHED = 16_384;
const MAX_STATUSES = 4;

/**
 * What the local log keeps of the hook's stderr: the HTTP statuses and quota
 * errors it reports, so a read of GitHub that fails says whether GitHub answered
 * 502, 403 or a quota error. Only these fixed words: what a hook writes can
 * quote a pull request, and its stderr reaches no notice (G6 on #228).
 */
export function stderrStatuses(stderr: string): string[] {
  const text = stderr.slice(-STDERR_SEARCHED);
  // In the order last seen, so the status that ended the call is kept.
  const said = new Set<string>();
  for (const [, code] of text.matchAll(
    /\bHTTP ([1-5][0-9]{2})\b|\brate limit\b/gi,
  )) {
    const word = code ? `HTTP ${code}` : 'rate limit';
    said.delete(word);
    said.add(word);
  }
  return [...said].slice(-MAX_STATUSES);
}

export function parseQueueGate(stdout: string): QueueGateResult {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    // The parser's own message quotes the text.
    throw new Error(INVALID_RESULT);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(INVALID_RESULT);
  const { state, runs, waiting, reason } = value as {
    state?: unknown;
    runs?: unknown;
    waiting?: unknown;
    reason?: unknown;
  };
  if (
    typeof state !== 'string' ||
    !STATES.has(state) ||
    !Array.isArray(runs) ||
    runs.length > MAX_RUNS ||
    !runs.every((run) => Number.isSafeInteger(run) && (run as number) > 0) ||
    (waiting !== undefined &&
      (state !== 'pending' ||
        typeof waiting !== 'string' ||
        !WAITING.has(waiting as QueueGateWaiting))) ||
    (reason !== undefined &&
      (state !== 'pending' ||
        waiting !== 'fault' ||
        !isQueueGateFaultReason(reason)))
  )
    throw new Error(INVALID_RESULT);
  return {
    state: state as QueueGateResult['state'],
    runs: runs as number[],
    ...(waiting !== undefined ? { waiting: waiting as QueueGateWaiting } : {}),
    ...(reason !== undefined ? { reason: reason as string } : {}),
  };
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
  return (number, head, branch, stop, base) => {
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
            [
              String(number),
              head,
              branch,
              state,
              ...(stop ? ['stop'] : []),
              base,
            ],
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
        const said = stderrStatuses(result.stderr ?? '');
        if (said.length)
          out(`#${number}: the queue gate hook reported ${said.join(', ')}`);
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
