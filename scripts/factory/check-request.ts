// Requested checks (`checks.request` in project.yml): a project whose heavy
// pre-review checks run only when the builder asks for them on a head. The
// builder runs `crewmill-task request-checks pr:N` once per review round; the
// factory records the head it asked for, and until that head has a request
// and its requested checks passed, the pull request waits on its owner, not
// on CI, and no review is queued for it. A project without the setting runs
// every check on every push, as before.
import type { SubjectState } from './fold.ts';
import { REQUEST_SUITES, type RequestSuites } from './github-reads.ts';
import {
  judgeInstallationRateLimitRun,
  RATE_LIMIT_MAX_RETRIES,
  rateLimitRetryGate,
  readRateLimitRetry,
  recordRateLimitRetry,
} from './installation-rate-limit.ts';
import type { Paths } from './log.ts';
import { productQueueEngine } from './merge-queue/index.ts';
import { readOwnerPull } from './pr-owner-markers.ts';
import type { CheckRequestSettings } from './project-types.ts';
import { CHECK_REQUEST, ownerOf, PRODUCT } from './project.ts';
import type { Runner } from './runner.ts';
import { current, recordBatch } from './state.ts';

/** How long after a request the `alsoRequired` checks may take to appear, by default. */
export const CHECKS_GRACE_SECONDS = 120;
/**
 * How long a green head with no request waits before its owner is nudged:
 * the hand-off deadline for a CHANGES verdict (seat-handoff.ts), shorter for
 * a priority pull request.
 */
export const CHECKS_NUDGE_MS = {
  priority: 15 * 60_000,
  normal: 30 * 60_000,
} as const;
/** How often the command looks for the `alsoRequired` checks while it waits. */
export const CHECKS_POLL_MS = 15_000;

/** One check of a head, as GitHub's rollup or its check-runs and statuses give it. */
export interface CheckItem {
  databaseId?: number;
  suiteId?: number;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
  /**
   * The status of the run (check suite) a check run belongs to: an Actions
   * job with `needs:` has no check run until its upstream jobs finish, and
   * its run says whether one may still come.
   */
  runStatus?: string;
}

export type RequestedChecks =
  'success' | 'failure' | 'pending' | 'absent' | 'unknown';

/** Conclusions that mean the check did not run on this head. */
const NOT_RUN = new Set(['SKIPPED', 'CANCELLED', 'STALE']);
const FAILED = new Set([
  'FAILURE',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'ERROR',
]);

const upper = (value: string | null | undefined) => (value ?? '').toUpperCase();
const nameOf = (item: CheckItem) => item.name ?? item.context ?? '';
const outcomeOf = (item: CheckItem) => upper(item.conclusion ?? item.state);

/**
 * The newest run of a named check that ran on the head. A skipped or
 * cancelled one does not count: a push runs the cheap stage and skips the
 * heavy jobs, and a label event can leave a cheap job cancelled.
 */
function latestRun(items: readonly CheckItem[], name: string) {
  let latest: CheckItem | undefined;
  for (const item of items)
    if (
      nameOf(item) === name &&
      !NOT_RUN.has(outcomeOf(item)) &&
      (!latest || (item.databaseId ?? 0) >= (latest.databaseId ?? 0))
    )
      latest = item;
  return latest;
}

/**
 * Whether a requested check with no run on the head may still get one: the
 * run holding the newest counted run of an `alsoRequired` check, the
 * request's run, is still pending. A final gate job with `needs:` gets its
 * check run only once its upstream jobs finish. Another run on the head that
 * stays pending, such as one waiting for an approval, does not count.
 */
function runPending(
  items: readonly CheckItem[],
  settings: CheckRequestSettings,
): boolean {
  return (settings.alsoRequired ?? []).some((name) => {
    const status = latestRun(items, name)?.runStatus;
    return status !== undefined && upper(status) !== 'COMPLETED';
  });
}

/**
 * How the checks a request starts stand on a head's rollup. One with no run
 * yet is pending while a run that may still create it is pending, and absent
 * otherwise.
 */
export function requestedChecksOf(
  items: readonly CheckItem[] | null,
  settings: CheckRequestSettings,
): RequestedChecks {
  const pending = runPending(items ?? [], settings);
  const each = settings.checks.map((name): RequestedChecks => {
    const item = latestRun(items ?? [], name);
    if (!item) return pending ? 'pending' : 'absent';
    if (FAILED.has(outcomeOf(item))) return 'failure';
    if (
      (item.status !== undefined && upper(item.status) !== 'COMPLETED') ||
      ['PENDING', 'EXPECTED', ''].includes(outcomeOf(item))
    )
      return 'pending';
    return 'success';
  });
  for (const word of ['failure', 'pending', 'absent'] as const)
    if (each.includes(word)) return word;
  return 'success';
}

/** The `alsoRequired` checks that did not run on a head's rollup. */
export function missingRequired(
  items: readonly CheckItem[] | null,
  settings: CheckRequestSettings,
): string[] {
  return (settings.alsoRequired ?? []).filter(
    (name) => !latestRun(items ?? [], name),
  );
}

/**
 * The checks that confirm a request on a head and have not run on it: every
 * `alsoRequired` check, and every requested check that has no run and no
 * pending run to create it.
 */
export function unconfirmedChecks(
  items: readonly CheckItem[],
  settings: CheckRequestSettings,
): string[] {
  const pending = runPending(items, settings);
  return [
    ...new Set([
      ...missingRequired(items, settings),
      ...settings.checks.filter((name) => !pending && !latestRun(items, name)),
    ]),
  ];
}

interface RequestEvidence {
  askedAt: string;
  suites: RequestSuites | null;
  runs?: NonNullable<ReturnType<typeof requestRuns>>;
}

const ACTIVE = new Set([
  'QUEUED',
  'IN_PROGRESS',
  'WAITING',
  'REQUESTED',
  'PENDING',
]);

// A newer light run can supersede a cancellation, but cannot finish an
// older request. Select the newest active run before judging finished ones.
function requestRuns(
  suites: RequestSuites | null,
  settings: CheckRequestSettings,
  askedAt: string,
  retry = false,
) {
  const since = Math.floor(Date.parse(askedAt) / 1000) * 1000;
  if (!suites || !Array.isArray(suites.nodes) || !Number.isFinite(since))
    return null;
  const file =
    settings.kind === 'label' ? 'draft-checks.yml' : settings.workflow;
  const event =
    settings.kind === 'label' ? 'pull_request' : 'workflow_dispatch';
  let latest;
  let failure;
  let active;
  let activeId = 0;
  let runId = 0;
  let ambiguous = suites.pageInfo?.hasPreviousPage !== false;
  let unreadableRun = 0;
  for (const suite of suites.nodes) {
    if (!suite) {
      ambiguous = true;
      continue;
    }
    if (suite.app && suite.app.slug !== 'github-actions') continue;
    const finished = upper(suite.status) === 'COMPLETED';
    // A completed suite with no workflow identity cannot be cancelled by
    // a retry. The collector still accounts for uncertainty in its verdict.
    const run = suite.workflowRun;
    if (!run) {
      if (retry && finished) continue;
      if (suite.app || retry) ambiguous = true;
      continue;
    }
    if (run.event !== event || Date.parse(run.createdAt) < since) continue;
    if (
      run.file?.path &&
      run.file.path !== '.github/workflows/' + (file ?? '').split('/').at(-1)
    )
      continue;
    if (!Number.isSafeInteger(run.databaseId) || run.databaseId <= 0) {
      if (retry && finished) continue;
      ambiguous = true;
      continue;
    }
    if (!run.file?.path || !Number.isFinite(Date.parse(run.createdAt))) {
      if (retry && finished) continue;
      unreadableRun = Math.max(unreadableRun, run.databaseId);
      continue;
    }
    if (finished) {
      if (upper(suite.conclusion) === 'SKIPPED') continue;
      if (!suite.conclusion) ambiguous = true;
      if (
        FAILED.has(upper(suite.conclusion)) &&
        run.databaseId > (failure?.workflowRun?.databaseId ?? 0)
      )
        failure = suite;
    } else if (ACTIVE.has(upper(suite.status))) {
      if (run.databaseId > activeId) {
        active = suite;
        activeId = run.databaseId;
      }
    } else {
      ambiguous = true;
    }
    if (run.databaseId > runId) {
      latest = suite;
      runId = run.databaseId;
    }
  }
  return {
    latest: active ?? latest,
    failure,
    activeId,
    runId: activeId || runId,
    ambiguous,
    unreadableRun,
  };
}

// A label starts the draft workflow watched by pr-check-notices. A dispatch
// names its own file. Look at suites as even the first job may be waiting.
function requestState(
  items: readonly CheckItem[] | null,
  settings: CheckRequestSettings,
  evidence?: RequestEvidence,
) {
  const unknown = { requestedChecks: 'unknown' as const, missing: [] };
  if (!items) return unknown;
  const byName = (checks: readonly CheckItem[]) => ({
    requestedChecks: requestedChecksOf(checks, settings),
    missing: unconfirmedChecks(checks, settings),
  });
  if (!evidence) return byName(items);
  const runs =
    evidence.runs ?? requestRuns(evidence.suites, settings, evidence.askedAt);
  if (!runs) return unknown;
  // A cheap check's name alone cannot identify the workflow when we have
  // the suite listing. Only the matching suite can promise a later gate.
  const byJob = byName(
    items.map((item) => ({ ...item, runStatus: undefined })),
  );
  // A light success has no evidence that a failed prerequisite recovered.
  const priorFailure =
    byJob.requestedChecks === 'absent' && !runs.activeId
      ? runs.failure
      : undefined;
  const latest = priorFailure ?? runs.latest;
  const runId = priorFailure?.workflowRun?.databaseId ?? runs.runId;
  const { ambiguous, unreadableRun } = runs;
  if (!latest)
    return (ambiguous || unreadableRun) && byJob.missing.length
      ? unknown
      : byJob;
  if (
    unreadableRun > runId &&
    (byJob.missing.length || byJob.requestedChecks !== 'success')
  )
    return unknown;
  const jobs = items.filter((item) => item.suiteId === latest.databaseId);
  if (
    typeof latest.status !== 'string' ||
    !Number.isSafeInteger(latest.databaseId)
  )
    return unknown;
  if (ACTIVE.has(upper(latest.status)))
    return { requestedChecks: 'pending' as const, missing: [], runId };
  if (
    upper(latest.status) !== 'COMPLETED' ||
    typeof latest.conclusion !== 'string'
  )
    return unknown;
  // Rerunning failed jobs reuses the suite. Only this attempt's outcome
  // decides red, and only the newest copy of each job can explain it.
  if (FAILED.has(upper(latest.conclusion))) {
    const newest = new Map<string, CheckItem>();
    for (const job of jobs) {
      if (typeof job.name !== 'string' || !job.name) continue;
      const prior = newest.get(job.name);
      if (!prior || (job.databaseId ?? 0) > (prior.databaseId ?? 0))
        newest.set(job.name, job);
    }
    const failed = [...newest.values()].find((job) =>
      FAILED.has(outcomeOf(job)),
    );
    return { requestedChecks: 'failure' as const, missing: [], runId, failed };
  }
  // A successful suite that skipped a gate is missing it even when an
  // unrelated workflow is still running a cheap job.
  return byJob;
}

/** Keep only the verdict and missing names in the fold. */
export function checkRequestFacts(
  items: readonly CheckItem[] | null,
  settings: CheckRequestSettings | null = CHECK_REQUEST,
  evidence?: RequestEvidence,
): { requestedChecks?: RequestedChecks; requiredChecksMissing?: string[] } {
  if (!settings || (!items && !evidence)) return {};
  const result = requestState(items, settings, evidence);
  const missing = result.missing.filter((name) =>
    settings.alsoRequired?.includes(name),
  );
  return {
    requestedChecks: result.requestedChecks,
    ...(missing.length ? { requiredChecksMissing: missing } : {}),
  };
}

/**
 * What a pull request waits on under a check request, or null when nothing
 * does (no setting, a fork, a train, or a head whose requested checks passed):
 * - `not-requested`: its owner has not asked for checks on this head, and
 *   they have not passed on it either (a clean merge of the base branch can
 *   pass them with no new request);
 * - `missing`: asked, and past the grace some `alsoRequired` check never ran,
 *   a stall rather than a wait;
 * - `unknown`: GitHub did not give a readable run.
 * - `failed`: the red notice owns this head.
 * - `running`: asked, and still waiting for the run or its checks.
 */
export function checksWait(
  subject: SubjectState,
  now: number,
  settings: CheckRequestSettings | null = CHECK_REQUEST,
): 'not-requested' | 'missing' | 'running' | 'failed' | 'unknown' | null {
  if (!settings || subject.kind !== 'pr') return null;
  const { fields } = subject;
  if (
    fields.foreign_head === true ||
    typeof fields.train === 'string' ||
    (typeof fields.branch === 'string' &&
      productQueueEngine().isDraft({ branch: fields.branch })) ||
    !subject.sha ||
    !/^[0-9a-f]{40}$/.test(subject.sha)
  )
    return null;
  const missingRequired =
    Array.isArray(fields.requiredChecksMissing) &&
    fields.requiredChecksMissing.length > 0;
  if (fields.checks_requested_head !== subject.sha)
    return fields.requestedChecks === 'success' && !missingRequired
      ? null
      : 'not-requested';
  const askedAt =
    typeof fields.checks_requested_at === 'string'
      ? Date.parse(fields.checks_requested_at)
      : NaN;
  // A slow collection can finish after the request or its grace. Only the
  // start of the read dates its facts, even when later ticks reuse them.
  const readAt = fields.checksReadAt;
  if (typeof readAt === 'number' && readAt < askedAt) return 'running';
  if (fields.requestedChecks === 'unknown') return 'unknown';
  const grace = (settings.graceSeconds ?? CHECKS_GRACE_SECONDS) * 1000;
  if (missingRequired || fields.requestedChecks === 'absent')
    return typeof readAt === 'number' &&
      readAt <= now &&
      readAt >= askedAt + grace
      ? 'missing'
      : 'running';
  if (fields.requestedChecks === 'failure') return 'failed';
  return fields.requestedChecks === 'success' ? null : 'running';
}

export interface RequestChecksOptions {
  run: Runner;
  paths: Paths;
  /** The writer (`<role>:<agent>`), the session and the pull request. */
  by: string;
  session: string;
  pr: number;
  /**
   * The worktree's clean head, for a session whose worktree is on a remote
   * host: its relay client read it there (relay/client.ts), since the
   * command runs in the installation's checkout.
   */
  worktreeHead?: string;
  now: () => Date;
  sleep: (ms: number) => void;
  out: (text: string) => void;
  err: (text: string) => void;
  settings?: CheckRequestSettings | null;
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * Inspect live GitHub workflow runs and check runs for a previously requested
 * head. Shared by `requestChecks` and `pr-mover.ts` so both apply the same
 * active-run, ambiguity, and failure detection rules.
 */
export function inspectRequestedRun(
  run: Runner,
  repo: string,
  head: string,
  askedAt: string,
  settings: CheckRequestSettings,
) {
  const suites = readSuites(run, repo, head);
  const runs = requestRuns(suites, settings, askedAt, true);
  if (runs?.activeId) return { kind: 'active' as const, runId: runs.activeId };
  if (!runs || runs.ambiguous || runs.unreadableRun)
    return { kind: 'unreadable' as const };
  const live = requestState(headChecks(run, repo, head, suites), settings, {
    askedAt,
    suites,
    runs,
  });
  if (live.requestedChecks === 'unknown')
    return { kind: 'unreadable' as const };
  return { kind: 'live' as const, live };
}

/**
 * `crewmill-task request-checks pr:N`: ask for the heavy checks on the exact
 * pushed head of the session's own pull request, once per head, and record
 * the head. Then wait up to the grace for the `alsoRequired` checks and the
 * requested ones, a requested one counted while a run that may still create
 * it is pending: one that never runs is said now, and the factory reports it
 * as a stall.
 */
export function requestChecks(options: RequestChecksOptions): number {
  const { run, pr } = options;
  const settings =
    options.settings === undefined ? CHECK_REQUEST : options.settings;
  const refuse = (reason: string) => {
    options.err(`refused: ${reason}`);
    return 1;
  };
  if (!settings)
    return refuse(
      'this project runs its checks on every push (no checks.request in project.yml)',
    );
  const repo = PRODUCT.repo;
  const pull = readOwnerPull(run, `repos/${repo}/pulls/${pr}`);
  const head = pull?.head?.sha;
  if (
    !pull ||
    pull.number !== pr ||
    pull.state !== 'open' ||
    pull.head?.repo?.full_name !== repo ||
    typeof head !== 'string' ||
    !SHA.test(head) ||
    ownerOf(pull.body) !== options.session
  )
    return refuse(`pr:${pr} is not an open pull request this session owns`);
  let localHead = options.worktreeHead;
  if (localHead === undefined) {
    const status = run('git', ['status', '--porcelain'], {
      timeoutMs: 15_000,
    });
    if (status.code !== 0 || status.stdout.trim())
      return refuse(
        'the worktree has uncommitted work; commit and push it, then ask',
      );
    const local = run('git', ['rev-parse', 'HEAD'], { timeoutMs: 5_000 });
    localHead = local.code === 0 ? local.stdout.trim() : '';
  }
  if (localHead !== head)
    return refuse(
      `the local HEAD is not the pull request's head ${head}; push your commits, then ask`,
    );
  const subject = `pr:${pr}`;
  const at = options.now();
  // Judge any previously failed run outside the event-log writer lock so
  // bounded GitHub job/annotation/log reads never block other writers.
  let preJudged:
    | {
        runId: number;
        judged: ReturnType<typeof judgeInstallationRateLimitRun>;
      }
    | undefined;
  const snapshotPrior = current(options.paths).subjects[subject];
  if (snapshotPrior?.fields.checks_requested_head === head) {
    const preWait =
      snapshotPrior.sha === head
        ? checksWait(snapshotPrior, at.getTime(), settings)
        : null;
    if (preWait !== 'missing' && preWait !== 'failed')
      return refuse(`checks are already requested for head ${head}`);
    const preAskedAt =
      typeof snapshotPrior.fields.checks_requested_at === 'string'
        ? snapshotPrior.fields.checks_requested_at
        : '';
    const preInspected = inspectRequestedRun(
      run,
      repo,
      head,
      preAskedAt,
      settings,
    );
    if (preInspected.kind === 'active')
      return refuse(
        `checks are still running on head ${head}, nothing else is needed: https://github.com/${repo}/actions/runs/${preInspected.runId}`,
      );
    if (preInspected.kind === 'unreadable')
      return preWait === 'failed'
        ? refuse(`checks are already requested for head ${head}`)
        : refuse(
            `could not read the workflow runs for head ${head}; push a new commit if the listing stays incomplete`,
          );
    if (preInspected.live.requestedChecks === 'failure') {
      const runId =
        'runId' in preInspected.live &&
        typeof preInspected.live.runId === 'number' &&
        Number.isSafeInteger(preInspected.live.runId) &&
        preInspected.live.runId > 0
          ? preInspected.live.runId
          : undefined;
      const judged =
        runId !== undefined
          ? judgeInstallationRateLimitRun(run, repo, runId)
          : null;
      if (runId !== undefined) preJudged = { runId, judged };
      if (judged?.verdict === 'rate-limit') {
        const retryState = readRateLimitRetry(
          options.paths.root,
          `checks:${pr}`,
          head,
        );
        const decision = rateLimitRetryGate({
          count: retryState.count,
          lastAt: retryState.lastAt,
          failedAt: judged.blockedAt,
          askedAt: preAskedAt,
          nowMs: at.getTime(),
        });
        if (!decision.allowed) {
          return decision.reason === 'cap'
            ? refuse(
                `installation HTTP 403 rate limit retry cap (${RATE_LIMIT_MAX_RETRIES}) reached for head ${head}`,
              )
            : refuse(
                `previous checks on head ${head} failed on GitHub installation HTTP 403 rate limit; retry after backoff at ${decision.retryAt}`,
              );
        }
      } else {
        if (preWait === 'failed')
          return refuse(`checks are already requested for head ${head}`);
        const link =
          runId !== undefined
            ? `https://github.com/${repo}/actions/runs/${runId}`
            : `https://github.com/${repo}/pull/${pr}/checks`;
        return refuse(
          `live checks on head ${head} are failure results. Rerun the failed jobs or push a fix: ${link}`,
        );
      }
    } else if (preWait === 'failed') {
      return refuse(`checks are already requested for head ${head}`);
    } else if (
      preInspected.live.requestedChecks === 'pending' ||
      !preInspected.live.missing.length
    ) {
      return refuse(
        `checks on head ${head} are ${preInspected.live.requestedChecks}; no new request needed`,
      );
    }
  }
  const result = recordBatch(
    options.paths,
    (state) => {
      const prior = state.subjects[subject];
      let rateLimitRetry: { runId: number; expectedCount: number } | undefined;
      if (prior?.fields.checks_requested_head === head) {
        const wait =
          prior.sha === head ? checksWait(prior, at.getTime(), settings) : null;
        if (wait !== 'missing' && wait !== 'failed')
          return { refuse: `checks are already requested for head ${head}` };
        // Confirm the live workflow state under the lock before toggling a
        // label, without running job-log reads while holding the event lock.
        const askedAt =
          typeof prior.fields.checks_requested_at === 'string'
            ? prior.fields.checks_requested_at
            : '';
        const inspected = inspectRequestedRun(
          run,
          repo,
          head,
          askedAt,
          settings,
        );
        if (inspected.kind === 'active')
          return {
            refuse: `checks are still running on head ${head}, nothing else is needed: https://github.com/${repo}/actions/runs/${inspected.runId}`,
          };
        if (inspected.kind === 'unreadable')
          return wait === 'failed'
            ? { refuse: `checks are already requested for head ${head}` }
            : {
                refuse: `could not read the workflow runs for head ${head}; push a new commit if the listing stays incomplete`,
              };
        const { live } = inspected;
        if (live.requestedChecks === 'failure') {
          const runId =
            'runId' in live &&
            typeof live.runId === 'number' &&
            Number.isSafeInteger(live.runId) &&
            live.runId > 0
              ? live.runId
              : undefined;
          const judged =
            runId !== undefined && preJudged?.runId === runId
              ? preJudged.judged
              : null;
          if (judged?.verdict === 'rate-limit' && runId !== undefined) {
            const retryState = readRateLimitRetry(
              options.paths.root,
              `checks:${pr}`,
              head,
            );
            const decision = rateLimitRetryGate({
              count: retryState.count,
              lastAt: retryState.lastAt,
              failedAt: judged.blockedAt,
              askedAt,
              nowMs: at.getTime(),
            });
            if (!decision.allowed) {
              return decision.reason === 'cap'
                ? {
                    refuse: `installation HTTP 403 rate limit retry cap (${RATE_LIMIT_MAX_RETRIES}) reached for head ${head}`,
                  }
                : {
                    refuse: `previous checks on head ${head} failed on GitHub installation HTTP 403 rate limit; retry after backoff at ${decision.retryAt}`,
                  };
            }
            rateLimitRetry = { runId, expectedCount: retryState.count };
          } else {
            if (wait === 'failed')
              return {
                refuse: `checks are already requested for head ${head}`,
              };
            const link =
              runId !== undefined
                ? `https://github.com/${repo}/actions/runs/${runId}`
                : `https://github.com/${repo}/pull/${pr}/checks`;
            return {
              refuse: `live checks on head ${head} are failure results. Rerun the failed jobs or push a fix: ${link}`,
            };
          }
        } else if (wait === 'failed') {
          return { refuse: `checks are already requested for head ${head}` };
        } else if (live.requestedChecks === 'pending' || !live.missing.length) {
          return {
            refuse: `checks on head ${head} are ${live.requestedChecks}; no new request needed`,
          };
        }
      }
      return {
        drafts: [
          {
            by: options.by,
            op: 'set',
            subject,
            fields: {
              checks_requested_head: head,
              checks_requested_at: at.toISOString(),
            },
          },
        ],
        beforeWrite: () => {
          if (
            rateLimitRetry !== undefined &&
            !recordRateLimitRetry(options.paths, `checks:${pr}`, {
              head,
              at: at.toISOString(),
              expectedCount: rateLimitRetry.expectedCount,
              runId: rateLimitRetry.runId,
            })
          )
            return 'could not record the installation HTTP 403 retry state';
          return askChecks(run, settings, {
            number: pr,
            head,
            branch: pull.head.ref,
            labels: pull.labels,
          });
        },
      };
    },
    { now: () => at },
  );
  if (!result.written) return refuse(result.reason);
  options.out(`Requested checks for ${repo}#${pr} at ${head}`);
  // Wait out the grace only while the request lacks confirmation. A suite
  // can confirm or explain the request before its gates exist.
  const deadline =
    at.getTime() + (settings.graceSeconds ?? CHECKS_GRACE_SECONDS) * 1000;
  let missing: string[] | null;
  for (;;) {
    const wait = Math.min(CHECKS_POLL_MS, deadline - options.now().getTime());
    if (wait > 0) options.sleep(wait);
    const suites = readSuites(run, repo, head);
    const items = headChecks(run, repo, head, suites);
    const result = requestState(items, settings, {
      askedAt: at.toISOString(),
      suites,
    });
    missing = result.requestedChecks === 'unknown' ? null : result.missing;
    if ('runId' in result) {
      const link = `https://github.com/${repo}/actions/runs/${result.runId}`;
      if (result.requestedChecks === 'pending') {
        options.out(`Requested checks running on head ${head}: ${link}`);
        return 0;
      }
      const job = 'failed' in result ? result.failed : undefined;
      const id =
        job?.databaseId &&
        Number.isSafeInteger(job.databaseId) &&
        job.databaseId > 0
          ? job.databaseId
          : undefined;
      const name =
        typeof job?.name === 'string' ? printable(job.name) : 'workflow';
      const note = id ? firstError(run, repo, id) : '';
      options.err(
        `Requested checks failed on head ${head}: ${name || 'workflow'} ${link}${id ? '/job/' + id : ''}${note ? ' ' + note : ''}`,
      );
      return 1;
    }
    if (missing && !missing.length) return 0;
    if (options.now().getTime() >= deadline) break;
  }
  options.err(
    missing
      ? `required checks missing on head ${head}: ${missing.join(', ')}. The factory reports this pull request as stalled until they run: rerun their jobs, or run crewmill-task request-checks pr:${pr} again.`
      : `could not read the checks of head ${head}: the request stands, and the run is unknown.`,
  );
  return 1;
}

/**
 * Start the requested checks on a pull request's head: the label removed if
 * on and added again, or the workflow dispatched on its branch. The reason
 * GitHub refused, or undefined once asked.
 */
export function askChecks(
  run: Runner,
  settings: CheckRequestSettings,
  pull: {
    number: number;
    head: string;
    branch: string;
    labels: readonly { name: string }[] | undefined;
  },
): string | undefined {
  return settings.kind === 'label'
    ? addLabel(run, PRODUCT.repo, pull.number, settings.label!, pull.labels)
    : dispatch(run, PRODUCT.repo, settings.workflow!, pull.branch, {
        sha: pull.head,
        pr: pull.number,
      });
}

/**
 * Remove the label if it is on, then add it: a label event per head, which
 * is what starts the heavy jobs (a push runs only the cheap stage).
 */
function addLabel(
  run: Runner,
  repo: string,
  pr: number,
  label: string,
  labels: readonly { name: string }[] | undefined,
): string | undefined {
  if (labels?.some(({ name }) => name === label)) {
    const removed = run(
      'gh',
      [
        'api',
        '--method',
        'DELETE',
        `repos/${repo}/issues/${pr}/labels/${encodeURIComponent(label)}`,
      ],
      { timeoutMs: 10_000 },
    );
    if (removed.code !== 0)
      return `GitHub did not remove the ${label} label for the new request`;
  }
  const added = run(
    'gh',
    [
      'api',
      '--method',
      'POST',
      `repos/${repo}/issues/${pr}/labels`,
      '--input',
      '-',
    ],
    { timeoutMs: 10_000, input: JSON.stringify({ labels: [label] }) },
  );
  return added.code === 0 ? undefined : `GitHub did not add the ${label} label`;
}

function dispatch(
  run: Runner,
  repo: string,
  workflow: string,
  ref: string,
  inputs: { sha: string; pr: number },
): string | undefined {
  const reply = run(
    'gh',
    [
      'api',
      '--method',
      'POST',
      `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      '--input',
      '-',
    ],
    {
      timeoutMs: 15_000,
      input: JSON.stringify({
        ref,
        inputs: { sha: inputs.sha, pr: String(inputs.pr) },
      }),
    },
  );
  return reply.code === 0
    ? undefined
    : `GitHub did not dispatch ${workflow} for this head`;
}

/**
 * The head's check runs, each with its run's status, and its commit
 * statuses, or null when unreadable.
 */
function headChecks(
  run: Runner,
  repo: string,
  head: string,
  suites: RequestSuites | null,
): CheckItem[] | null {
  const read = <T>(path: string): T | null => {
    const reply = run('gh', ['api', path], { timeoutMs: 10_000 });
    if (reply.code !== 0) return null;
    try {
      return JSON.parse(reply.stdout) as T;
    } catch {
      return null;
    }
  };
  const runs = read<{
    check_runs?: {
      id?: number;
      name?: string;
      status?: string;
      conclusion?: string | null;
      check_suite?: { id?: number } | null;
    }[];
  }>(`repos/${repo}/commits/${head}/check-runs?per_page=100`);
  const statuses = read<{ statuses?: { context?: string; state?: string }[] }>(
    `repos/${repo}/commits/${head}/status?per_page=100`,
  );
  if (
    !Array.isArray(runs?.check_runs) ||
    !Array.isArray(suites?.nodes) ||
    !Array.isArray(statuses?.statuses)
  )
    return null;
  return [
    ...runs.check_runs.map((one) => ({
      databaseId: one.id,
      suiteId: one.check_suite?.id,
      name: one.name,
      status: one.status,
      conclusion: one.conclusion,
    })),
    ...statuses.statuses.map((one) => ({
      context: one.context,
      state: one.state,
    })),
  ];
}

function readSuites(
  run: Runner,
  repo: string,
  head: string,
): RequestSuites | null {
  const [owner, name] = repo.split('/');
  const query = `query($owner:String!, $name:String!, $head:GitObjectID!) {
    repository(owner:$owner,name:$name) {
      object(oid:$head) { ... on Commit { ${REQUEST_SUITES} } }
    }
  }`;
  const reply = run(
    'gh',
    [
      'api',
      'graphql',
      '-f',
      'query=' + query,
      '-f',
      'owner=' + owner,
      '-f',
      'name=' + name,
      '-f',
      'head=' + head,
    ],
    {
      timeoutMs: 10000,
    },
  );
  if (reply.code !== 0) return null;
  try {
    const response = JSON.parse(reply.stdout);
    return response.errors?.length
      ? null
      : (response.data?.repository?.object?.requestSuites ?? null);
  } catch {
    return null;
  }
}

function printable(value: string) {
  return value
    .slice(0, 300)
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/ +/g, ' ')
    .trim();
}

function firstError(run: Runner, repo: string, id: number) {
  const reply = run(
    'gh',
    ['api', `repos/${repo}/check-runs/${id}/annotations?per_page=100`],
    { timeoutMs: 10000 },
  );
  if (reply.code !== 0) return '';
  try {
    const list: { annotation_level: string; message: string }[] = JSON.parse(
      reply.stdout,
    );
    return printable(
      list.find((entry) => entry?.annotation_level === 'failure')?.message ??
        '',
    );
  } catch {
    return '';
  }
}
