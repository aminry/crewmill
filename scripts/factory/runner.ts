// How collectors run `gh`, `paseo`, `curl` and `ps`: one injectable function,
// so tests never touch the network or the real tools, and every run can count
// its calls (G5 change 2: each collect run logs how many it made).
import { spawnSync } from 'node:child_process';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Set when the command was ended by a signal, a timeout included. */
  signal?: string;
}

/** `timeoutMs` ends the command sooner or later than the default 90 seconds. */
export type Runner = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string },
) => RunResult;

export const realRunner: Runner = (command, args, options) => {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: options?.env,
    timeout: options?.timeoutMs ?? 90_000,
    // A staging run's log can be a few megabytes.
    maxBuffer: 64 * 1024 * 1024,
    stdio: [options?.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    input: options?.input,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.error ? String(result.error) : (result.stderr ?? ''),
    ...(result.signal ? { signal: result.signal } : {}),
  };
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
  if (result.code !== 0)
    throw new Error(
      `${command} ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim().split('\n')[0] ?? ''}`.slice(
        0,
        300,
      ),
    );
  return JSON.parse(result.stdout) as T;
}
