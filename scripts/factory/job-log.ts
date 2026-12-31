// One job's log from GitHub. A log holds colour codes, which gh 2.105.0 does not
// write unless it is given ALLOW_ESCAPES (it exits 1 with nothing). An older gh
// writes them and rejects the flag, so only that refusal is asked again.
import type { Runner, RunResult } from './runner.ts';

const ALLOW_ESCAPES = '--allow-escape-sequences';

/** The log is only to be parsed, never printed: it is untrusted text. */
export function jobLog(
  run: Runner,
  repository: string,
  id: number,
  maxBuffer?: number,
  timeoutMs?: number,
): RunResult {
  const path = `repos/${repository}/actions/jobs/${id}/logs`;
  const options =
    maxBuffer === undefined && timeoutMs === undefined
      ? undefined
      : {
          ...(maxBuffer === undefined ? {} : { maxBuffer }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        };
  const answer = run('gh', ['api', path, ALLOW_ESCAPES], options);
  const refused =
    answer.code !== 0 &&
    answer.stderr.includes(`unknown flag: ${ALLOW_ESCAPES}`);
  return refused ? run('gh', ['api', path], options) : answer;
}
