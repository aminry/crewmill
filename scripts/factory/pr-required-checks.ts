/**
 * A pull request head's result from the checks a project requires to land,
 * read from the head's check runs and commit statuses (issue 204). The check
 * notice reads it for a repository whose checks are not the Draft workflow or
 * Factory CI it otherwise reads: a project's own CI, as the starter project
 * file names it (`product.queueChecks`).
 */

/** A required check: its name, and the app whose check run alone counts, if any. */
export interface NamedCheck {
  name: string;
  /** Set: only this app's check runs count, as the factory merge job reads them. */
  app?: { id: number; slug: string };
  /**
   * A check the project's check request starts (`checks.request`): a skipped
   * run of it is a push's cheap run, which did not run it, so only a run that
   * was not skipped counts. A cancelled one still counts, and is told red when
   * nothing else runs, where `crewmill-task request-checks` passes over it:
   * the builder hears rather than waits for a run that may not come.
   */
  requested?: boolean;
}

export interface CheckRun {
  id: number;
  name?: string;
  head_sha?: string;
  status?: string;
  conclusion?: string | null;
  app?: { id?: number; slug?: string } | null;
}

interface CommitStatus {
  context?: string;
  state?: string;
}

type Api = <T>(path: string) => T;

/** One required check's state on the head. */
export type CheckState =
  | { state: 'missing' }
  | { state: 'pending' }
  | { state: 'success'; runId?: number }
  | { state: 'failed'; conclusion: string; runId?: number };

export interface RequiredChecksResult {
  result: 'green' | 'red';
  /** Each check that did not pass, with how it ended (`CI result (failure)`). */
  failed: string[];
  /** The required checks still running on the head, named in a red. */
  pending: string[];
  /** The check run a red links to, when one failed check is a check run. */
  runId?: number;
}

const validId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
/** A conclusion reaches a builder's notice only in GitHub's own shape. */
const ending = (value: string | null | undefined) =>
  value && /^[a-z_]{1,30}$/.test(value) ? value : 'unknown';

/**
 * The conclusions a red waits on while another required check still runs: a
 * cancelled check most often gave way to a newer run, which judges the head
 * again. A failure or a timeout is decisive for the head and told at once.
 */
const decisive = new Set(['failure', 'timed_out']);

/**
 * A check's state from its newest check run on the head (the highest id, as
 * the factory merge job reads it), or else, for a check no app is named for,
 * its commit status. Only a success passes: a skipped or neutral required
 * check is not one the merge job lands on.
 */
export function checkState(
  check: NamedCheck,
  runs: readonly CheckRun[],
  statuses: readonly CommitStatus[],
  head: string,
): CheckState {
  const latest = runs
    .filter(
      (run) =>
        validId(run.id) &&
        run.name === check.name &&
        run.head_sha === head &&
        (!check.requested || run.conclusion !== 'skipped') &&
        (check.app === undefined ||
          (run.app?.id === check.app.id && run.app.slug === check.app.slug)),
    )
    .sort((a, b) => b.id - a.id)[0];
  if (latest) {
    if (latest.status !== 'completed') return { state: 'pending' };
    return latest.conclusion === 'success'
      ? { state: 'success', runId: latest.id }
      : {
          state: 'failed',
          conclusion: ending(latest.conclusion),
          runId: latest.id,
        };
  }
  if (check.app !== undefined) return { state: 'missing' };
  const status = statuses.find(({ context }) => context === check.name);
  if (!status) return { state: 'missing' };
  if (status.state === 'success') return { state: 'success' };
  if (status.state === 'pending') return { state: 'pending' };
  return { state: 'failed', conclusion: ending(status.state) };
}

/**
 * The head's result from its required checks, or null while it has none:
 * green once every one passed, red once one failed (a cancelled one only when
 * no other still runs), and nothing while one is missing or running. `noRuns`
 * says the head has no run of any of them, as for a head GitHub runs no
 * workflow on because it conflicts with its base. The check runs are read one
 * check at a time, so a head with hundreds of jobs is still read whole; the
 * commit statuses only when a check no app is named for has no check run.
 */
export function requiredChecksResult(
  api: Api,
  checks: readonly NamedCheck[],
  head: string,
): { notice: RequiredChecksResult | null; noRuns: boolean } {
  const runsOf = (check: NamedCheck) => {
    const query = new URLSearchParams({
      check_name: check.name,
      filter: 'all',
      per_page: '100',
      ...(check.app === undefined ? {} : { app_id: String(check.app.id) }),
    });
    const { check_runs: runs, total_count: total } = api<{
      check_runs?: CheckRun[];
      total_count?: number;
    }>(`commits/${head}/check-runs?${query}`);
    if (!Array.isArray(runs))
      throw new Error(`the check runs of ${check.name} are not a list`);
    // The newest run is on the first page only when the page holds them all.
    if (total !== runs.length)
      throw new Error(
        `${check.name} has more check runs on the head than one page holds`,
      );
    return runs;
  };
  const runs = new Map(checks.map((check) => [check, runsOf(check)]));
  let statuses: CommitStatus[] | undefined;
  const statusesOf = () => {
    if (statuses) return statuses;
    const read = api<{ statuses?: CommitStatus[]; total_count?: number }>(
      `commits/${head}/status?per_page=100`,
    );
    if (!Array.isArray(read.statuses))
      throw new Error('the commit statuses are not a list');
    statuses = read.statuses;
    return statuses;
  };
  const states = checks.map((check) => {
    const own = runs.get(check)!;
    const needsStatus =
      check.app === undefined &&
      !own.some((run) => run.name === check.name && run.head_sha === head);
    return {
      check,
      ...checkState(check, own, needsStatus ? statusesOf() : [], head),
    };
  });
  const noRuns = states.every(({ state }) => state === 'missing');
  const pending = states
    .filter(({ state }) => state === 'pending')
    .map(({ check }) => check.name);
  const failed = states.flatMap((one) => (one.state === 'failed' ? [one] : []));
  if (failed.length) {
    if (pending.length && !failed.some((one) => decisive.has(one.conclusion)))
      return { notice: null, noRuns };
    return {
      notice: {
        result: 'red',
        failed: failed.map(
          ({ check, conclusion }) => `${check.name} (${conclusion})`,
        ),
        pending,
        runId: failed.find(({ runId }) => runId !== undefined)?.runId,
      },
      noRuns,
    };
  }
  if (checks.length && states.every(({ state }) => state === 'success'))
    return {
      notice: { result: 'green', failed: [], pending: [] },
      noRuns,
    };
  return { notice: null, noRuns };
}
