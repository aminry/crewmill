import { readFileSync } from 'node:fs';
import {
  issueCommentsRest,
  openPullsRest,
  rateProblem,
} from './collectors/github.ts';
import { draftConflictPaths } from './pr-conflict-paths.ts';
import { FACTORY, FACTORY_CI, PRODUCT, ownerOf } from './project.ts';
import { reviewsOnHead } from './review-facts.ts';
import { carryNote, g6Required } from './review-gates-owed.ts';
import {
  pendingFinalReviews,
  type ReviewActivity,
  type Reviewer,
} from './review-request.ts';
import { json, type Runner } from './runner.ts';
import { writePrivate } from './seat-state.ts';
import { handoffRefs } from './task-runner.ts';
import { fixedIssueLines } from '../train/fixed-issues.ts';

const SHA = /^[0-9a-f]{40}(?![\s\S])/;
const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
const failures = new Set([
  'action_required',
  'cancelled',
  'failure',
  'startup_failure',
  'stale',
  'timed_out',
]);

const draftCheck = 'Draft checks';
const draftWorkflow = 'draft-checks.yml';
const REVIEW_RECHECK_MS = 10 * 60_000;
const RETRY_START_MS = 5 * 60_000;
const productJobs = [
  draftCheck,
  'Draft inputs',
  'Draft unit tests',
  'Draft bundles',
  'Factory contract / Factory contract tests',
  'Draft criterion coverage',
  'Pre-queue checks',
];
const factoryJobs = [
  'Typecheck, lint and tests',
  ...FACTORY.requiredChecks.map((check) => check.name),
];

const repositories = [
  {
    repo: PRODUCT.repo,
    workflow: draftWorkflow,
    label: draftCheck,
    requiredJobs: [draftCheck],
    jobs: productJobs,
    queueBranch: PRODUCT.mergeQueue.branchPrefix,
  },
  {
    repo: FACTORY.repo,
    workflow: FACTORY_CI,
    label: 'Factory CI',
    requiredJobs: factoryJobs,
    jobs: factoryJobs,
  },
];

interface WorkflowRun {
  id: number;
  path?: string;
  created_at?: string;
  run_attempt: number;
  event: string;
  head_sha: string;
  head_branch: string;
  head_repository?: { full_name: string } | null;
  pull_requests?: { number: number }[];
  status: string;
  conclusion: string | null;
}

interface Job {
  name: string;
  status: string;
  conclusion: string | null;
  steps?: { name: string; conclusion: string | null }[];
}

interface LatestPull {
  number: number;
  state: string;
  draft: boolean;
  mergeable?: boolean | null;
  updated_at?: string;
  body: string | null;
  title?: string;
  labels?: { name: string }[];
  base?: {
    ref: string;
    sha: string;
    repo?: { full_name: string } | null;
  };
  head: {
    sha: string;
    ref: string;
    repo?: { full_name: string } | null;
  };
}

function conflictsWithDefaultBranch(pull: LatestPull) {
  return (
    pull.draft === true &&
    pull.mergeable === false &&
    pull.base?.ref === PRODUCT.base &&
    pull.base.repo?.full_name === PRODUCT.repo
  );
}

type Result = 'green' | 'red';
interface Delivery {
  head: string;
  owner: string;
  result?: Result;
  reviewWake?: boolean;
  reviewCheckedAt?: number;
  conflictHeads?: string[];
  retry?: {
    runId: number;
    waitUntil: number;
    attempt?: number;
    cancelNoticePending?: boolean;
  };
}

interface Notice {
  runId: number;
  attempt: number;
  slotRefusal: boolean;
  result: Result;
  failedJobs: string[];
}

interface Deps {
  run: Runner;
  stateFile: string;
  owners: ReadonlySet<string>;
  sleepers?: ReadonlyMap<string, { role: string; issue: string | null }>;
  reviews?: () => readonly ReviewActivity[];
  notify: (
    owner: string,
    message: string,
    reload?: boolean,
  ) => boolean | 'absent';
  out: (line: string) => void;
  conflictPaths?: typeof draftConflictPaths;
}

function readDeliveries(file: string): Record<string, Delivery> {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, Delivery>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return {};
  }
}

type Api = <T>(path: string) => T;
type Repository = (typeof repositories)[number];

function isDraftSlotRefusal(jobs: Job[]) {
  const failed = jobs.filter(
    (job) => !['success', 'skipped'].includes(job.conclusion ?? ''),
  );
  const job = failed[0];
  if (
    failed.length !== 1 ||
    job?.conclusion !== 'failure' ||
    !productJobs.includes(job.name)
  )
    return false;
  const stopped = job.steps?.filter(
    (step) => !['success', 'skipped'].includes(step.conclusion ?? ''),
  );
  return (
    stopped?.length === 1 &&
    stopped[0]?.name === 'Require a draft slot' &&
    stopped[0].conclusion === 'failure'
  );
}

/** The retry can spend runner time only when the PR kept the protected base's workflow. */
function sameWorkflow(api: Api, workflow: string, head: string, base: string) {
  const blob = (ref: string) =>
    api<{ sha?: string; type?: string }>(
      `contents/.github/workflows/${workflow}?ref=${ref}`,
    );
  try {
    const source = blob(base);
    const candidate = blob(head);
    return (
      source.type === 'file' &&
      candidate.type === 'file' &&
      typeof source.sha === 'string' &&
      SHA.test(source.sha) &&
      candidate.sha === source.sha
    );
  } catch {
    return false;
  }
}

function pullWorkflowRuns(
  api: Api,
  config: Repository,
  pull: { number: number; headRefOid: string; headRefName: string },
  sharedBranch: boolean,
  perPage: number,
) {
  const query = new URLSearchParams({
    event: 'pull_request',
    branch: pull.headRefName,
    head_sha: pull.headRefOid,
    per_page: String(perPage),
  });
  const { workflow_runs: runs, total_count: total } = api<{
    workflow_runs: WorkflowRun[];
    total_count?: number;
  }>(`actions/workflows/${config.workflow}/runs?${query}`);
  return {
    complete: total === runs.length,
    noRuns: total === 0 && runs.length === 0,
    runs: runs
      .filter(
        (run) =>
          validId(run.id) &&
          validId(run.run_attempt) &&
          run.event === 'pull_request' &&
          run.head_sha === pull.headRefOid &&
          run.head_branch === pull.headRefName &&
          run.head_repository?.full_name === config.repo &&
          (run.pull_requests?.length
            ? run.pull_requests.some(({ number }) => number === pull.number)
            : !sharedBranch),
      )
      .sort((a, b) => b.id - a.id),
  };
}

function cancelledOnly(
  config: Repository,
  { complete, runs }: ReturnType<typeof pullWorkflowRuns>,
  notice: Notice,
) {
  if (!complete || notice.result !== 'red') return false;
  const latest = runs.find((run) => run.conclusion !== 'skipped');
  return (
    latest?.id === notice.runId &&
    latest.run_attempt === notice.attempt &&
    latest.path === `.github/workflows/${config.workflow}` &&
    latest.conclusion === 'cancelled' &&
    runs.every(
      (run) =>
        run.status === 'completed' &&
        (run.conclusion === 'cancelled' || run.conclusion === 'skipped'),
    )
  );
}

function checkResult(
  api: Api,
  config: Repository,
  runs: WorkflowRun[],
  previous?: Result,
): Notice | null {
  for (const run of runs) {
    if (run.status !== 'completed') return null;
    const result =
      run.conclusion === 'success'
        ? 'green'
        : failures.has(run.conclusion ?? '')
          ? 'red'
          : null;
    if (!result) continue;
    if (result === previous) return null;

    const { jobs, total_count: count } = api<{
      jobs: Job[];
      total_count: number;
    }>(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    if (jobs.length !== count || jobs.some((job) => job.status !== 'completed'))
      return null;
    const hasRequiredJobs = config.requiredJobs.every((name) =>
      jobs.some((job) => job.name === name && job.conclusion === 'success'),
    );
    if (result === 'green' && !hasRequiredJobs) continue;
    const failedJobs = config.jobs.filter((name) =>
      jobs.some(
        (job) => job.name === name && failures.has(job.conclusion ?? ''),
      ),
    );
    return {
      runId: run.id,
      attempt: run.run_attempt,
      result,
      failedJobs,
      slotRefusal:
        config.repo === PRODUCT.repo &&
        run.path === `.github/workflows/${draftWorkflow}` &&
        run.conclusion === 'failure' &&
        run.run_attempt === 1 &&
        isDraftSlotRefusal(jobs),
    };
  }
  return null;
}

/** Require every admission job from the same PR-specific workflow and head. */
export function greenPreQueueChecksSince(
  run: Runner,
  pull: { number: number; headRefOid: string; headRefName: string },
  sharedBranch: boolean,
): number | null {
  const product = {
    ...repositories[0]!,
    requiredJobs: [draftCheck, 'Draft criterion coverage', 'Pre-queue checks'],
  };
  const api: Api = (path) =>
    json(run, 'gh', ['api', `repos/${product.repo}/${path}`]);
  // A later body edit or label change can create another run on the same
  // head. Do not move the manual command cutoff past that earlier run.
  const { runs, complete } = pullWorkflowRuns(
    api,
    product,
    pull,
    sharedBranch,
    100,
  );
  if (!complete || checkResult(api, product, runs)?.result !== 'green')
    return null;
  const start = Math.min(
    ...runs.map((run) => Date.parse(run.created_at ?? '')),
  );
  return Number.isFinite(start) ? start : null;
}

/**
 * A marker wins. For an unmarked PR the branch must name a sleeping builder's
 * active claim. The shared factory repo also needs a reference to this product.
 */
function checkOwner(
  deps: Deps,
  repo: string,
  branch: string,
  pull: { body: string | null; title?: string },
) {
  const marked = ownerOf(pull.body);
  if (marked) return marked;
  const body = pull.body ?? '';
  const landing = FACTORY.landing;
  const productName = PRODUCT.repo.split('/')[1]!.toLowerCase();
  for (const [owner, { role, issue }] of deps.sleepers ?? []) {
    if (!issue) continue;
    const stem = `${role}/issue-${issue}`;
    if (branch !== stem && !branch.startsWith(`${stem}-`)) continue;
    if (
      repo === PRODUCT.repo ||
      handoffRefs(body, PRODUCT.repo).includes(issue) ||
      (landing?.issueRepo === PRODUCT.repo &&
        fixedIssueLines(body, landing.fixLine).includes(Number(issue))) ||
      pull.title?.toLowerCase().includes(`(${productName}#${issue})`)
    )
      return owner;
  }
  return null;
}

function reviewOwed(
  read: Runner,
  repo: string,
  pull: LatestPull,
  head: string,
  requests: readonly ReviewActivity[],
): Reviewer[] {
  const number = pull.number;
  const pending = pendingFinalReviews(requests, repo, number, head);
  const requested = (reviewer: Reviewer) => pending.has(reviewer);
  if (requested('g5') && requested('g6')) return [];

  const factory = repo === FACTORY.repo;
  const verdicts = reviewsOnHead(
    number,
    head,
    factory ? FACTORY.reviewerLogin : PRODUCT.owner,
    issueCommentsRest(read, number, repo),
  );
  const missing = (reviewer: Reviewer) =>
    !requested(reviewer) &&
    !verdicts.some((verdict) => verdict.reviewer.toLowerCase() === reviewer);
  const owed: Reviewer[] = missing('g5') ? ['g5'] : [];
  if (!missing('g6')) return owed;
  return g6Required(read, repo, pull, head) ? [...owed, 'g6'] : owed;
}

/** The scheduled watcher calls this under its lock. Persist each successful send. */
export function prCheckNotices(deps: Deps): boolean {
  if (deps.owners.size === 0) return true;
  const read: Runner = (command, args) =>
    deps.run(command, args, { timeoutMs: 15_000 });
  const limited = rateProblem(read);
  if (limited) {
    deps.out(`pr-check-notices: ${limited}`);
    return true;
  }
  const deliveries = readDeliveries(deps.stateFile);
  const save = () => writePrivate(deps.stateFile, JSON.stringify(deliveries));
  let ok = true;
  for (const config of repositories) {
    const api: Api = (path) =>
      json(read, 'gh', ['api', `repos/${config.repo}/${path}`]);
    try {
      const pulls = openPullsRest(read, config.repo);
      const open = new Set(
        pulls.map((pull) => `${config.repo}#${pull.number}`),
      );
      let pruned = false;
      for (const key of Object.keys(deliveries)) {
        if (key.startsWith(`${config.repo}#`) && !open.has(key)) {
          delete deliveries[key];
          pruned = true;
        }
      }
      if (pruned) save();

      const branchCounts = new Map<string, number>();
      for (const pull of pulls) {
        if (!pull.foreignHead)
          branchCounts.set(
            pull.headRefName,
            (branchCounts.get(pull.headRefName) ?? 0) + 1,
          );
      }
      for (const pull of pulls) {
        const owner = checkOwner(deps, config.repo, pull.headRefName, pull);
        const head = pull.headRefOid;
        if (
          !owner ||
          !SESSION.test(owner) ||
          !deps.owners.has(owner) ||
          pull.foreignHead ||
          !validId(pull.number) ||
          !SHA.test(head) ||
          (config.queueBranch &&
            pull.headRefName.startsWith(config.queueBranch))
        )
          continue;
        const subject = `${config.repo}#${pull.number}`;
        const delivered = deliveries[subject];
        const previous =
          delivered?.head === head && delivered.owner === owner
            ? delivered.result
            : undefined;
        const priorHead = delivered?.head === head ? delivered : undefined;
        const retry = priorHead?.retry;
        const priorOwner = priorHead?.owner === owner ? priorHead : undefined;
        const asleep = deps.sleepers?.has(owner) === true;
        const reviewRequests = deps.reviews;
        const check = {
          head,
          owner,
          result: previous,
          conflictHeads: delivered?.conflictHeads,
          retry,
          reviewWake: priorOwner?.reviewWake,
          reviewCheckedAt: priorOwner?.reviewCheckedAt,
        };
        const remember = (patch: Partial<Delivery>) => {
          deliveries[subject] = { ...check, ...patch };
          save();
        };
        const checkReviews =
          asleep &&
          !check.reviewWake &&
          !(
            config.repo === FACTORY.repo &&
            pull.labels.some(({ name }) => name === FACTORY.holdLabel)
          ) &&
          reviewRequests !== undefined &&
          pull.baseRefName ===
            (config.repo === FACTORY.repo ? FACTORY.base : PRODUCT.base) &&
          Date.now() - (check.reviewCheckedAt ?? 0) >= REVIEW_RECHECK_MS;
        if (previous === 'green' && !asleep && !retry?.cancelNoticePending)
          continue;

        try {
          const sharedBranch = (branchCounts.get(pull.headRefName) ?? 0) > 1;
          const workflowRuns = pullWorkflowRuns(
            api,
            config,
            pull,
            sharedBranch,
            10,
          );
          const notice = checkResult(
            api,
            config,
            workflowRuns.runs,
            checkReviews && previous === 'green' ? undefined : previous,
          );
          const conflictHeads = delivered?.conflictHeads;
          const checkConflict =
            config.repo === PRODUCT.repo &&
            pull.isDraft &&
            pull.baseRefName === PRODUCT.base &&
            workflowRuns.noRuns &&
            !conflictHeads?.includes(head);
          if (!notice && !checkConflict && !retry?.cancelNoticePending)
            continue;
          // The workflow query is for the observed SHA. Re-read the PR before
          // sending, since a push, closure, or owner change may have intervened.
          const readPull = () => api<LatestPull>(`pulls/${pull.number}`);
          const matches = (latest: LatestPull) =>
            latest.number === pull.number &&
            latest.state === 'open' &&
            latest.head?.sha === head &&
            latest.head.ref === pull.headRefName &&
            latest.head.repo?.full_name === config.repo &&
            checkOwner(deps, config.repo, latest.head.ref, latest) === owner;
          const latest = readPull();
          if (!matches(latest)) continue;

          const reportCancellationRetry = (
            request: NonNullable<Delivery['retry']>,
          ) => {
            if (!validId(request.runId)) return false;
            const sent = deps.notify(
              owner,
              `The factory reran cancelled ${config.label} for ${subject} at ${head}. https://github.com/${config.repo}/actions/runs/${request.runId}`,
              asleep ? true : undefined,
            );
            if (sent === true) {
              request.cancelNoticePending = false;
              remember({ retry: request });
            } else if (sent === false) {
              ok = false;
              deps.out(`pr-check-notices: ${subject}: delivery failed`);
            }
            return sent === true;
          };
          if (retry?.cancelNoticePending && !reportCancellationRetry(retry))
            continue;
          if (
            notice &&
            retry?.runId === notice.runId &&
            notice.attempt === (retry.attempt ?? 1) &&
            Date.now() < retry.waitUntil
          )
            continue;

          const base = latest.base;
          if (checkReviews && notice?.result === 'green') {
            if (
              !base ||
              base.ref !== pull.baseRefName ||
              base.repo?.full_name !== config.repo
            )
              continue;
            const owed = reviewOwed(
              read,
              config.repo,
              latest,
              head,
              reviewRequests(),
            );
            // Review metadata comes from separate endpoints. Verify the same
            // PR, head, base and owner again before waking a builder.
            const fresh = readPull();
            if (
              !matches(fresh) ||
              fresh.updated_at !== latest.updated_at ||
              fresh.base?.ref !== base.ref ||
              fresh.base.repo?.full_name !== config.repo ||
              (config.repo === FACTORY.repo &&
                fresh.labels?.some(({ name }) => name === FACTORY.holdLabel))
            )
              continue;
            if (owed.length > 0) {
              const reviewers = owed
                .map((role) => role.toUpperCase())
                .join(' and ');
              const carry = carryNote(
                read,
                config.repo,
                pull.number,
                head,
                pull.labels.map(({ name }) => name),
              );
              const sent = deps.notify(
                owner,
                `${subject}: CI is green on ${head}; request ${reviewers} now if verification is complete and those approvals are still needed: run \`crewmill review '${subject}' --checklist\`, record the self-check in the body, then \`crewmill review '${subject}' --head ${head}\`, which asks every gate still owed.${carry} https://github.com/${config.repo}/actions/runs/${notice.runId}`,
                true,
              );
              if (sent === true) {
                remember({ result: 'green', reviewWake: true });
              } else if (sent === false) {
                ok = false;
                deps.out(`pr-check-notices: ${subject}: delivery failed`);
              }
              continue;
            }
            check.reviewCheckedAt = Date.now();
            remember({});
            if (previous === 'green') continue;
          }
          if (!notice) {
            if (!checkConflict || !conflictsWithDefaultBranch(latest)) continue;
            // The PR payload can retain an older base SHA after the target moves.
            const readBaseTip = () =>
              api<{ object?: { sha?: string } }>(
                `git/ref/heads/${PRODUCT.base.split('/').map(encodeURIComponent).join('/')}`,
              ).object?.sha;
            const baseSha = readBaseTip();
            if (typeof baseSha !== 'string' || !SHA.test(baseSha)) continue;
            const files = (deps.conflictPaths ?? draftConflictPaths)(
              deps.run,
              pull.number,
              baseSha,
              head,
            );
            const fresh = readPull();
            if (
              !matches(fresh) ||
              !conflictsWithDefaultBranch(fresh) ||
              readBaseTip() !== baseSha
            )
              continue;
            const paths = files.length
              ? ` Conflicting files include ${files.join(', ')}.`
              : ' Could not list the conflicting files.';
            const sent = deps.notify(
              owner,
              `pr-conflict for ${subject} at ${head}. GitHub has no Draft checks run for this head because it conflicts with ${PRODUCT.base}.${paths} Merge ${PRODUCT.base}, resolve the conflicts, and push. If the conflicts touch bundle caps or shard weights, re-measure the affected values before pushing.`,
            );
            if (sent === true) {
              remember({ conflictHeads: [...(conflictHeads ?? []), head] });
            } else if (sent === false) {
              ok = false;
              deps.out(`pr-check-notices: ${subject}: delivery failed`);
            }
            continue;
          }

          let retried = retry;
          const retryCancelled =
            !retry && cancelledOnly(config, workflowRuns, notice);
          const retrySlot =
            !retry && notice.slotRefusal && latest.draft === true;
          const defaultBase =
            config.repo === PRODUCT.repo ? PRODUCT.base : FACTORY.base;
          if (
            (retryCancelled || retrySlot) &&
            base?.ref === defaultBase &&
            base.repo?.full_name === config.repo &&
            SHA.test(base.sha) &&
            sameWorkflow(api, config.workflow, head, base.sha)
          ) {
            if (
              retryCancelled &&
              !cancelledOnly(
                config,
                pullWorkflowRuns(api, config, pull, sharedBranch, 10),
                notice,
              )
            )
              continue;
            const fresh = readPull();
            if (
              !matches(fresh) ||
              (retrySlot && fresh.draft !== true) ||
              fresh.base?.sha !== base.sha ||
              fresh.base.ref !== base.ref ||
              fresh.base.repo?.full_name !== config.repo
            )
              continue;
            // Record first: an ambiguous GitHub reply must not spend a second
            // retry on this head. The next pass still reports the result.
            retried = {
              runId: notice.runId,
              attempt: notice.attempt,
              waitUntil: Date.now() + RETRY_START_MS,
            };
            remember({ result: undefined, retry: retried });
            const endpoint = retrySlot ? 'rerun-failed-jobs' : 'rerun';
            const rerun = read('gh', [
              'api',
              `repos/${config.repo}/actions/runs/${notice.runId}/${endpoint}`,
              '--method',
              'POST',
            ]);
            if (rerun.code === 0) {
              if (retryCancelled) {
                retried.cancelNoticePending = true;
                save();
                reportCancellationRetry(retried);
              }
              deps.out(
                `pr-check-notices: ${subject}: retried ${retrySlot ? 'draft-slot refusal' : 'cancelled workflow'} in run ${notice.runId}`,
              );
              continue;
            }
            retried.waitUntil = 0;
            save();
          }

          const jobs = notice.failedJobs.length
            ? ` Failed in ${notice.failedJobs.join(' and ')}.`
            : '';
          const carry = carryNote(
            read,
            config.repo,
            pull.number,
            head,
            pull.labels.map(({ name }) => name),
          );
          const sent = deps.notify(
            owner,
            `${config.label} ${notice.result} for ${subject} at ${head}.${jobs}${carry} https://github.com/${config.repo}/actions/runs/${notice.runId}`,
            notice.result === 'red' && asleep ? true : undefined,
          );
          if (sent === true) {
            remember({ result: notice.result, retry: retried });
          } else if (sent === false) {
            ok = false;
            deps.out(`pr-check-notices: ${subject}: delivery failed`);
          }
        } catch {
          ok = false;
          deps.out(
            `pr-check-notices: ${subject}: could not verify and report checks`,
          );
        }
      }
    } catch {
      ok = false;
      deps.out(
        `pr-check-notices: ${config.repo}: could not list open pull requests`,
      );
    }
  }
  return ok;
}
