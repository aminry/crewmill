import { rerunPath } from './rerun.ts';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  issueCommentsRest,
  openPullsRest,
  liveBaseTips,
  baseRefPath,
  rateProblem,
} from './github-reads.ts';
import {
  FLEET_WATCHDOG_STATE,
  pendingFleetWatchdogRuns,
} from './fleet-watchdog.ts';
import {
  isRollUp,
  AT_LIMIT,
  lostRunner,
  mayHaveHitItsLimit,
} from './ci-jobs.ts';
import { errorLines } from './check-signature.ts';
import { observeFailure, maintainFaults } from './shared-checks.ts';
import { draftConflictPaths } from './pr-conflict-paths.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { readTierCache } from './review-tier-cache.ts';
import {
  sizeNotices,
  validSize,
  type SizeReceipts,
  type SizeSettings,
} from './pull-size.ts';
import type { CheckRequestSettings } from './project-types.ts';
import {
  PROJECT_CONFIG,
  REVIEW_POLICY,
  CHECK_REQUEST,
  FACTORY,
  FACTORY_CI,
  PRODUCT,
  PROJECT,
  isLandingBase,
  namesTeam,
  ownerOf,
  ownerProjectOf,
  sharedRepository,
} from './project.ts';
import { reviewsOnHead } from './review-facts.ts';
import { carryNote, requiredGates } from './review-gates-owed.ts';
import {
  pendingFinalReviews,
  type ReviewActivity,
  type Reviewer,
} from './review-request.ts';
import { json, type Runner } from './runner.ts';
import { secretIn } from './schema.ts';
import { writePrivate } from './seat-state.ts';
import { handoffRefs } from './task-runner.ts';
import { fixedIssueLines } from '../train/fixed-issues.ts';
import { ownerRecovery } from './pr-owner-recovery.ts';
import {
  CONTRACT_NOTICES,
  contractNotices,
  type Contracts,
} from './contract-notices.ts';
import type { SubjectState } from './fold.ts';
import type { Paths } from './log.ts';
import { requiredChecksResult, type NamedCheck } from './pr-required-checks.ts';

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
/**
 * The run conclusions that report a failure while a newer run of the head is
 * still pending (issue 73). A cancelled run most often gave way to that newer
 * run (a concurrency group with cancel-in-progress), so it waits for it.
 */
const failedOnItsOwn = new Set(['failure', 'timed_out']);

const draftCheck = 'Draft checks';
const draftInputs = 'Draft inputs';
const draftCoveragePreflight = 'Draft criterion preflight';
const draftUnitTests = 'Draft unit tests';
const draftBundles = 'Draft bundles';
const draftCoverage = 'Draft criterion coverage';
const preQueueCheck = 'Pre-queue checks';
const downloadDraftInputs = 'Download the draft inputs';
const slotGuards = ['Require a draft slot', 'Require a secret slot'];
/** The project's Draft workflow file, whose jobs this pass reports. */
export const draftWorkflow = 'draft-checks.yml';
const REVIEW_RECHECK_MS = 10 * 60_000;
/** The ticks in a row a pull request's check fails before the lead is told. */
export const FAILED_TICKS = 3;
/** At most this many failing subjects are named in one message to the lead. */
const MAX_TOLD = 10;
/** The repositories whose open pull requests could not be listed, beside the deliveries. */
export const LISTING_FAILURES = 'pr-check-listing-failures.json';

interface ListingFailure {
  failedTicks: number;
  failureTold?: boolean;
}

function readListingFailures(file: string): Record<string, ListingFailure> {
  try {
    const read: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return read && typeof read === 'object' && !Array.isArray(read)
      ? (read as Record<string, ListingFailure>)
      : {};
  } catch {
    return {};
  }
}
const RETRY_START_MS = 5 * 60_000;
const factoryContractJob = 'Factory contract / Factory contract tests';
const productJobs = [
  draftCheck,
  draftInputs,
  draftCoveragePreflight,
  draftUnitTests,
  draftBundles,
  factoryContractJob,
  draftCoverage,
  preQueueCheck,
];
// The jobs of Factory CI (.github/workflows/ci.yml) its green needs: the tests
// and the gate job after them. The factory's other required checks can come
// from another of its workflows (the public-text check runs in its own), so a
// Factory CI run must pass each one it lists, and one it does not list is
// another workflow's to report (issue 75).
const factoryCiGate = 'Factory CI result';
const factoryRequiredJobs = ['Typecheck, lint and tests', factoryCiGate];
const factoryListedChecks = FACTORY.requiredChecks
  .map((check) => check.name)
  .filter((name) => !factoryRequiredJobs.includes(name));
const factoryLinuxSetup = 'Setup on Linux';
const factoryJobs = [
  'Typecheck, lint and tests',
  factoryLinuxSetup,
  ...FACTORY.requiredChecks.map((check) => check.name),
];
const repositories = [
  {
    repo: PRODUCT.repo,
    workflow: draftWorkflow,
    label: draftCheck,
    requiredJobs: [draftCheck],
    listedJobs: [] as string[],
    jobs: productJobs,
    isQueueDraft: (branch: string) => productQueueEngine().isDraft({ branch }),
  },
  {
    repo: FACTORY.repo,
    workflow: FACTORY_CI,
    label: 'Factory CI',
    requiredJobs: factoryRequiredJobs,
    listedJobs: factoryListedChecks,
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
  run_id?: number;
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  steps?: { name: string; status?: string; conclusion: string | null }[];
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

function conflictsWithBase(pull: LatestPull, repo: string, base: string) {
  return (
    pull.draft === true &&
    pull.mergeable === false &&
    !pull.labels?.some(({ name }) => name === FACTORY.holdLabel) &&
    pull.base?.ref === base &&
    pull.base.repo?.full_name === repo
  );
}

type Result = 'green' | 'red';
interface EvidenceRead {
  id: number;
  name: string;
  runStart?: string;
  failures: number;
}
interface Delivery {
  // Deferred probes are independent of the owner's delivered verdict.
  evidence?: EvidenceRead;
  examinedJob?: number;

  sizeReceipts?: SizeReceipts;
  head: string;
  owner: string;
  result?: Result;
  reviewWake?: boolean;
  reviewCheckedAt?: number;
  conflictHeads?: string[];
  /**
   * The finished runs of this head (`<run id>/<attempt>`) that are green but
   * for the requested checks they list, so their jobs are not read again.
   */
  unrequested?: string[];
  /** Newest light attempt for which we asked the owner to request checks again. */
  unfinished?: string;
  /** Last workflow verdict, scoped to this owner and head. Old files only stored result. */
  workflow?: {
    runId: number;
    attempt: number;
    early?: boolean;
    failedJobs: string[];
    pending: string[];
  };
  /** Cache even an empty annotation while delivery is retried. */
  diagnostic?: { key: string; line: string };
  retry?: {
    runId: number;
    waitUntil: number;
    attempt?: number;
    cancelNoticePending?: boolean;
  };
  /** The ticks in a row on which this pull request's check failed. */
  failedTicks?: number;
  /** Whether the lead was told of the current streak of failed ticks. */
  failureTold?: boolean;
}

interface Notice {
  early?: boolean;
  runId: number;
  attempt: number;
  slotRefusal: boolean;
  result: Result;
  failedJobs: string[];
  /** The attempt's jobs at the time of the read, never saved. */
  jobs: Job[];
  /** A newer run of the head that has not finished, named in a red notice. */
  pendingRun?: number;
  /** The required checks still running on the head, named in a red notice. */
  pendingChecks?: string[];
  /** The run, check or checks page the notice links to. */
  link: string;
}

interface Deps {
  /** Read green heads after delivery only if this pass found Draft checks. */
  budgetRulings?: () => boolean;
  run: Runner;
  paths?: Paths;
  stateFile: string;
  sizeSetting?: SizeSettings;
  owners: ReadonlySet<string>;
  sleepers?: ReadonlyMap<string, { role: string; issue: string | null }>;
  reviews?: () => readonly ReviewActivity[];
  collected?: (
    number: number,
  ) => Pick<SubjectState, 'sha' | 'fields'> | undefined;
  notify: (
    owner: string,
    message: string,
    reload?: boolean,
  ) => boolean | 'absent';
  out: (line: string) => void;
  conflictPaths?: typeof draftConflictPaths;
  /** The project's `checks.request`, or null for none (default: project.yml). */
  checkRequest?: CheckRequestSettings | null;
  /** Tell the lead; true once the message was delivered. */
  notifyLead?: (message: string) => boolean;
  /**
   * The installation's contract results for the factory's pull requests
   * (contract-notices.ts), or null while the contract runs are off here.
   */
  contracts?: Contracts | null;
}

function readDeliveries(file: string): Record<string, Delivery> {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, Delivery>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return {};
  }
}

export type Api = <T>(path: string) => T;
type Repository = (typeof repositories)[number];

const incomplete = ({ conclusion }: { conclusion?: string | null }) =>
  !['success', 'skipped'].includes(conclusion ?? '');

/**
 * The job failed at the required step, with at most the allowed dependent
 * failure steps and no other non-success, non-skipped step.
 */
function failedOnlyAt(
  job: Job,
  required: string,
  allowedFollowups: readonly string[] = [],
) {
  const stopped = job.steps?.filter(incomplete);
  return (
    job.conclusion === 'failure' &&
    stopped !== undefined &&
    stopped.length > 0 &&
    stopped.some((step) => step.name === required) &&
    stopped.every(
      (step) =>
        step.conclusion === 'failure' &&
        (step.name === required || allowedFollowups.includes(step.name)),
    )
  );
}

/**
 * Whether a failed job only followed the refused one, so the rerun of the
 * failed jobs judges it again (issues 283, 296).
 * - The Mergify lane runs Pre-queue checks after a failed job, and it stops at
 *   the step that reads the needed results; anywhere else it failed on its own.
 * - After a refused Draft inputs, Draft checks, Draft bundles and Draft unit
 *   tests still run on !cancelled() without the draft-inputs artifact, so each
 *   fails at Download the draft inputs; Draft unit tests also runs its test
 *   step on !cancelled(), which fails reading the missing inputs before any
 *   test runs.
 * - Draft criterion coverage runs after Draft criterion preflight, Draft unit
 *   tests and Draft inputs and, without unit-test reports, can fail at Check
 *   acceptance criteria.
 */
function followedRefusal(job: Job, refused: Job) {
  if (job.name === preQueueCheck)
    return failedOnlyAt(job, 'Require the checks of this run');
  if (refused.name === draftInputs) {
    if (job.name === draftCheck || job.name === draftBundles)
      return failedOnlyAt(job, downloadDraftInputs);
    if (job.name === draftUnitTests)
      return failedOnlyAt(job, downloadDraftInputs, [
        'Test the changes and the linked criteria',
      ]);
  }
  return (
    job.name === draftCoverage &&
    (refused.name === draftUnitTests ||
      refused.name === draftInputs ||
      refused.name === draftCoveragePreflight) &&
    failedOnlyAt(job, 'Check acceptance criteria')
  );
}

/** One draft job was refused a slot, and every other failure only followed it. */
function isDraftSlotRefusal(jobs: Job[]) {
  const failed = jobs.filter(incomplete);
  // A called workflow's job ("caller / callee"), such as the factory contract
  // tests, runs code that `sameWorkflow` does not compare, so its step names
  // do not count as a refusal.
  const refused = failed.filter(
    (job) =>
      productJobs.includes(job.name) &&
      !job.name.includes(' / ') &&
      slotGuards.some((guard) => failedOnlyAt(job, guard)),
  );
  const [only] = refused;
  return (
    refused.length === 1 &&
    only !== undefined &&
    failed.every((job) => job === only || followedRefusal(job, only))
  );
}

/** The retry can spend runner time only when the PR kept the protected base's workflow. */
export function sameWorkflow(
  api: Api,
  workflow: string,
  head: string,
  base: string,
) {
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

/**
 * A check request whose runs a watched workflow holds (issue 34): the
 * requested checks, which a run of that workflow listing one of them must
 * also pass to be green, and whether the request dispatches this workflow, so
 * its dispatch runs of the head count beside its pull request runs.
 */
interface Requested {
  alsoRequired?: readonly string[];
  checks: readonly string[];
  dispatched: boolean;
}

/** The check request that applies to a watched workflow, if any. */
function requestedOn(
  config: Repository,
  settings: CheckRequestSettings | null,
): Requested | undefined {
  if (config.repo !== PRODUCT.repo || config.workflow !== draftWorkflow)
    return undefined;
  if (!settings?.checks.length) return undefined;
  return {
    checks: settings.checks,
    alsoRequired: settings.alsoRequired,
    dispatched:
      settings.kind === 'dispatch' &&
      basename(settings.workflow ?? '') === config.workflow,
  };
}

/**
 * Whether a job of a run stands for a requested check: it has the check's
 * name, or it is the caller of a called workflow (`caller / callee`). A
 * skipped job also stands for the checks its matrix would have expanded to,
 * since GitHub lists it once, unexpanded: under its bare name for the default
 * `name (values)` checks, or under its name template, whose `${{ ... }}`
 * parts match any text, possibly none. Either form may be the caller of a
 * called workflow, so each also matches the part of the check before a
 * ` / `.
 */
function standsFor(job: Job, check: string) {
  const { name } = job;
  const skipped = job.conclusion === 'skipped';
  const parts = skipped ? name.split(/\$\{\{.*?\}\}/) : [];
  const stands = (text: string) =>
    name === text ||
    (skipped &&
      ((text.startsWith(`${name} (`) && text.endsWith(')')) ||
        (parts.length > 1 && fillsTemplate(parts, text))));
  if (stands(check)) return true;
  for (
    let at = check.indexOf(' / ');
    at >= 0;
    at = check.indexOf(' / ', at + 1)
  )
    if (stands(check.slice(0, at))) return true;
  return false;
}

/**
 * Whether text is a name template's literal parts with any text, possibly
 * none, in place of each expression between them, matched left to right in
 * linear time: the job name comes from the pull request's own workflow, so no
 * pattern is built from it.
 */
function fillsTemplate(parts: readonly string[], text: string) {
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  if (!text.startsWith(first)) return false;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = text.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

/**
 * Whether a run's jobs passed each requested check they list. A run that
 * lists none of them leaves the requested checks to another workflow. A
 * push's cheap run lists them as skipped jobs (`standsFor`).
 */
function requestedPassed(jobs: readonly Job[], checks: readonly string[]) {
  return checks.every((check) => {
    if (!jobs.some((job) => standsFor(job, check))) return true;
    const named = jobs.filter(({ name }) => name === check);
    return (
      named.length > 0 && named.every((job) => job.conclusion === 'success')
    );
  });
}

function pullWorkflowRuns(
  api: Api,
  config: Repository,
  pull: { number: number; headRefOid: string; headRefName: string },
  sharedBranch: boolean,
  perPage: number,
  dispatched = false,
) {
  const read = (event: 'pull_request' | 'workflow_dispatch') => {
    const query = new URLSearchParams({
      event,
      branch: pull.headRefName,
      head_sha: pull.headRefOid,
      per_page: String(perPage),
    });
    const { workflow_runs: runs, total_count: total } = api<{
      workflow_runs: WorkflowRun[];
      total_count?: number;
    }>(`actions/workflows/${config.workflow}/runs?${query}`);
    return { runs, complete: total === runs.length, none: total === 0 };
  };
  const pulls = read('pull_request');
  const dispatches = dispatched ? read('workflow_dispatch') : undefined;
  return {
    complete: pulls.complete && (dispatches?.complete ?? true),
    noRuns: pulls.none && pulls.runs.length === 0,
    runs: [...pulls.runs, ...(dispatches?.runs ?? [])]
      .filter(
        (run) =>
          validId(run.id) &&
          validId(run.run_attempt) &&
          run.head_sha === pull.headRefOid &&
          run.head_branch === pull.headRefName &&
          run.head_repository?.full_name === config.repo &&
          (run.event === 'pull_request'
            ? run.pull_requests?.length
              ? run.pull_requests.some(({ number }) => number === pull.number)
              : !sharedBranch
            : // A dispatch run checks the branch head itself, not a merge
              // with one pull request's base, so it counts for each pull
              // request of the branch.
              dispatched && run.event === 'workflow_dispatch'),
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

/** GitHub's own notes on a job a person, the API or a concurrency group cancelled. */
const CANCELLED_BY = [
  'The run was canceled by ',
  'Canceling since a higher priority',
];
/** At most this many long cancelled jobs have their annotations read. */
const LIMIT_READS = 5;

/**
 * Why a cancelled run is not one GitHub ended, or null when it is: a cancelled
 * job lost its runner (a step never finished, which only the runner reports),
 * or a long cancelled job carries GitHub's failure-level time-limit note and
 * no job carries GitHub's note of a person's, the API's or a concurrency
 * group's cancel. A step can print an annotation, so the time-limit note alone
 * is not trusted; GitHub's cancel note cannot be removed by the run. Every
 * factory and builder command runs with the owner's login, so "canceled by"
 * names the owner for a builder's deliberate cancel too. A builder's cancel of
 * a head waiting on a baseline refresh was rerun within minutes and took Draft
 * runners from a saturated lane (2026-12-22). Anything
 * unreadable gives no rerun.
 */
function cancelledByGitHub(
  read: Runner,
  repo: string,
  jobs: readonly Job[],
): string | null {
  const cancelled = jobs.filter((job) => job.conclusion === 'cancelled');
  if (
    cancelled.some(
      (job) =>
        Array.isArray(job.steps) &&
        lostRunner({
          status: job.status,
          steps: job.steps.map((step) => ({
            name: step.name,
            status: step.status ?? 'completed',
            conclusion: step.conclusion,
          })),
        }),
    )
  )
    return null;
  const long = cancelled.filter(
    (job) =>
      validId(job.id ?? 0) &&
      mayHaveHitItsLimit(job.started_at, job.completed_at),
  );
  if (!long.length) return 'it was cancelled by a person or the API';
  if (long.length > LIMIT_READS)
    return `more than ${LIMIT_READS} long jobs were cancelled`;
  let atLimit = false;
  for (const job of long) {
    const listed = read('gh', [
      'api',
      `repos/${repo}/check-runs/${job.id}/annotations?per_page=100`,
    ]);
    let notes: unknown;
    try {
      notes = listed.code === 0 ? JSON.parse(listed.stdout) : null;
    } catch {
      notes = null;
    }
    if (!Array.isArray(notes) || notes.length >= 100)
      return 'its job annotations could not be read whole';
    for (const note of notes as {
      message?: unknown;
      annotation_level?: unknown;
    }[]) {
      const message = typeof note?.message === 'string' ? note.message : '';
      if (CANCELLED_BY.some((start) => message.startsWith(start)))
        return 'it was cancelled by a person or the API';
      if (note.annotation_level === 'failure' && message.startsWith(AT_LIMIT))
        atLimit = true;
    }
  }
  return atLimit ? null : 'it was cancelled by a person or the API';
}

/** Only a finished failure can decide a run early. Ignore cancellations and
 * judge slot refusals on the finished jobs, since pending jobs have no result.
 */
function runningFailure(
  api: Api,
  config: Repository,
  run: WorkflowRun,
  request?: Requested,
): Notice | null {
  const { jobs, total_count: count } = api<{
    jobs: Job[];
    total_count: number;
  }>(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (jobs.length !== count) return null;
  const finished = jobs.filter((job) => job.status === 'completed');
  if (
    config.repo === PRODUCT.repo &&
    run.run_attempt === 1 &&
    run.path === `.github/workflows/${draftWorkflow}` &&
    isDraftSlotRefusal(finished)
  )
    return null;

  const failed = finished.find(
    ({ name, conclusion }) =>
      failedOnItsOwn.has(conclusion ?? '') &&
      (config.requiredJobs.includes(name) ||
        request?.checks.includes(name) ||
        request?.alsoRequired?.includes(name) ||
        (config.repo === PRODUCT.repo && PRODUCT.queueChecks.includes(name)) ||
        (config.repo === FACTORY.repo && name === factoryLinuxSetup)),
  );
  if (!failed) return null;
  const link = `https://github.com/${config.repo}/actions/runs/${run.id}`;
  return {
    early: true,
    runId: run.id,
    attempt: run.run_attempt,
    result: 'red',
    failedJobs: [failed.name],
    jobs,
    slotRefusal: false,
    link: failed.id && validId(failed.id) ? `${link}/job/${failed.id}` : link,
  };
}

// A light success alone can precede the requested run. Ask again only
// when every other run was skipped or cancelled and nothing is pending.
function unfinishedRequest(runs: WorkflowRun[], unrequested: Set<string>) {
  let light: string | undefined;
  let cancelled = false;
  for (const run of runs) {
    if (run.status !== 'completed') return;
    if (run.conclusion === 'skipped') continue;
    if (run.conclusion === 'cancelled') {
      if (!light) return;
      cancelled = true;
      continue;
    }
    const key = `${run.id}/${run.run_attempt}`;
    if (!unrequested.has(key)) return;
    light ??= key;
  }
  return cancelled ? light : undefined;
}

/**
 * The newest decisive result of a head's runs, newest first. Under a check
 * request, a run green but for the requested checks it lists is passed over
 * (a push's cheap run, whose gate passed with the heavy jobs skipped), and
 * its `<run id>/<attempt>` is added to `unrequested`, which also spares a
 * second read of its jobs. The requested run must be among the runs read
 * (the newest 10 of each event on the head): behind 10 newer cheap runs, as
 * from many label or body edits, the head reads not green, a stall rather
 * than a false green.
 *
 * A run that has not finished holds every older green, but not an older run
 * that failed on its own (issue 73): that failure is decisive for the exact
 * head and is reported at once, naming the newest pending run, whose green is
 * then reported too since it differs from the red told. A newer non-skipped
 * run supersedes a cancellation even after it finishes. A draft-slot refusal
 * waits while the newer run is pending. A pending run still gets its own
 * retry decision before delivery.
 */
function checkResult(
  api: Api,
  config: Repository,
  runs: WorkflowRun[],
  previous?: Result,
  pendingCancels?: ReadonlySet<number>,
  request?: Requested & { unrequested: Set<string> },
  last?: Delivery['workflow'],
  reportRunning = false,
  admission?: { refresh?: RefreshRun; probe?: RefreshRun },
): Notice | null {
  // The listing is scoped to one workflow and head, newest first. Only
  // retire a stored red when this listing proves its exact attempt was
  // cancelled and replaced. A missing run or a rerun keeps the boundary.
  const newest = runs.find((run) => run.conclusion !== 'skipped');
  const superseded = (run: WorkflowRun) =>
    run.conclusion === 'cancelled' &&
    newest !== undefined &&
    newest.id > run.id;
  const recoverGreen =
    previous === 'red' &&
    last &&
    !last.early &&
    runs.some(
      (run) =>
        run.id === last.runId &&
        run.run_attempt === last.attempt &&
        superseded(run),
    );
  let pending: WorkflowRun | undefined;
  for (const run of runs) {
    if (superseded(run) || run.conclusion === 'skipped') continue;
    // Recovery can expose an older green only. Never report an older red.
    if (
      last &&
      run.id < last.runId &&
      (!recoverGreen || run.conclusion !== 'success')
    )
      return null;
    const key = `${run.id}/${run.run_attempt}`;
    if (previous && run.id === last?.runId && run.run_attempt <= last.attempt)
      return null;
    if (run.status !== 'completed') {
      if (
        reportRunning &&
        run.status === 'in_progress' &&
        run.conclusion === null &&
        previous !== 'red' &&
        !last?.pending.includes(key) &&
        !pendingCancels?.has(run.id)
      ) {
        const early = runningFailure(api, config, run, request);
        if (early) return { ...early, pendingRun: pending?.id };
      }
      pending ??= run;
      continue;
    }
    if (pendingCancels?.has(run.id)) return null;
    const result =
      run.conclusion === 'success'
        ? 'green'
        : failures.has(run.conclusion ?? '')
          ? 'red'
          : null;
    if (!result) continue;
    if (pending && result === 'red' && !failedOnItsOwn.has(run.conclusion!))
      continue;
    if (result === 'green' && request?.unrequested.has(key)) continue;
    // Only a check request needs the jobs to tell a held green from a push
    // run's cheap one, which the walk passes over.
    if (result === 'green' && pending && !request) return null;
    if (result === 'green' && previous === 'green' && (!request || !last))
      return null;

    const { jobs, total_count: count } = api<{
      jobs: Job[];
      total_count: number;
    }>(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    if (jobs.length !== count || jobs.some((job) => job.status !== 'completed'))
      return null;
    const hasRequiredJobs =
      config.requiredJobs.every((name) =>
        jobs.some((job) => job.name === name && job.conclusion === 'success'),
      ) &&
      config.listedJobs.every((name) =>
        jobs.every((job) => job.name !== name || job.conclusion === 'success'),
      );
    // Remember only the latest refresh. Keep walking for a full pass on
    // this exact head before allowing any explicitly skipped work to count.
    if (admission && request && run === newest && result === 'green') {
      if (reusableRefresh(jobs, config.requiredJobs, request.checks))
        admission.refresh = { runId: run.id, attempt: run.run_attempt, jobs };
      else if (
        !admissionPassed(jobs, config.requiredJobs, request.checks) &&
        preQueuePassedCleanly(jobs)
      )
        admission.probe = { runId: run.id, attempt: run.run_attempt, jobs };
    }
    if (
      admission &&
      result === 'green' &&
      jobs.some((job) => failures.has(job.conclusion ?? ''))
    )
      return null;
    if (result === 'green' && !hasRequiredJobs) continue;
    if (
      result === 'green' &&
      request &&
      !(admission
        ? admissionPassed(jobs, config.requiredJobs, request.checks)
        : requestedPassed(jobs, request.checks))
    ) {
      request.unrequested.add(key);
      continue;
    }
    if (result === 'green' && pending) return null;
    const slotRefusal =
      config.repo === PRODUCT.repo &&
      run.path === `.github/workflows/${draftWorkflow}` &&
      run.conclusion === 'failure' &&
      run.run_attempt === 1 &&
      isDraftSlotRefusal(jobs);
    if (slotRefusal && pending) continue;
    // Preserve the ordinary gate summary. The separate evidence probe
    // below inspects the requested jobs directly, including custom names.
    const named = config.jobs.filter((name) =>
      jobs.some(
        (job) => job.name === name && failures.has(job.conclusion ?? ''),
      ),
    );
    // Keep a gate when it is the only evidence or its own step failed.
    const causes = named.filter((name) => {
      if (config.repo === FACTORY.repo) return name !== factoryCiGate;
      if (name !== preQueueCheck) return !isRollUp(name);
      return jobs.some(
        (job) =>
          job.name === name &&
          failures.has(job.conclusion ?? '') &&
          !failedOnlyAt(job, 'Require the checks of this run'),
      );
    });
    const failedJobs = causes.length ? causes : named;
    return {
      runId: run.id,
      attempt: run.run_attempt,
      result,
      failedJobs,
      jobs,
      slotRefusal,
      pendingRun: pending?.id,
      link: `https://github.com/${config.repo}/actions/runs/${run.id}`,
    };
  }
  return null;
}

/**
 * The checks a watched repository's heads are read by in place of its
 * workflow's runs (issue 204), or null for its workflow's. The factory's
 * repository runs Factory CI only where its required checks name Factory CI's
 * gate: a project whose file leaves out the `factory` block lands its pull
 * requests in its own repository on its own CI (`product.queueChecks`), so
 * those checks, from the app the merge job reads them from, are read, with
 * the checks its check request starts.
 */
function checksInPlace(
  config: Repository,
  settings: CheckRequestSettings | null,
): NamedCheck[] | null {
  if (config.repo !== FACTORY.repo || config.workflow !== FACTORY_CI)
    return null;
  if (FACTORY.requiredChecks.some(({ name }) => name === factoryCiGate))
    return null;
  return withRequested(
    FACTORY.requiredChecks.map(({ name, app }) => ({
      name,
      app: { id: app.id, slug: app.slug },
    })),
    settings?.checks,
  );
}

/**
 * The checks read in place of a workflow's runs, with those a check request
 * starts marked as requested (a required one keeps its app) and the rest
 * added: under a request, a green is the head's only once the requested
 * checks ran and passed on it, as on the Draft workflow.
 */
function withRequested(
  checks: readonly NamedCheck[],
  asked: readonly string[] = [],
): NamedCheck[] {
  const names = new Set(asked);
  const known = new Set(checks.map(({ name }) => name));
  return [
    ...checks.map((check) =>
      names.has(check.name) ? { ...check, requested: true } : check,
    ),
    ...[...names]
      .filter((name) => !known.has(name))
      .map((name) => ({ name, requested: true })),
  ];
}

/**
 * The checks the project requires to land (`product.queueChecks`), read in
 * place of a Draft workflow the project's repository does not have, with the
 * checks its check request starts.
 */
function queueChecks(requested?: Requested): NamedCheck[] {
  if (!PRODUCT.queueChecks.length)
    throw new Error(
      `${PRODUCT.repo} has no ${draftWorkflow} workflow and product.queueChecks names no check to read in its place`,
    );
  return withRequested(
    PRODUCT.queueChecks.map((name) => ({ name })),
    requested?.checks,
  );
}

const notFound = (error: unknown) =>
  error instanceof Error && /\(HTTP 404\)/.test(error.message);

/**
 * A head's runs of the watched workflow, or the checks read in their place:
 * those `checksInPlace` names, or the project's required checks once GitHub
 * answers that the project's repository has no Draft workflow.
 */
function headRuns(
  api: Api,
  config: Repository,
  pull: { number: number; headRefOid: string; headRefName: string },
  sharedBranch: boolean,
  inPlace: NamedCheck[] | null,
  requested?: Requested,
):
  | { runs: ReturnType<typeof pullWorkflowRuns>; checks?: undefined }
  | { runs?: undefined; checks: NamedCheck[] } {
  if (inPlace) return { checks: inPlace };
  try {
    return {
      runs: pullWorkflowRuns(
        api,
        config,
        pull,
        sharedBranch,
        10,
        requested?.dispatched,
      ),
    };
  } catch (error) {
    if (
      config.repo !== PRODUCT.repo ||
      config.workflow !== draftWorkflow ||
      !notFound(error)
    )
      throw error;
    return { checks: queueChecks(requested) };
  }
}

/** The label of a notice from the checks read in place of a workflow. */
const requiredChecksLabel = 'Required checks';

/**
 * The notice of a head read by its required checks, or null when it has no
 * result or the result is the one told: as a workflow's run, a red links the
 * failed check's run and a green the pull request's checks.
 */
function checksNotice(
  api: Api,
  config: Repository,
  pull: { number: number; headRefOid: string },
  checks: readonly NamedCheck[],
  previous?: Result,
): { notice: Notice | null; noRuns: boolean } {
  const { notice, noRuns } = requiredChecksResult(api, checks, pull.headRefOid);
  if (!notice || notice.result === previous) return { notice: null, noRuns };
  return {
    noRuns,
    notice: {
      runId: notice.runId ?? 0,
      attempt: 1,
      slotRefusal: false,
      result: notice.result,
      failedJobs: notice.failed,
      jobs: [],
      pendingChecks: notice.pending.length ? notice.pending : undefined,
      link:
        notice.runId === undefined
          ? `https://github.com/${config.repo}/pull/${pull.number}/checks`
          : `https://github.com/${config.repo}/runs/${notice.runId}`,
    },
  };
}

// Here every job requested by the label must be present in this attempt.
// Other consumers of requestedPassed allow a separate workflow to supply it.
function admissionPassed(
  jobs: readonly Job[],
  required: readonly string[],
  requested: readonly string[],
) {
  return (
    requestedPassed(jobs, requested) &&
    [...required, ...requested].every((name) => {
      const matches = jobs.filter((job) => job.name === name);
      return (
        matches.length > 0 &&
        matches.every(
          (job) => job.status === 'completed' && job.conclusion === 'success',
        )
      );
    })
  );
}

interface RefreshRun {
  runId: number;
  attempt: number;
  jobs: Job[];
}

function expressionLiterals(expression: string): string[] {
  const literals: string[] = [];
  for (let i = 0; i < expression.length; i++) {
    if (expression[i] !== "'") continue;
    let value = '';
    let closed = false;
    for (i++; i < expression.length; i++) {
      if (expression[i] === "'") {
        if (expression[i + 1] === "'") {
          value += "'";
          i++;
          continue;
        }
        closed = true;
        break;
      }
      value += expression[i]!;
    }
    if (closed) literals.push(value);
  }
  return literals;
}

function parseExpressionTemplate(name: string): {
  parts: string[];
  expressions: string[];
} {
  const parts: string[] = [];
  const expressions: string[] = [];
  let cursor = 0;
  for (const match of name.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
    const index = match.index!;
    parts.push(name.slice(cursor, index));
    expressions.push(match[1]!);
    cursor = index + match[0].length;
  }
  parts.push(name.slice(cursor));
  return { parts, expressions };
}

function literalMatchesCheck(literal: string, target: string): boolean {
  if (literal === target) return true;
  if (target.startsWith(`${literal} (`) && target.endsWith(')')) return true;
  const formatParts = literal.split(/\{\d+\}/);
  return (
    formatParts.length > 1 &&
    formatParts.some((part) => part.trim().length > 0) &&
    fillsTemplate(formatParts, target)
  );
}

function skippedJobMatches(jobName: string, check: string): boolean {
  const { parts, expressions } = parseExpressionTemplate(jobName);
  const matchesTarget = (target: string): boolean => {
    if (jobName === target) return true;
    if (expressions.length === 0) return false;
    if (parts.some((part) => part.trim().length > 0))
      return fillsTemplate(parts, target);
    const literals = expressions
      .flatMap(expressionLiterals)
      .filter((literal) => literal.length > 0);
    return (
      literals.length === 0 ||
      literals.some((literal) => literalMatchesCheck(literal, target))
    );
  };
  if (matchesTarget(check)) return true;
  for (
    let at = check.indexOf(' / ');
    at >= 0;
    at = check.indexOf(' / ', at + 1)
  )
    if (matchesTarget(check.slice(0, at))) return true;
  return false;
}

function matchesRefreshJob(job: Job, check: string): boolean {
  if (job.name === check) return true;
  return job.conclusion === 'skipped' && skippedJobMatches(job.name, check);
}

function preQueuePassedCleanly(jobs: readonly Job[]) {
  return (
    !jobs.some(
      (job) =>
        job.status !== 'completed' ||
        (job.conclusion !== 'success' && job.conclusion !== 'skipped'),
    ) && admissionPassed(jobs, [preQueueCheck], [])
  );
}

function reusableRefresh(
  jobs: readonly Job[],
  required: readonly string[],
  requested: readonly string[],
) {
  if (!preQueuePassedCleanly(jobs)) return false;
  // Every admission job must appear by exact name or as a skipped job whose
  // unevaluated expression name can expand to that check.
  const names = [...new Set([...required, ...requested])];
  return (
    jobs.some(
      (job) =>
        job.conclusion === 'skipped' &&
        names.some((name) => matchesRefreshJob(job, name)),
    ) && names.every((name) => jobs.some((job) => matchesRefreshJob(job, name)))
  );
}

/** How a head's Pre-queue checks stand, by the newest decisive run of its Draft checks. */
export interface PreQueueChecks {
  refresh?: RefreshRun;
  /** Latest passing Pre-queue run with no failed/cancelled jobs, inspected for stale merges only. */
  staleProbe?: RefreshRun;
  runId: number;
  attempt: number;
  /** Newest workflow run observed on the head, even if it skipped required jobs. */
  latestRunId?: number;
  latestAttempt?: number;
  jobs: Job[];
  /** True when a complete decisive run (not a cancellation or partial run) exists on the head. */
  completeRun: boolean;
  /** Held means no finished attempt supplied every admission job. */
  result: Result | 'held';
  running: boolean;
  /** When the earliest run read on the head was created: the manual command cutoff. */
  since: number;
  /** When the run that decided the result was created. */
  decidedAt: number;
  /** The deciding run. */
  link: string;
}

/**
 * Require every admission job from the same PR-specific workflow and head:
 * the newest decisive run's result, or null while none decides it.
 */
export function preQueueChecks(
  run: Runner,
  pull: { number: number; headRefOid: string; headRefName: string },
  sharedBranch: boolean,
  settings: CheckRequestSettings | null = null,
): PreQueueChecks | null {
  const product = {
    ...repositories[0]!,
    requiredJobs: [draftCheck, draftCoverage, preQueueCheck],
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
  if (!complete) return null;
  const request = requestedOn(product, settings);
  const latest = runs[0];
  if (!latest) return null;
  const pending = runs.some((run) => run.status !== 'completed');
  const admission: { refresh?: RefreshRun; probe?: RefreshRun } = {};
  const notice = checkResult(
    api,
    product,
    runs,
    undefined,
    undefined,
    request && { ...request, unrequested: new Set<string>() },
    undefined,
    false,
    request ? admission : undefined,
  );
  if (!notice && (!request || pending)) return null;
  const jobs = notice?.jobs ?? [];
  const decisive = notice
    ? runs.find(
        (run) => run.id === notice.runId && run.run_attempt === notice.attempt,
      )
    : undefined;
  // A cancellation is red in ordinary CI notices. The landing hold retries
  // it, and reports only a new failure proved on a current checkout. A newer
  // partial run that skipped required jobs does not hide an earlier complete
  // run on the same head; base-recheck still verifies that complete run's
  // checkout receipt or head ancestry against the moving landing.
  const completeRun =
    Boolean(notice && decisive) &&
    (notice!.result === 'red'
      ? failedOnItsOwn.has(decisive!.conclusion ?? '')
      : admissionPassed(jobs, product.requiredJobs, request?.checks ?? []));
  const held = Boolean(request) && !completeRun;
  const chosen = decisive ?? latest;
  const since = Math.min(
    ...runs.map((run) => Date.parse(run.created_at ?? '')),
  );
  const decidedAt = Date.parse(chosen.created_at ?? '');
  if (!Number.isFinite(since) || !Number.isFinite(decidedAt)) return null;
  const refresh =
    completeRun &&
    notice?.result === 'green' &&
    admission.refresh &&
    chosen.id < admission.refresh.runId
      ? admission.refresh
      : undefined;
  const probe = admission.refresh ?? admission.probe;
  const staleProbe =
    !refresh && probe && (!decisive || chosen.id < probe.runId)
      ? probe
      : undefined;
  return {
    ...(refresh ? { refresh } : {}),
    ...(staleProbe ? { staleProbe } : {}),
    result: held || !notice ? 'held' : notice.result,
    since,
    decidedAt,
    link: notice?.link ?? '',
    runId: held ? latest.id : chosen.id,
    attempt: held ? latest.run_attempt : chosen.run_attempt,
    latestRunId: latest.id,
    latestAttempt: latest.run_attempt,
    jobs: held ? [] : jobs,
    completeRun,
    running: Boolean(request) && pending,
  };
}

/** When the runs of a head whose Pre-queue checks are green started, or null. */
export function greenPreQueueChecksSince(
  run: Runner,
  pull: { number: number; headRefOid: string; headRefName: string },
  sharedBranch: boolean,
): number | null {
  const checks = preQueueChecks(run, pull, sharedBranch);
  return checks?.result === 'green' ? checks.since : null;
}

/**
 * A marker wins. For an unmarked PR the branch must name a sleeping builder's
 * active claim. The shared factory repo also needs a reference to this product
 * or this project's `factory-owner-project` line. A PR whose project line names
 * another project is not this project's, even on a branch of a role both
 * projects have (issue 342).
 */
export function checkOwner(
  deps: Pick<Deps, 'sleepers'>,
  repo: string,
  branch: string,
  pull: { body: string | null; title?: string },
) {
  const marked = ownerOf(pull.body);
  if (marked) return marked;
  const project = ownerProjectOf(pull.body);
  if (project !== null && !namesTeam(project, PROJECT.team)) return null;
  const body = pull.body ?? '';
  const landing = FACTORY.landing;
  const productName = PRODUCT.repo.split('/')[1]!.toLowerCase();
  for (const [owner, { role, issue }] of deps.sleepers ?? []) {
    if (!issue) continue;
    const stem = `${role}/issue-${issue}`;
    if (branch !== stem && !branch.startsWith(`${stem}-`)) continue;
    if (
      namesTeam(project, PROJECT.team) ||
      // A project's own repository holds only its pull requests; the factory
      // repository, even as this project's own, holds every project's.
      (repo === PRODUCT.repo && !sharedRepository()) ||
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
  const comments = issueCommentsRest(read, number, repo);
  const verdicts = reviewsOnHead(
    number,
    head,
    factory ? FACTORY.reviewerLogin : PRODUCT.owner,
    comments,
  );
  const missing = (reviewer: Reviewer) =>
    !requested(reviewer) &&
    !verdicts.some((verdict) => verdict.reviewer.toLowerCase() === reviewer);
  return requiredGates(read, repo, { ...pull, comments }, head).filter(missing);
}

/**
 * Why a read failed, for the watch log and the lead: the error's first line,
 * bounded and printable, or a note in its place when it looks like it holds a
 * secret (a command's error output is not ours to trust).
 */
export function failureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const line = (message.split('\n')[0] ?? '').trim();
  const secret = secretIn(line);
  if (secret)
    return `the error is withheld, since it looks like it holds ${secret}`;
  const shown = line.replace(/[^\x20-\x7e]/g, '?');
  return (
    (shown.length > 200 ? `${shown.slice(0, 197)}...` : shown) ||
    'the error has no message'
  );
}

/** Only one check read. An annotation is untrusted even on the factory workflow. */
function failureAnnotation(api: Api, notice: Notice): string {
  const job = notice.jobs.find(
    (job) =>
      failedOnItsOwn.has(job.conclusion ?? '') &&
      notice.failedJobs.includes(job.name) &&
      job.id &&
      validId(job.id),
  );
  if (!job) return '';
  try {
    const notes = api<{ annotation_level: string; message: string }[]>(
      `check-runs/${job.id}/annotations?per_page=100`,
    );
    const message = notes.find(
      (note) => note?.annotation_level === 'failure',
    )?.message;
    if (typeof message !== 'string' || secretIn(message)) return '';
    const line = message
      .replace(/[^ -~]+/g, ' ')
      .trim()
      .slice(0, 200);
    return line && !secretIn(line)
      ? ` Project CI text: ${JSON.stringify(line)}`
      : '';
  } catch {
    return '';
  }
}

/** The scheduled watcher calls this under its lock. Persist each successful send. */
export function prCheckNotices(deps: Deps): boolean {
  if (deps.owners.size === 0 && !deps.paths) return true;
  const read: Runner = (command, args) =>
    deps.run(command, args, { timeoutMs: 15_000 });
  const limited = rateProblem(read);
  if (limited) {
    deps.out(`pr-check-notices: ${limited}`);
    return true;
  }
  const setting = deps.sizeSetting ?? PROJECT_CONFIG.review.largePullRequest;
  const sizes = setting
    ? readTierCache(
        deps.paths?.root ?? dirname(deps.stateFile),
        REVIEW_POLICY,
        setting,
      ).prs
    : {};
  const deliveries = readDeliveries(deps.stateFile);
  const save = () => writePrivate(deps.stateFile, JSON.stringify(deliveries));
  const pendingFleetCancels = pendingFleetWatchdogRuns(
    join(deps.paths?.root ?? dirname(deps.stateFile), FLEET_WATCHDOG_STATE),
  );
  const recover =
    deps.paths &&
    ownerRecovery(deps.paths, deps.run, () => new Date(), deps.out);
  let ok = true;
  /**
   * The streaks that reached FAILED_TICKS this tick and are not yet told: the
   * lead hears them in one message at the end of the pass, so an Actions
   * outage that fails every pull request at once wakes it once (issue 75).
   */
  const due: {
    subject: string;
    head?: string;
    ticks: number;
    reason: string;
  }[] = [];
  /**
   * Count the ticks in a row on which a pull request's check failed, since its
   * owner hears nothing meanwhile. A check that ends without an error ends the
   * streak, so a later one is told again.
   */
  const trackFailure = (
    subject: string,
    head: string,
    owner: string,
    failure: string | undefined,
  ) => {
    const record = deliveries[subject];
    if (failure === undefined) {
      if (record?.failedTicks === undefined) return;
      delete record.failedTicks;
      delete record.failureTold;
      save();
      return;
    }
    const ticks = (record?.failedTicks ?? 0) + 1;
    const next: Delivery = {
      ...(record ?? { head, owner }),
      failedTicks: ticks,
    };
    deliveries[subject] = next;
    save();
    if (ticks >= FAILED_TICKS && !next.failureTold)
      due.push({ subject, head, ticks, reason: failure });
  };
  // A repository whose open pull requests cannot be listed leaves every owner
  // in it without a notice, so it has a streak of its own.
  const listingFile = join(dirname(deps.stateFile), LISTING_FAILURES);
  const listings = readListingFailures(listingFile);
  // A repository no longer watched keeps no streak.
  const watched = new Set(watchedRepositories().map(({ repo }) => repo));
  const unwatched = Object.keys(listings).filter((repo) => !watched.has(repo));
  for (const repo of unwatched) delete listings[repo];
  if (unwatched.length)
    try {
      writePrivate(listingFile, JSON.stringify(listings));
    } catch (error) {
      ok = false;
      deps.out(
        `pr-check-notices: could not drop the listing streaks of unwatched repositories: ${failureReason(error)}`,
      );
    }
  const trackListing = (repo: string, failure: string | undefined) => {
    const record = listings[repo];
    if (failure === undefined) {
      if (!record) return;
      delete listings[repo];
      writePrivate(listingFile, JSON.stringify(listings));
      return;
    }
    const ticks = (record?.failedTicks ?? 0) + 1;
    listings[repo] = { failedTicks: ticks, failureTold: record?.failureTold };
    // Saved first, as a pull request's streak is, so a streak the file
    // cannot hold is not told.
    writePrivate(listingFile, JSON.stringify(listings));
    if (ticks >= FAILED_TICKS && !record?.failureTold)
      due.push({ subject: repo, ticks, reason: failure });
  };
  /** Tell the lead of every streak due this tick, in one message. */
  const tellDue = () => {
    if (!due.length) return;
    const shown = due
      .slice(0, MAX_TOLD)
      .map(({ subject, head, ticks, reason }) =>
        head
          ? `${subject} at ${head} (${ticks} ticks): ${reason}`
          : `${subject}, listing its open pull requests (${ticks} ticks): ${reason}`,
      );
    const more =
      due.length > MAX_TOLD
        ? `; and ${due.length - MAX_TOLD} more in the watch log`
        : '';
    const told = deps.notifyLead?.(
      `ACTION check-notices-failing: the check notice pass failed on ${FAILED_TICKS} or more ticks in a row, so the owners of these get no CI result notice: ${shown.join('; ')}${more}`,
    );
    if (!told) {
      deps.out(
        `pr-check-notices: the lead could not be told of ${due.length} repeated failures`,
      );
      return;
    }
    for (const { subject, head } of due) {
      const record = head ? deliveries[subject] : listings[subject];
      if (record) record.failureTold = true;
    }
    save();
    writePrivate(listingFile, JSON.stringify(listings));
  };
  const settings =
    deps.checkRequest === undefined ? CHECK_REQUEST : deps.checkRequest;
  // Budget detection separately from the normal notice reads. Losing
  // evidence must not suppress a builder's ordinary result.
  let observations = 0;
  const now = Date.now();
  let draftAvailable = false;
  for (const config of watchedRepositories()) {
    const api: Api = (path) =>
      json(read, 'gh', ['api', `repos/${config.repo}/${path}`]);
    const project = config.repo === PRODUCT.repo;
    const branch = project ? PRODUCT.base : FACTORY.base;
    const baseTip = liveBaseTips(read, config.repo);
    const requested = requestedOn(config, settings);
    // The checks read in place of the workflow's runs: known at once, or
    // learnt from the first head's read and kept for the rest of the pass.
    let inPlace = checksInPlace(config, settings);
    try {
      let pulls: ReturnType<typeof openPullsRest>;
      let listed: string | undefined;
      try {
        pulls = openPullsRest(read, config.repo);
      } catch (error) {
        listed = failureReason(error);
        throw new Error(`could not list open pull requests: ${listed}`, {
          cause: error,
        });
      } finally {
        // A failed write of the listing's streak must not replace the
        // listing's own error or end the repository's pass.
        try {
          trackListing(config.repo, listed);
        } catch (error) {
          ok = false;
          deps.out(
            `pr-check-notices: ${config.repo}: could not record its failed listings: ${failureReason(error)}`,
          );
        }
      }
      let sawJobs = false;
      const successes: { id: number; name: string; at: number }[] = [];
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
      // The pull requests whose owner marker repair waits for a later pass:
      // their stale marker names no owner to tell.
      const deferred = new Set<number>();
      for (const pull of pulls) {
        if (!pull.foreignHead && recover) {
          const recovered = recover(config.repo, {
            number: pull.number,
            body: pull.body,
            branch: pull.headRefName,
            head: pull.headRefOid,
          });
          if (recovered.kind === 'defer') {
            deferred.add(pull.number);
            continue;
          }
          if (recovered.kind === 'repaired') {
            pull.body = recovered.pull.body;
            pull.updatedAt = recovered.pull.updated_at ?? pull.updatedAt;
          }
        }
        const owner = checkOwner(deps, config.repo, pull.headRefName, pull);
        const head = pull.headRefOid;
        if (
          !owner ||
          !SESSION.test(owner) ||
          !deps.owners.has(owner) ||
          pull.foreignHead ||
          !validId(pull.number) ||
          !SHA.test(head) ||
          Boolean(config.isQueueDraft?.(pull.headRefName))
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
        const conflictHeads =
          delivered?.owner === owner ? delivered.conflictHeads : undefined;
        const asleep = deps.sleepers?.has(owner) === true;
        const reviewRequests = deps.reviews;
        const check = {
          sizeReceipts: delivered?.sizeReceipts,
          head,
          owner,
          result: previous,
          conflictHeads,
          retry,
          reviewWake: priorOwner?.reviewWake,
          reviewCheckedAt: priorOwner?.reviewCheckedAt,
          unrequested: priorHead?.unrequested,
          unfinished: priorOwner?.unfinished,
          workflow: priorOwner?.workflow,
          evidence: priorHead?.evidence,
          examinedJob: priorHead?.examinedJob,
          diagnostic: priorOwner?.diagnostic,
          // A streak of failed checks spans pushes, since its cause may.
          failedTicks: delivered?.failedTicks,
          failureTold: delivered?.failureTold,
        };
        const remember = (patch: Partial<Delivery>) => {
          deliveries[subject] = { ...check, ...patch };
          save();
        };
        const readPull = () => api<LatestPull>(`pulls/${pull.number}`);
        const matches = (latest: LatestPull) =>
          latest.number === pull.number &&
          latest.state === 'open' &&
          latest.head?.sha === head &&
          latest.head.ref === pull.headRefName &&
          latest.head.repo?.full_name === config.repo &&
          checkOwner(deps, config.repo, latest.head.ref, latest) === owner;
        const cached = sizes[pull.number];
        if (
          setting &&
          config.repo === PRODUCT.repo &&
          cached?.head === head &&
          cached.result &&
          validSize(cached.size)
        ) {
          const sizeReceipts = delivered?.sizeReceipts ?? {};
          check.sizeReceipts = sizeReceipts;
          // Only a due notice needs a fresh ownership check. A delivery
          // failure must leave the usual check and conflict pass running.
          try {
            let current: boolean | undefined;
            sizeNotices(
              subject,
              cached.size,
              setting.lines,
              sizeReceipts,
              (recipient, message) => {
                current ??= matches(readPull());
                if (!current) return false;
                const sent =
                  recipient === 'lead'
                    ? deps.notifyLead?.(message)
                    : deps.notify(owner, message, asleep ? true : undefined);
                if (sent === false) {
                  ok = false;
                  deps.out(
                    `pr-check-notices: ${subject}: size notice to ${recipient} failed`,
                  );
                }
                return sent === true;
              },
              () => remember({ ...delivered, sizeReceipts }),
            );
          } catch (error) {
            ok = false;
            deps.out(
              `pr-check-notices: ${subject}: size notice: ${failureReason(error)}`,
            );
          }
        }
        const checkReviews =
          asleep &&
          !check.reviewWake &&
          !(
            config.repo === FACTORY.repo &&
            pull.labels.some(({ name }) => name === FACTORY.holdLabel)
          ) &&
          reviewRequests !== undefined &&
          (config.repo === FACTORY.repo
            ? pull.baseRefName === FACTORY.base
            : isLandingBase(pull.baseRefName)) &&
          Date.now() - (check.reviewCheckedAt ?? 0) >= REVIEW_RECHECK_MS;
        const targetBranch = pull.baseRefName ?? '';
        const listPaths =
          config.repo === PRODUCT.repo && targetBranch === PRODUCT.base;
        const refPath = baseRefPath(targetBranch);
        const checkConflict =
          pull.isDraft &&
          refPath !== null &&
          !pull.labels.some(({ name }) => name === FACTORY.holdLabel) &&
          !conflictHeads?.includes(head);
        // A description edit can start a new workflow without moving the head.
        // Keep listing attempts after green, but skip the jobs already told.
        const checksDone =
          inPlace !== null &&
          previous === 'green' &&
          !asleep &&
          !retry?.cancelNoticePending;
        let failure: string | undefined;
        try {
          // A clean batch is useful only for the same head and live base.
          // Failure to fold the ledger falls back to the live PR read.
          let observed;
          if (checkConflict && config.repo === PRODUCT.repo) {
            try {
              observed = deps.collected?.(pull.number);
            } catch {
              // An unavailable ledger can never suppress a live read.
            }
          }
          const clean =
            observed?.sha === head &&
            observed.fields.mergeable === 'MERGEABLE' &&
            typeof observed.fields.mergeBaseTip === 'string' &&
            observed.fields.mergeBaseTip === baseTip(targetBranch);
          const inspectConflict = checkConflict && !clean;
          if (checksDone && !inspectConflict) continue;
          const sharedBranch = (branchCounts.get(pull.headRefName) ?? 0) > 1;
          const heads = checksDone
            ? {
                runs: { complete: true, noRuns: false, runs: [] },
                checks: null,
              }
            : headRuns(api, config, pull, sharedBranch, inPlace, requested);
          // A conflict-only pass did not probe for a workflow. Its empty run
          // list says nothing about where this repository reads checks.
          if (!checksDone) inPlace = heads.checks ?? null;
          // A cached green may come from required checks. Probe afresh each
          // pass so adding the workflow enables rulings even on that head.
          if (!checksDone && config.workflow === draftWorkflow && heads.runs)
            draftAvailable = true;
          const told =
            checkReviews && previous === 'green' ? undefined : previous;
          const unrequested = new Set(check.unrequested);
          const byChecks =
            heads.checks && checksNotice(api, config, pull, heads.checks, told);
          // A head read by its checks has no workflow runs to retry.
          const workflowRuns = heads.runs ?? {
            complete: true,
            noRuns: byChecks!.noRuns,
            runs: [],
          };
          const notice = byChecks
            ? byChecks.notice
            : checkResult(
                api,
                config,
                workflowRuns.runs,
                told,
                config.repo === FACTORY.repo ? pendingFleetCancels : undefined,
                requested && { ...requested, unrequested },
                check.workflow,
                true,
              );
          if (notice?.jobs.length) sawJobs = true;
          for (const job of notice?.jobs ?? []) {
            const at = Date.parse(job.completed_at ?? '');
            if (
              job.id &&
              validId(job.id) &&
              job.conclusion === 'success' &&
              at <= now &&
              at > now - 86400000
            )
              successes.push({ id: job.id, name: job.name, at });
          }
          const label = byChecks ? requiredChecksLabel : config.label;
          // Keep only this head's listed runs, so the record stays bounded.
          const listed = workflowRuns.runs
            .map((run) => `${run.id}/${run.run_attempt}`)
            .filter((key) => unrequested.has(key));
          if (listed.join() !== (check.unrequested ?? []).join()) {
            check.unrequested = listed.length ? listed : undefined;
            remember({});
          }
          const unfinished =
            !notice && requested && workflowRuns.complete
              ? unfinishedRequest(workflowRuns.runs, unrequested)
              : undefined;
          const askAgain = unfinished && unfinished !== check.unfinished;
          if (
            !notice &&
            (!check.evidence || observations >= 3) &&
            !askAgain &&
            !inspectConflict &&
            !retry?.cancelNoticePending
          )
            continue;
          // Recheck the head and owner after CI and again after looking up
          // paths. A push or a base update can arrive during either read.
          let latest = readPull();
          if (!matches(latest)) continue;
          if (inspectConflict) {
            if (latest.mergeable == null) {
              latest = readPull();
              if (!matches(latest)) continue;
              if (latest.mergeable == null)
                deps.out(
                  `pr-check-notices: ${subject}: mergeability unknown, retry next pass`,
                );
            }
            if (conflictsWithBase(latest, config.repo, targetBranch)) {
              // The PR payload can retain an older base SHA after the target moves.
              const readBaseTip = () =>
                api<{ object?: { sha?: string } }>(refPath!).object?.sha;
              const baseSha = readBaseTip();
              if (typeof baseSha !== 'string' || !SHA.test(baseSha)) continue;
              const files = listPaths
                ? (deps.conflictPaths ?? draftConflictPaths)(
                    deps.run,
                    pull.number,
                    baseSha,
                    head,
                  )
                : [];
              const fresh = readPull();
              if (
                !matches(fresh) ||
                !conflictsWithBase(fresh, config.repo, targetBranch) ||
                readBaseTip() !== baseSha
              )
                continue;
              const paths = files.length
                ? ` Conflicting files include ${files.join(', ')}.`
                : listPaths
                  ? ' Could not list the conflicting files.'
                  : '';
              const reason =
                workflowRuns.noRuns && listPaths
                  ? `GitHub has no ${byChecks ? 'run of the required checks' : `${label} run`} for this head because it conflicts with ${PRODUCT.base}`
                  : `This head conflicts with ${targetBranch}`;
              const sent = deps.notify(
                owner,
                `pr-conflict for ${subject} at ${head}. ${reason}.${paths} Merge ${targetBranch}, resolve the conflicts, and push. If the conflicts touch bundle caps or shard weights, re-measure the affected values before pushing.`,
              );
              if (sent === true) {
                check.conflictHeads = [...(conflictHeads ?? []), head];
                remember({});
              } else if (sent === false) {
                ok = false;
                deps.out(`pr-check-notices: ${subject}: delivery failed`);
              }
              // A red result is a separate fact, with its own receipt.
              if (notice?.result !== 'red') continue;
            }
          }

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

          if (askAgain) {
            // GitHub may still list the cancelled attempt while the factory's
            // rerun is starting. Give that retry its existing grace period.
            if (
              retry &&
              Date.now() < retry.waitUntil &&
              workflowRuns.runs.some(
                (run) =>
                  run.id === retry.runId &&
                  run.run_attempt === (retry.attempt ?? 1) &&
                  run.conclusion === 'cancelled',
              )
            )
              continue;
            const sent = deps.notify(
              owner,
              `${label} for ${subject} at ${head}. Requested checks did not finish. Run crewmill-task request-checks pr:${pull.number} to ask again.`,
              asleep ? true : undefined,
            );
            if (sent === true) remember({ unfinished });
            else if (sent === false) {
              ok = false;
              deps.out(`pr-check-notices: ${subject}: delivery failed`);
            }
            continue;
          }

          const base = latest.base;
          const workflow =
            byChecks || !notice
              ? undefined
              : {
                  runId: notice.runId,
                  attempt: notice.attempt,
                  early: notice.early,
                  failedJobs: notice.failedJobs,
                  pending: workflowRuns.runs
                    .filter(
                      (run) =>
                        run.id > notice.runId && run.status !== 'completed',
                    )
                    .map((run) => `${run.id}/${run.run_attempt}`),
                };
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
                `${subject}: CI is green on ${head}; request ${reviewers} now if verification is complete and those approvals are still needed: run \`crewmill review '${subject}' --checklist\`, record the self-check in the body, then \`crewmill review '${subject}' --head ${head}\`, which asks every gate still owed.${carry} ${notice.link}`,
                true,
              );
              if (sent === true) {
                remember({
                  result: 'green',
                  reviewWake: true,
                  workflow,
                  diagnostic: undefined,
                });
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
          // A verdict stays delivered even if the evidence budget ran out.
          // Keep just the job identity for a bounded retry on this same head.
          if (
            deps.paths &&
            latest.base?.ref === branch &&
            latest.base.repo?.full_name === config.repo &&
            (notice?.result === 'red' || (!notice && check.evidence))
          ) {
            const names = new Set([
              ...config.jobs,
              ...(project
                ? [
                    ...PRODUCT.queueChecks,
                    ...(settings?.alsoRequired ?? []),
                    ...(settings?.checks ?? []),
                  ]
                : []),
            ]);
            const job = notice?.jobs.find(
              (j) =>
                j.conclusion === 'failure' &&
                names.has(j.name) &&
                (notice.failedJobs.includes(j.name) ||
                  requested?.checks.includes(j.name) ||
                  requested?.alsoRequired?.includes(j.name)),
            );
            const failed =
              job?.name ??
              notice?.failedJobs
                .map((name) => name.replace(/ \((?:failure|timed_out)\)$/, ''))
                .find((name) => names.has(name));
            const run = workflowRuns.runs.find((r) => r.id === notice?.runId);
            const id = byChecks ? notice?.runId : job?.id;
            const candidate = notice
              ? failed && id && validId(id)
                ? {
                    id,
                    name: failed,
                    // A rerun keeps the triggering commit and creation time.
                    runStart: run?.created_at,
                    failures:
                      check.evidence?.id === id ? check.evidence.failures : 0,
                  }
                : undefined
              : check.evidence;
            if (
              candidate &&
              candidate.id !== check.examinedJob &&
              validId(candidate.id) &&
              names.has(candidate.name)
            ) {
              check.evidence = candidate;
              if (observations < 3) {
                observations++;
                try {
                  const proof = job ?? api<Job>('actions/jobs/' + candidate.id);
                  if (
                    proof?.id === candidate.id &&
                    proof.name === candidate.name &&
                    proof.conclusion === 'failure'
                  )
                    observeFailure(deps.paths.root, api, {
                      repo: config.repo,
                      pr: pull.number,
                      head,
                      owner,
                      log: (id) => {
                        const reply = deps.run(
                          'gh',
                          [
                            'api',
                            'repos/' +
                              config.repo +
                              '/actions/jobs/' +
                              id +
                              '/logs',
                          ],
                          { timeoutMs: 10000, maxBuffer: 4 * 1024 * 1024 },
                        );
                        if (reply.code !== 0)
                          throw new Error('job log unavailable');
                        if (reply.truncated) return [];
                        return errorLines(reply.stdout);
                      },
                      branch,
                      runStart:
                        candidate.runStart ??
                        (validId(proof.run_id ?? 0)
                          ? api<{ created_at?: string }>(
                              'actions/runs/' + proof.run_id,
                            ).created_at
                          : undefined),
                      job: proof,
                      now,
                    });
                  check.examinedJob = candidate.id;
                  check.evidence = undefined;
                } catch {
                  if (++candidate.failures >= 3) {
                    check.examinedJob = candidate.id;
                    check.evidence = undefined;
                  }
                  deps.out(
                    'pr-check-notices: shared failure evidence unavailable for ' +
                      subject,
                  );
                }
              }
              remember({});
            }
          } else if (check.evidence && notice) {
            check.evidence = undefined;
            remember({});
          }
          if (!notice) continue;

          const key = `${notice.runId}/${notice.attempt}`;
          const last = check.workflow;
          // An old red has no identity. Adopt the current failure without
          // replaying it. A pending attempt shares only the same named causes.
          const overlap =
            last?.pending.includes(key) &&
            !notice.early &&
            notice.failedJobs.length > 0 &&
            notice.failedJobs.length === last.failedJobs.length &&
            notice.failedJobs.every((name) => last.failedJobs.includes(name));
          const toldAlready =
            notice.result === previous &&
            (!last || overlap || previous === 'green');
          // Silently adopting a verdict advances the cursor but cannot name
          // another pending attempt on the builder's behalf.
          const silentWorkflow = workflow && {
            ...workflow,
            pending: workflow.pending.filter((attempt) =>
              last?.pending.includes(attempt),
            ),
          };
          let retried = retry;
          const retryCancelled =
            !retry && cancelledOnly(config, workflowRuns, notice);
          // Read last: only a run every other check would rerun.
          const endedByGitHub = () => {
            const declined = cancelledByGitHub(read, config.repo, notice.jobs);
            if (declined)
              deps.out(
                `pr-check-notices: ${subject}: not rerunning cancelled run ${notice.runId}: ${declined}`,
              );
            return !declined;
          };
          const retrySlot =
            !retry && notice.slotRefusal && latest.draft === true;
          const defaultBase =
            config.repo === PRODUCT.repo ? PRODUCT.base : FACTORY.base;
          if (
            (retryCancelled || retrySlot) &&
            base?.ref === defaultBase &&
            base.repo?.full_name === config.repo &&
            SHA.test(base.sha) &&
            sameWorkflow(api, config.workflow, head, base.sha) &&
            (!retryCancelled || endedByGitHub())
          ) {
            if (
              retryCancelled &&
              !cancelledOnly(
                config,
                pullWorkflowRuns(
                  api,
                  config,
                  pull,
                  sharedBranch,
                  10,
                  requested?.dispatched,
                ),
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
            const target = workflowRuns.runs.find(
              (one) => one.id === notice.runId,
            );
            if (!target) continue;
            const path = rerunPath(
              api,
              (message) => deps.out(`pr-check-notices: ${subject}: ${message}`),
              {
                repo: config.repo,
                workflow: config.workflow,
                event: target.event,
                branch: pull.headRefName,
                runId: notice.runId,
              },
              retrySlot ? 'failed' : 'all',
            );
            if (!path) continue;
            // Record first: an ambiguous GitHub reply must not spend a second
            // retry on this head. The next pass still reports the result.
            retried = {
              runId: notice.runId,
              attempt: notice.attempt,
              waitUntil: Date.now() + RETRY_START_MS,
            };
            remember({
              retry: retried,
              workflow: toldAlready ? silentWorkflow : last,
            });
            const rerun = read('gh', [
              'api',
              `repos/${config.repo}/${path}`,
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

          if (toldAlready) {
            remember({ workflow: silentWorkflow, retry: retried });
            continue;
          }
          const jobs = notice.failedJobs.length
            ? ` Failed in ${notice.failedJobs.join(' and ')}.`
            : notice.result === 'red' && !byChecks
              ? ' GitHub gave no recognized failed job.'
              : '';
          // Under a check request a push run's cheap green is not the head's.
          const running = notice.early ? ' Other jobs are still running.' : '';
          const pendingNote = notice.pendingChecks
            ? ` ${notice.pendingChecks.join(' and ')} ${notice.pendingChecks.length === 1 ? 'is' : 'are'} still running on this head, and a green from ${notice.pendingChecks.length === 1 ? 'it' : 'them'} is reported too.`
            : notice.pendingRun === undefined
              ? ''
              : ` Run ${notice.pendingRun} on this head is still running, and its green${requested ? ' with the requested checks' : ''} or a different failure will be reported.`;
          const carry = carryNote(
            read,
            config.repo,
            pull.number,
            head,
            pull.labels.map(({ name }) => name),
          );
          let detail = '';
          if (!byChecks && notice.result === 'red') {
            if (check.diagnostic?.key !== key) {
              check.diagnostic = { key, line: failureAnnotation(api, notice) };
              remember({ retry: retried });
            }
            detail = check.diagnostic.line;
          }
          const sent = deps.notify(
            owner,
            `${label} ${notice.result} for ${subject} at ${head}.${jobs}${running}${pendingNote}${detail}${carry} ${notice.link}`,
            notice.result === 'red' && asleep ? true : undefined,
          );
          if (sent === true) {
            remember({
              result: notice.result,
              retry: retried,
              workflow,
              diagnostic: undefined,
            });
          } else if (sent === false) {
            ok = false;
            deps.out(`pr-check-notices: ${subject}: delivery failed`);
          }
        } catch (error) {
          ok = false;
          failure = failureReason(error);
          deps.out(
            `pr-check-notices: ${subject}: could not verify and report checks: ${failure}`,
          );
        } finally {
          // Every exit of the check above, a `continue` too, ends a tick's
          // check of this pull request. A failed write of its streak must not
          // replace that check's error or end the repository's pass.
          try {
            trackFailure(subject, head, owner, failure);
          } catch (error) {
            ok = false;
            deps.out(
              `pr-check-notices: ${subject}: could not record its failed checks: ${failureReason(error)}`,
            );
          }
        }
      }
      if (deps.paths) {
        try {
          maintainFaults({
            successes: sawJobs ? successes : undefined,
            root: deps.paths.root,
            repo: config.repo,
            now,
            lead: (message) => deps.notifyLead?.(message) === true,
          });
        } catch {
          deps.out(
            'pr-check-notices: shared checks unavailable for ' + config.repo,
          );
        }
      }
      // The contract runs' results on each factory head, from the
      // installation's own state (issue 190).
      if (config.repo === FACTORY.repo && deps.contracts)
        try {
          const told = contractNotices({
            contracts: deps.contracts,
            // A deferred repair is tried again on the next pass, and its
            // notice with it, so the repaired owner hears rather than the lead.
            pulls: pulls.filter(({ number }) => !deferred.has(number)),
            stateFile: join(dirname(deps.stateFile), CONTRACT_NOTICES),
            ownerOf: (pull) => {
              const owner = checkOwner(
                deps,
                config.repo,
                pull.headRefName,
                pull,
              );
              return owner && deps.owners.has(owner) ? owner : null;
            },
            ours: (pull) => {
              const project = ownerProjectOf(pull.body);
              // The factory's own project answers for a pull request that
              // names none.
              return project === null
                ? sharedRepository()
                : namesTeam(project, PROJECT.team);
            },
            asleep: (owner) => deps.sleepers?.has(owner) === true,
            notify: deps.notify,
            notifyLead: deps.notifyLead,
            out: deps.out,
          });
          if (!told) ok = false;
        } catch (error) {
          ok = false;
          deps.out(
            `pr-check-notices: ${config.repo}: could not tell of the contract runs: ${failureReason(error)}`,
          );
        }
    } catch (error) {
      ok = false;
      deps.out(`pr-check-notices: ${config.repo}: ${failureReason(error)}`);
    }
  }
  try {
    tellDue();
  } catch (error) {
    ok = false;
    deps.out(
      `pr-check-notices: could not record the lead's notice of repeated failures: ${failureReason(error)}`,
    );
  }
  if (draftAvailable && deps.budgetRulings) {
    try {
      if (!deps.budgetRulings()) ok = false;
    } catch {
      deps.out('budget-rulings: the pass failed');
      ok = false;
    }
  }
  return ok;
}

/**
 * The checks a pull request of the project's own repository runs: the Draft
 * checks, or Factory CI where the project's repository is the factory's,
 * whose pull requests run no Draft workflow.
 */
const ownChecks = () =>
  sharedRepository() ? repositories[1]! : repositories[0]!;

/**
 * The workflows this pass reports: the Draft checks of the project's own
 * repository and Factory CI of the factory's, or only Factory CI where the two
 * are one repository, which has no Draft workflow to read (issue 75).
 */
const watchedRepositories = () =>
  sharedRepository() ? [repositories[1]!] : repositories;

/**
 * What the check notice last told the owner of this head of one of the
 * project's own pull requests, with no read: undefined when it told nothing
 * for this head, or its record is damaged. It is a delivery fact: a green is
 * the head's for good, but a red stands only until a later run of the head
 * goes green, which is told, and recorded, only while the owner is live.
 */
export function deliveredResult(
  stateFile: string,
  number: number,
  head: string,
): Result | undefined {
  try {
    const delivery = readDeliveries(stateFile)[`${PRODUCT.repo}#${number}`];
    return delivery?.head === head ? delivery.result : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the Draft checks (Factory CI in the factory's own repository, or
 * the project's required checks where it runs neither) passed on the pull
 * request's head. A green receipt answers here without a GitHub read.
 * The watcher continues checking workflow attempts for later failures on
 * the same head. Otherwise read the Draft runs and then the jobs of the
 * newest finished run (two requests). That covers a head
 * told red too: the record holds what was told, a delivery fact, and a later
 * run's green is told only to a live owner, so a red told before its owner
 * ended would otherwise stand for a green head (issue 110). A run with no
 * pull request named counts only for its own pull request, as on a shared
 * branch, and anything unreadable is not green. Under a check request, a run
 * that lists a requested check is green only when the requested checks it
 * lists passed in it.
 */
export function draftChecksGreen(
  run: Runner,
  stateFile: string,
  pull: { number: number; headRefOid: string; headRefName: string },
  settings: CheckRequestSettings | null = CHECK_REQUEST,
): boolean {
  if (deliveredResult(stateFile, pull.number, pull.headRefOid) === 'green')
    return true;
  return currentDraftNotice(run, pull, settings)?.result === 'green';
}

/** Read the head even if a prior attempt has already been reported. */
export function currentDraftNotice(
  run: Runner,
  pull: { number: number; headRefOid: string; headRefName: string },
  settings: CheckRequestSettings | null = CHECK_REQUEST,
):
  | (Notice &
      (
        | {
            source: 'workflow';
            workflow: Pick<WorkflowRun, 'id' | 'conclusion'>;
            complete: boolean;
          }
        | { source: 'checks'; complete: true }
      ))
  | null {
  const config = ownChecks();
  try {
    const api: Api = (path) =>
      json(run, 'gh', ['api', `repos/${config.repo}/${path}`]);
    const requested = requestedOn(config, settings);
    const read = headRuns(
      api,
      config,
      pull,
      true,
      checksInPlace(config, settings),
      requested,
    );
    const notice = read.checks
      ? checksNotice(api, config, pull, read.checks).notice
      : checkResult(
          api,
          config,
          read.runs.runs,
          undefined,
          undefined,
          requested && { ...requested, unrequested: new Set() },
        );
    if (!notice) return null;
    if (read.checks) return { ...notice, source: 'checks', complete: true };
    const workflow = read.runs.runs.find(
      (one) => one.id === notice.runId && one.run_attempt === notice.attempt,
    );
    if (!workflow) return null;
    return {
      ...notice,
      source: 'workflow',
      complete: read.runs.complete,
      workflow,
    };
  } catch {
    return null;
  }
}
