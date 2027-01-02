// How collectors run `gh`, `paseo`, `curl` and `ps`: one injectable function,
// so tests never touch the network or the real tools, and every run can count
// its calls (G5 change 2: each collect run logs how many it made).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { noteCommand, tickCommandMetricsEnabled } from './tick-metrics.ts';
import {
  ghWrites,
  installedGuard,
  publicTextRefusal,
  REFUSED,
} from './public-text.ts';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Set when the command was ended by a signal, a timeout included. */
  signal?: string;
  /** The stdout prefix is available even though the child exceeded maxBuffer. */
  truncated?: true;
}

/** How long a command may run unless it says otherwise. */
export const COMMAND_TIMEOUT = 90_000;

/**
 * `timeoutMs` ends the command sooner or later than the default 90 seconds.
 * `group` runs it in a process group of its own (run-group.ts) and kills the
 * whole group when it exits or times out, so nothing it started survives it.
 */
export type Runner = (
  command: string,
  args: string[],
  options?: {
    timeoutMs?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
    input?: string;
    group?: boolean;
    /** The folder it runs in; this process's own by default. */
    cwd?: string;
  },
) => RunResult;

const RUN_GROUP = fileURLToPath(new URL('./run-group.ts', import.meta.url));
/** How much longer than the group's own timeout the wrapper may take to end it. */
const GROUP_GRACE_MS = 30_000;
const GROUP_TIMED_OUT = / timed out after \d+ ms\n$/;

export const realRunner: Runner = (command, args, options) => {
  // Nothing the factory posts on its own, public, repository names a project.
  if (command === 'gh' && ghWrites(args)) {
    const refusal = publicTextRefusal(
      command,
      args,
      options?.input,
      installedGuard(),
      options?.env,
    );
    if (refusal) return { code: 1, stdout: '', stderr: `${REFUSED}${refusal}` };
  }
  const timeoutMs = options?.timeoutMs ?? COMMAND_TIMEOUT;
  if (options?.group) {
    const result = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        RUN_GROUP,
        String(timeoutMs),
        command,
        ...args,
      ],
      {
        encoding: 'utf8',
        env: options.env,
        cwd: options.cwd,
        timeout: timeoutMs + GROUP_GRACE_MS,
        maxBuffer: options?.maxBuffer ?? 64 * 1024 * 1024,
        stdio: [
          options.input === undefined ? 'ignore' : 'pipe',
          'pipe',
          'pipe',
        ],
        input: options.input,
      },
    );
    const response = {
      code: result.status ?? 1,
      stdout: result.stdout ?? '',
      stderr: result.error ? String(result.error) : (result.stderr ?? ''),
      // run-group.ts's own timeout, not a command that exits 124 itself.
      ...(result.status === 124 && GROUP_TIMED_OUT.test(result.stderr ?? '')
        ? { signal: 'SIGKILL' }
        : result.signal
          ? { signal: result.signal }
          : {}),
    };
    if (tickCommandMetricsEnabled() || !isMainThread)
      noteCommand(command, args, response);
    return response;
  }
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: options?.env,
    cwd: options?.cwd,
    timeout: timeoutMs,
    // A staging run's log can be a few megabytes.
    maxBuffer: options?.maxBuffer ?? 64 * 1024 * 1024,
    stdio: [options?.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    input: options?.input,
  });
  const response = {
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    ...(result.error &&
    'code' in result.error &&
    result.error.code === 'ENOBUFS'
      ? { truncated: true as const }
      : {}),
    stderr: result.error ? String(result.error) : (result.stderr ?? ''),
    ...(result.signal ? { signal: result.signal } : {}),
  };
  if (tickCommandMetricsEnabled() || !isMainThread)
    noteCommand(command, args, response);
  return response;
};

/** A runner that records each command it runs, for the call counts. */
export function counting(run: Runner) {
  const calls: string[] = [];
  const counted: Runner = (command, args, options) => {
    calls.push([command, ...args.slice(0, 2)].join(' '));
    return run(command, args, options);
  };
  return { run: counted, calls };
}

/** Run a command and parse its JSON output, or throw with its error. */
export function json<T>(run: Runner, command: string, args: string[]): T {
  const result = run(command, args);
  if (result.code !== 0) {
    // Shorten the request, not the child's reason: a long query once cut off
    // GitHub's whole answer (issue 75).
    const request = args.slice(0, 2).join(' ');
    const shown =
      request.length > 120 ? `${request.slice(0, 117)}...` : request;
    throw new Error(
      `${command} ${shown} failed: ${result.stderr.trim().split('\n')[0] ?? ''}`.slice(
        0,
        300,
      ),
    );
  }
  return JSON.parse(result.stdout) as T;
}
