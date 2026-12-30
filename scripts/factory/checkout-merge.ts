import { jobLog } from './job-log.ts';
import { PRODUCT } from './project.ts';
import type { Runner } from './runner.ts';

interface Job {
  id?: number;
  conclusion?: string | null;
  steps?: { name?: string }[];
}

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
  // One bounded log per attempt. Prefer the job with an explicit checkout.
  const candidates = jobs.filter(
    (entry) =>
      entry.conclusion !== 'skipped' &&
      Number.isSafeInteger(entry.id) &&
      entry.id! > 0,
  );
  const job =
    candidates.find(hasCheckout) ??
    candidates.find((job) => job.steps === undefined);
  if (!job) return null;
  const log = jobLog(run, PRODUCT.repo, job.id!, 512 * 1024);
  if (log.code !== 0 && !log.truncated) return null;
  // spawnSync can return one extra chunk when it reports ENOBUFS.
  const prefix = Buffer.from(log.stdout)
    .subarray(0, 512 * 1024)
    .toString('utf8');
  return receipt.exec(prefix)?.[1] ?? null;
}
