// `crewmill jobs list [--json]`: the factory's job table (platform/jobs.ts),
// for a person or, as JSON, for a project's contract tests.
import { jobsList, PREFIX_PLACEHOLDER } from './platform/jobs.ts';

const USAGE = 'usage: crewmill jobs list [--json]\n';

export function jobsCommand(
  args: readonly string[],
  out: (text: string) => void = (text) => process.stdout.write(text),
  err: (text: string) => void = (text) => process.stderr.write(text),
): number {
  const [verb, ...flags] = args;
  if (
    verb !== 'list' ||
    flags.some((flag) => flag !== '--json') ||
    flags.length > 1
  ) {
    err(USAGE);
    return 2;
  }
  const list = jobsList();
  if (flags.length) {
    out(`${JSON.stringify(list, null, 2)}\n`);
    return 0;
  }
  const lines = list.jobs.map((job) =>
    [
      job.label,
      job.category,
      [job.installer, ...job.install].join(' '),
      job.product ? 'names the product checkout' : 'no product checkout',
      ...(job.runtime ? [`${job.runtime} runtime only`] : []),
      ...(job.setup ? [] : ['not installed by crewmill setup']),
    ].join('  '),
  );
  for (const hook of list.hooks)
    lines.push(
      `${[hook.installer, ...hook.install].join(' ')}  the project's ${hook.hook} hook installs its job`,
    );
  out(
    `${lines.join('\n')}\n${PREFIX_PLACEHOLDER} is the installation's job prefix; each installer removes its jobs with the arguments in --json's "remove".\n`,
  );
  return 0;
}
