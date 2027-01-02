import { jobLog } from './job-log.ts';
import { PRODUCT } from './project.ts';
import type { Runner } from './runner.ts';

interface Job {
  id?: number;
  conclusion?: string | null;
  steps?: { name?: string }[];
}

/** At most this many job logs are read per attempt in search of a test merge receipt. */
export const MAX_CHECKOUT_LOGS = 5;

// The Actions run's head_sha is the branch tip. Its linked pull's base
// moves even on historical runs. Read the checkout receipt instead.
export const hasCheckout = (entry: Job) =>
  entry.steps?.some((step) => /checkout|check out/i.test(step.name ?? ''));

export function checkedOutMerge(run: Runner, number: number, jobs: Job[]) {
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const receipt = new RegExp(
    `^\\S+Z +\\* \\[new (?:ref|branch)\\] +([a-f0-9]{40}) -> pull/${number}/merge\\s*$`,
    'm',
  );
  // Bounded logs per attempt. Prefer jobs with an explicit checkout step,
  // then fall back to jobs whose steps were omitted.
  const candidates = jobs.filter(
    (entry) =>
      entry.conclusion !== 'skipped' &&
      Number.isSafeInteger(entry.id) &&
      entry.id! > 0,
  );
  const ordered = [
    ...candidates.filter(hasCheckout),
    ...candidates.filter((job) => job.steps === undefined),
  ];
  for (const job of ordered.slice(0, MAX_CHECKOUT_LOGS)) {
    const log = jobLog(run, PRODUCT.repo, job.id!, 512 * 1024);
    if (log.code !== 0 && !log.truncated) continue;
    // spawnSync can return one extra chunk when it reports ENOBUFS.
    const prefix = Buffer.from(log.stdout)
      .subarray(0, 512 * 1024)
      .toString('utf8');
    const match = receipt.exec(prefix)?.[1];
    if (match) return match;
  }
  return null;
}
