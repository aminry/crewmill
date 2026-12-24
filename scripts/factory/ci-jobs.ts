// What the factory knows about the jobs of the product's ci.yml.
import { PRODUCT_CI } from './project.ts';
import type { Runner } from './runner.ts';

/**
 * The jobs that only report others (`product.ci.rollUps`). They run even when
 * a run is cancelled, and then fail for what was cancelled, so each is listed
 * with the names it reports. None when the project names none.
 */
export const ROLL_UPS: Readonly<Record<string, RegExp>> = Object.freeze(
  Object.fromEntries(PRODUCT_CI.rollUps),
);

export const isRollUp = (name: string) => Object.hasOwn(ROLL_UPS, name);

/**
 * Jobs whose end says nothing about the change: any `(advisory)` job, and the
 * project's own (`product.ci.noVerdictJobs`).
 */
export const isNoVerdict = (name: string) =>
  /\(advisory\)/i.test(name) ||
  PRODUCT_CI.noVerdictJobs.some((pattern) => pattern.test(name));

/** What Actions writes on a job it ends at its `timeout-minutes`. */
export const AT_LIMIT = 'The job has exceeded the maximum execution time of ';

/**
 * Whether a cancelled job can have been ended by its time limit: Actions ends
 * such a job as `cancelled`, like any other cancel (run 47259723242). A limit is
 * a minute or more, so a job that ran for less was not.
 */
export const mayHaveHitItsLimit = (
  started: string | null | undefined,
  completed: string | null | undefined,
) => Date.parse(completed ?? '') - Date.parse(started ?? '') >= 60_000;

/** Whether the job's check run says it hit its limit; null when unreadable. */
export function hitItsLimit(
  run: Runner,
  repo: string,
  job: number,
): boolean | null {
  const listed = run('gh', [
    'api',
    `repos/${repo}/check-runs/${job}/annotations?per_page=100`,
  ]);
  if (listed.code !== 0) return null;
  try {
    return (JSON.parse(listed.stdout) as { message?: string }[]).some((note) =>
      note.message?.startsWith(AT_LIMIT),
    );
  } catch {
    return null;
  }
}

/** What GitHub recorded of a job, as far as its runner goes. */
export interface JobRecord {
  status: string;
  steps: { name: string; status: string; conclusion: string | null }[];
}

/**
 * Whether a job ended because its runner went away (a host power loss, a
 * killed runner service): the job is complete while one of its steps never
 * finished. Only the runner reports steps, so a test cannot fake this, as it
 * could GitHub's "lost communication" annotation by printing it (G6).
 */
export function lostRunner(job: JobRecord): boolean {
  return (
    job.status === 'completed' &&
    job.steps.some(
      (step) => step.status !== 'completed' || step.conclusion === null,
    )
  );
}
