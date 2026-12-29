import { expect, test } from 'vitest';
import { jobLog } from '../job-log.ts';
import type { RunResult, Runner } from '../runner.ts';

// Issue 2704: a job log holds colour codes. gh 2.105.0 writes nothing unless it
// is given --allow-escape-sequences; 2.88.1 writes them and rejects the flag.
// Both messages are the ones those versions print.

const FLAG = '--allow-escape-sequences';
const PATH = 'repos/o/r/actions/jobs/7/logs';
const LOG = '\u001b[31m  x spec\u001b[0m';

const gh = (answer: (args: string[]) => Partial<RunResult>) => {
  const limits: (number | undefined)[] = [];
  const calls: string[][] = [];
  const run: Runner = (command, args, options) => {
    limits.push(options?.maxBuffer);
    calls.push([command, ...args]);
    return { code: 0, stdout: '', stderr: '', ...answer(args) };
  };
  return { run, calls, limits };
};

test('a gh that refuses escape codes is given the flag', () => {
  const { run, calls } = gh((args) =>
    args.includes(FLAG)
      ? { stdout: LOG }
      : { code: 1, stderr: 'the response contains terminal escape sequences' },
  );
  expect(jobLog(run, 'o/r', 7)).toMatchObject({ code: 0, stdout: LOG });
  expect(calls).toEqual([['gh', 'api', PATH, FLAG]]);
});

test('a gh that does not know the flag is asked again without it', () => {
  const { run, calls, limits } = gh((args) =>
    args.includes(FLAG)
      ? { code: 1, stderr: `unknown flag: ${FLAG}\n\nUsage:  gh api` }
      : { stdout: LOG },
  );
  expect(jobLog(run, 'o/r', 7, 512 * 1024)).toMatchObject({
    code: 0,
    stdout: LOG,
  });
  expect(limits).toEqual([512 * 1024, 512 * 1024]);
  expect(calls).toEqual([
    ['gh', 'api', PATH, FLAG],
    ['gh', 'api', PATH],
  ]);
});

test.each(['gh: Not Found (HTTP 404)', 'unknown flag: --something-else', ''])(
  'any other failure (%j) is the answer, asked once',
  (stderr) => {
    const { run, calls } = gh(() => ({ code: 1, stderr }));
    expect(jobLog(run, 'o/r', 7)).toMatchObject({ code: 1, stderr });
    expect(calls).toHaveLength(1);
  },
);
