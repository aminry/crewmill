import { rerunPath } from './rerun.ts';
import {
  readRecheckState,
  rechecks,
  finishSourceRefresh,
  includesLanding,
} from './base-recheck.ts';
import {
  checkedOutMerge,
  hasCheckout,
  MAX_CHECKOUT_LOGS,
} from './checkout-merge.ts';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { FactoryState } from './fold.ts';
import { withLock } from './lock.ts';
import {
  productQueueEngine,
  type QueueEntrySnapshot,
  type QueueStatus,
} from './merge-queue/index.ts';
import { gatesApproved } from './review-facts.ts';
import type { CompiledReviewPolicy } from './review-policy.ts';
import { hasPendingQueueCommand, queueRequested } from './queue-command.ts';
import { latestRun, refreshChecks } from './queue-blockers.ts';
import {
  batchRollups,
  openPullsRest,
  rateProblem,
  type ListedPull,
} from './github-reads.ts';
import { inspectDraftMerge } from './pr-conflict-paths.ts';
import { CHECK_REQUEST, FACTORY, PRODUCT } from './project.ts';
import { checkoutGit } from './project-bootstrap.ts';
import { json, type Runner } from './runner.ts';
import {
  closedTimestamp,
  CLOSE_WINDOW_MS,
  PR_WORKFLOW_PATH,
  REFRESH_SHA as SHA,
  matchesRefreshClose,
  readRefreshState,
  writeRefreshState,
  type PullClosure,
  type RefreshWork,
} from './workflow-refresh-state.ts';

const BATCH_SIZE = 5;
const MERGE_WAIT_MS = 10 * 60_000;
const CLOSE_HISTORY_MS = 60 * 60_000;

interface Pull extends PullClosure {
  body?: string | null;
  merge_commit_sha?: string | null;
  mergeable?: boolean | null;
  changed_files?: number;
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base?: { sha?: string; ref: string; repo?: { full_name: string } | null };
  labels?: { name: string }[];
  draft?: boolean;
}

interface Deps {
  root: string;
  /** Source refresh is opt-in, even if an earlier configuration left a request. */
  sourceChecks?: boolean;
  checkout: string;
  scratch?: string;
  /** The trusted product checkout's current default-branch commit. */
  base: string;
  run: Runner;
  now: () => Date;
  notify: (pull: Pull, message: string) => boolean | 'absent';
  /** The lead, for a head whose Pre-queue checks the factory cannot get green. */
  lead: (message: string) => boolean;
  out: (line: string) => void;
  /**
   * Whether every review gate the active policy requires approved this head
   * (the factory's collected state); a draft is refreshed only when it is.
   */
  approved?: (number: number, head: string) => boolean;
  /**
   * Whether the pull request at this head is a fast-lane revert
   * (revert-lane.ts), which is never refreshed; undefined when that could
   * not be read, which leaves it for the next tick.
   */
  fastLane?: (
    number: number,
    head: string,
    labels: readonly { name: string }[],
  ) => boolean | undefined;
}

/**
 * Whether every review gate the active policy requires approved this exact
 * head of the product pull request, by the factory's collected state.
 */
export function approvedAt(
  state: Pick<FactoryState, 'subjects'>,
  number: number,
  head: string,
  policy?: CompiledReviewPolicy,
): boolean {
  const subject = state.subjects[`pr:${number}`];
  return (
    subject !== undefined &&
    SHA.test(head) &&
    subject.sha === head &&
    gatesApproved(subject, policy)
  );
}

function isProductPull(pull: ListedPull) {
  return (
    Number.isSafeInteger(pull.number) &&
    pull.number > 0 &&
    !pull.foreignHead &&
    pull.baseRefName === PRODUCT.base &&
    !productQueueEngine().isDraft({ branch: pull.headRefName })
  );
}

/** What the queue engine says of an open pull request this pass. */
interface QueueView {
  status(pull: { number: number; labels?: { name: string }[] }): QueueStatus;
  /** Reads GitHub's queue again, for the last look before a close. */
  reread(): void;
}

/**
 * The product queue engine with, for an engine whose pull request fields do
 * not show the queue (`github`), its queue read now: a close would take a
 * pull request out of that queue. Throws when the queue cannot be read.
 */
function queueView(run: Runner): QueueView {
  const engine = productQueueEngine(run);
  let entries: ReadonlyMap<number, QueueEntrySnapshot> | undefined;
  const read = () => {
    const snapshot = engine.readQueue?.();
    if (snapshot && !snapshot.ok) throw new Error(snapshot.error);
    entries = snapshot?.entries;
  };
  read();
  return {
    status: (pull) =>
      engine.status({
        repo: PRODUCT.repo,
        number: pull.number,
        labels: (pull.labels ?? []).map(({ name }) => name),
        ...(entries ? { queueEntry: entries.get(pull.number) ?? null } : {}),
      }),
    reread: read,
  };
}

/**
 * Queued, or asked to be: a posted queue request for this head counts
 * until the queue drops it, since Mergify labels a pull request `queued` only
 * once its checks pass, which can take hours (issue 505).
 */
const held = (
  deps: Deps,
  queue: QueueView,
  pull: { number: number; labels?: { name: string }[] },
  head: string,
) => {
  const qs = queue.status(pull);
  return (
    qs.kind === 'queued' ||
    qs.kind === 'checking' ||
    (qs.kind !== 'left' &&
      queueRequested(deps.root, pull.number, head, deps.now().getTime()))
  );
};

const inQueue = (deps: Deps, queue: QueueView, pull: Pull) =>
  held(deps, queue, pull, pull.head.sha);

function openOnBase(pull: Pull, number: number) {
  return (
    pull.number === number &&
    pull.state === 'open' &&
    !pull.merged &&
    !pull.merged_at &&
    pull.head.repo?.full_name === PRODUCT.repo &&
    typeof pull.head.ref === 'string' &&
    !productQueueEngine().isDraft({ branch: pull.head.ref }) &&
    SHA.test(pull.head.sha) &&
    pull.base?.ref === PRODUCT.base &&
    pull.base.repo?.full_name === PRODUCT.repo
  );
}

function pullRequestTrigger(checkout: string, commit: string, path: string) {
  const blob = checkoutGit(
    checkout,
    'ls-tree',
    commit,
    '--',
    `:(literal)${path}`,
  );
  if (!/^100(?:644|755) blob /.test(blob)) return undefined;
  const on = (
    parse(checkoutGit(checkout, 'show', `${commit}:${path}`)) as {
      on?: unknown;
    } | null
  )?.on;
  if (
    on === 'pull_request' ||
    (Array.isArray(on) && on.includes('pull_request'))
  )
    return null;
  if (on && typeof on === 'object' && Object.hasOwn(on, 'pull_request'))
    return (on as { pull_request?: PullTrigger | null }).pull_request;
  return undefined;
}

interface PullTrigger {
  types?: string[];
  paths?: unknown;
  'paths-ignore'?: unknown;
}

/**
 * A GitHub path filter pattern as a regular expression: `*` within one path
 * segment, `**` across segments, `[...]` a simple class and a leading `!`
 * handled by the caller. Null for any other syntax, which the caller treats as
 * matching, so an unmodelled filter refreshes as before.
 */
export function pathPattern(glob: string): RegExp | null {
  if (!glob || /[?+{}\\]/.test(glob)) return null;
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] !== '*') out += '[^/]*';
      else if (glob[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      const body = end < 0 ? '' : glob.slice(i + 1, end);
      if (!/^[\w.-]+$/.test(body)) return null;
      out += `[${body}]`;
      i = end;
    } else out += c.replace(/[.^$|()\]]/g, '\\$&');
  }
  try {
    return new RegExp(`^${out}$`);
  } catch {
    // A class such as `[z-a]` that no regular expression accepts.
    return null;
  }
}

/**
 * Whether a workflow with this `pull_request` trigger runs for a pull request
 * changing `files` (null: unknown), by its `paths` or `paths-ignore` filter.
 * Anything this reader cannot decide counts as running.
 */
export function triggerRuns(
  trigger: PullTrigger | null,
  files: readonly string[] | null,
): boolean {
  const paths = trigger?.paths;
  const ignore = trigger?.['paths-ignore'];
  if (paths === undefined && ignore === undefined) return true;
  if (files === null || !files.length) return true;
  if (paths !== undefined && ignore !== undefined) return true;
  const list = paths ?? ignore;
  if (!Array.isArray(list) || !list.every((one) => typeof one === 'string'))
    return true;
  const patterns = (list as string[]).map((one) => ({
    negated: one.startsWith('!'),
    pattern: pathPattern(one.startsWith('!') ? one.slice(1) : one),
  }));
  if (patterns.some(({ pattern }) => !pattern)) return true;
  // The last pattern that matches a file decides it, as in GitHub's filters.
  const matched = (file: string) => {
    let hit = false;
    for (const { negated, pattern } of patterns)
      if (pattern!.test(file)) hit = !negated;
    return hit;
  };
  return paths !== undefined
    ? files.some(matched)
    : files.some((file) => !matched(file));
}

function draftChecksRunOnReopen(checkout: string, base: string) {
  const trigger = pullRequestTrigger(
    checkout,
    base,
    '.github/workflows/draft-checks.yml',
  );
  return (
    trigger !== undefined &&
    (!trigger?.types || trigger.types.includes('reopened'))
  );
}

function changedPullWorkflows(checkout: string, before: string, after: string) {
  // Include changes that were reverted between two collect ticks. A PR opened
  // in that interval can still have the intermediate workflow in its test merge.
  const paths = checkoutGit(
    checkout,
    'log',
    '--first-parent',
    '--diff-merges=first-parent',
    '--no-renames',
    '--format=',
    '--name-only',
    '-z',
    `${before}..${after}`,
    '--',
    '.github/workflows/',
  ).split('\0');
  return [...new Set(paths)].filter(
    (path) =>
      PR_WORKFLOW_PATH.test(path) &&
      [before, after].some(
        (commit) => pullRequestTrigger(checkout, commit, path) !== undefined,
      ),
  );
}

type Api = <T>(path: string, ...args: string[]) => T;
type Save = () => void;
type State = ReturnType<typeof readRefreshState>;

function testMergeUsesWorkflows(
  api: Api,
  checkout: string,
  base: string,
  work: Pick<RefreshWork, 'workflows'>,
  pull: Pull,
  sha = pull.merge_commit_sha,
) {
  if (!sha || !SHA.test(sha)) return null;
  const { parents } = api<{ parents: { sha: string }[] }>(`git/commits/${sha}`);
  const mergeBase = parents[0]?.sha;
  if (
    parents.length !== 2 ||
    parents[1]?.sha !== pull.head.sha ||
    !mergeBase ||
    !SHA.test(mergeBase)
  )
    return null;
  return !checkoutGit(
    checkout,
    'diff',
    '--name-only',
    `${mergeBase}...${base}`,
    '--',
    ...work.workflows.map((path) => `:(literal)${path}`),
  );
}

const pullPath = (work: RefreshWork) => `pulls/${work.number}`;

/** The workflow change that queued the work, for the log. */
const cause = (work: RefreshWork) =>
  work.source
    ? 'a stale source check'
    : `${work.workflows.join(', ')}${work.range ? ` (${work.range.before.slice(0, 7)}..${work.range.after.slice(0, 7)})` : ''}`;

/**
 * The id of an unfinished Draft checks run on the pull request's head, or
 * null. A refresh closes the pull request, which cancels that run and starts
 * every job again, so it waits for the run to end.
 */
function unfinishedDraftRun(
  api: Api,
  pull: Pull,
  staleRun?: number,
): number | null {
  const query = new URLSearchParams({
    event: 'pull_request',
    head_sha: pull.head.sha,
    per_page: '20',
  });
  const { workflow_runs: runs } = api<{
    workflow_runs: { id: number; head_sha: string; status: string | null }[];
  }>(`actions/workflows/draft-checks.yml/runs?${query}`);
  if (!Array.isArray(runs)) throw new Error('unreadable Draft checks runs');
  const open = runs.find(
    (one) =>
      one.head_sha === pull.head.sha &&
      one.id !== staleRun &&
      one.status !== 'completed',
  );
  if (!open) return null;
  // Odd data must not let a close cancel the run: retry instead.
  if (!Number.isSafeInteger(open.id) || open.id <= 0)
    throw new Error('unreadable Draft checks run id');
  return open.id;
}

/** The files a pull request changes (both names of a rename), or null when unknown or past GitHub's 300-file filter limit. */
function changedFiles(api: Api, pull: Pull): string[] | null {
  const count = pull.changed_files;
  if (!Number.isSafeInteger(count) || count! < 0 || count! >= 300) return null;
  const files: string[] = [];
  let seen = 0;
  for (let page = 1; (page - 1) * 100 < count!; page++) {
    const rows = api<{ filename?: unknown; previous_filename?: unknown }[]>(
      `pulls/${pull.number}/files?per_page=100&page=${page}`,
    );
    if (!Array.isArray(rows)) return null;
    // `changed_files` counts rows; a rename adds two names to one row.
    seen += rows.length;
    for (const row of rows)
      for (const name of [row.filename, row.previous_filename])
        if (typeof name === 'string') files.push(name);
  }
  return seen >= count! ? files : null;
}

/**
 * Whether any changed workflow runs for this pull request: one whose
 * `pull_request` trigger has no path filter, or whose filter matches its
 * files. A workflow the base no longer runs on pull requests counts, since
 * dropping it changes the checks the test merge carries. So does one whose old
 * trigger ran on it: a landing that adds a path filter leaves the test merge
 * with the old run's result, which the refresh replaces.
 */
function workflowsApply(
  api: Api,
  checkout: string,
  base: string,
  work: RefreshWork,
  pull: Pull,
) {
  let files: string[] | null | undefined;
  const runs = (trigger: PullTrigger) =>
    triggerRuns(trigger, (files ??= changedFiles(api, pull)));
  return work.workflows.some((path) => {
    const trigger = pullRequestTrigger(checkout, base, path);
    if (trigger === undefined || trigger === null) return true;
    if (runs(trigger)) return true;
    if (!work.range) return false;
    // An old trigger that cannot be read counts as running.
    let before: PullTrigger | null | undefined;
    try {
      before = pullRequestTrigger(checkout, work.range.before, path);
    } catch {
      return true;
    }
    return before === null || (before !== undefined && runs(before));
  });
}
const setPullState = (api: Api, work: RefreshWork, state: 'open' | 'closed') =>
  api<Pull>(pullPath(work), '--method', 'PATCH', '-f', `state=${state}`);

function confirmCloseActor(run: Runner, work: RefreshWork, closedAt: string) {
  const query = `query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        timelineItems(last: 1, itemTypes: [CLOSED_EVENT, REOPENED_EVENT]) {
          nodes { __typename ... on ClosedEvent { createdAt actor { __typename ... on User { databaseId } } } }
        }
      }
    }
  }`;
  const [owner, repo] = PRODUCT.repo.split('/');
  const result = json<{
    data?: {
      repository?: {
        pullRequest?: {
          timelineItems?: {
            nodes?: {
              __typename?: string;
              createdAt?: string;
              actor?: { __typename?: string; databaseId?: number };
            }[];
          };
        };
      };
    };
  }>(run, 'gh', [
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
    '-F',
    `number=${work.number}`,
  ]);
  const event = result.data?.repository?.pullRequest?.timelineItems?.nodes?.[0];
  if (
    event?.__typename !== 'ClosedEvent' ||
    Date.parse(event.createdAt ?? '') !== Date.parse(closedAt)
  )
    throw new Error('close event not confirmed yet');
  const actor = event.actor;
  if (
    !actor?.__typename ||
    (actor.__typename === 'User' && !Number.isSafeInteger(actor.databaseId))
  )
    throw new Error('close actor not confirmed yet');
  return actor.__typename === 'User' && actor.databaseId === work.close!.actor;
}

function recordClose(work: RefreshWork, pull: Pull, save: Save) {
  const closedAt = closedTimestamp(pull);
  if (pull.number !== work.number || !closedAt)
    throw new Error('close not confirmed');
  work.close!.closedAt = closedAt;
  save();
}

function recoverClose(
  run: Runner,
  api: Api,
  state: State,
  work: RefreshWork,
  pull: Pull,
  save: Save,
  now: number,
) {
  const close = work.close!;
  if (pull.number !== work.number)
    throw new Error('incorrect pull request response');
  if (
    matchesRefreshClose(close, pull) &&
    (close.closedAt || confirmCloseActor(run, work, pull.closed_at!))
  ) {
    if (!close.closedAt) recordClose(work, pull, save);
    pull = setPullState(api, work, 'open');
    if (
      pull.number !== work.number ||
      pull.state !== 'open' ||
      pull.merged ||
      pull.merged_at
    )
      throw new Error('reopen not confirmed');
  }
  if (pull.state === 'open') {
    if (close.closedAt) {
      // Keep the exact closure visible to a collector racing the reopen response.
      state.closed[work.number] = close;
      if (openOnBase(pull, work.number)) {
        work.notice = { kind: 'reopened', head: pull.head.sha };
        // The reopen run can be superseded or end without its Pre-queue
        // checks, and Mergify then waits on it for good.
        if (!work.source)
          (state.verify ??= {})[work.number] = {
            head: pull.head.sha,
            at: now,
            merge: {
              workflows: work.workflows,
              base: state.base!,
              retry:
                work.retry?.head === pull.head.sha ? work.retry.run : undefined,
            },
          };
      }
    } else if (now <= close.requestedAt + CLOSE_WINDOW_MS) {
      // A timed-out write may still be in flight.
      throw new Error('close receipt still pending');
    }
  }
  delete work.close;
  save();
  return pull;
}

function reserveClose(
  deps: Deps,
  queue: QueueView,
  work: RefreshWork,
  pull: Pull,
  actor: number,
  save: Save,
) {
  const head = pull.head.sha;
  return withLock(join(deps.root, 'queue-commands.lock'), () => {
    // Under the lock queue commands are written with, so a request recorded
    // since the earlier look still holds the close, and with GitHub's queue
    // read again, so an admission since the pass's read does too.
    queue.reread();
    if (
      hasPendingQueueCommand(deps.root, work.number, head) ||
      inQueue(deps, queue, pull)
    )
      return false;
    work.close = { head, actor, requestedAt: deps.now().getTime() };
    save();
    return true;
  });
}

function queueWillRetest(
  deps: Deps,
  run: Runner,
  work: RefreshWork,
  head: string,
) {
  const engine = productQueueEngine();
  if (engine.kind === 'none' || !deps.approved?.(work.number, head))
    return false;
  try {
    const required =
      engine.kind === 'mergify'
        ? refreshChecks(deps.checkout, deps.base)
        : engine.requiredChecks().map((name) => ({ name, app: undefined }));
    if (!required.length || required.some((check) => !check.name.trim()))
      return false;
    const rollup = batchRollups(run, [work.number], {
      expectedHead: head,
    }).get(work.number);
    if (rollup?.head !== head) return false;
    return required.every(({ name, app }) => {
      const latest = latestRun(rollup.items, app, name);
      return latest?.status === 'COMPLETED' && latest.conclusion === 'SUCCESS';
    });
  } catch {
    // Incomplete settings or evidence leave the ordinary refresh in place.
    return false;
  }
}

function refreshOne(
  deps: Deps,
  queue: QueueView,
  run: Runner,
  api: Api,
  state: State,
  work: RefreshWork,
  save: Save,
  closeActor: () => number,
  observed?: Pull,
) {
  const { checkout, base } = deps;
  const read = () => api<Pull>(pullPath(work));
  let pull = observed ?? read();
  if (!openOnBase(pull, work.number)) return true;
  if (work.notice && work.notice.head !== pull.head.sha) delete work.notice;

  if (!work.notice) {
    if (inQueue(deps, queue, pull)) return false;
    if (work.retry && work.retry.head !== pull.head.sha) return true;
    // A retry needs a new run even if the merge has since caught up
    // and the old run passed every queue admission check.
    if (!work.retry && testMergeUsesWorkflows(api, checkout, base, work, pull))
      return true;
    // Decide first, so a pull request that is not refreshed never waits.
    if (!work.retry && !workflowsApply(api, checkout, base, work, pull)) {
      deps.out(
        `workflow-refresh: #${work.number} not refreshed: ${cause(work)} does not run on its changed files`,
      );
      return true;
    }
    const running = unfinishedDraftRun(
      api,
      pull,
      work.source ? undefined : work.retry?.run,
    );
    if (running !== null) {
      if (work.waiting !== running) {
        work.waiting = running;
        save();
        deps.out(
          `workflow-refresh: #${work.number} waits for Draft checks run ${running} to end before refreshing for ${cause(work)}`,
        );
      }
      return false;
    }
    if (!work.retry && queueWillRetest(deps, run, work, pull.head.sha)) {
      deps.out(
        `workflow-refresh: #${work.number} at ${pull.head.sha} not refreshed: approved and queue checks passed; the queue tests ${cause(work)}`,
      );
      return true;
    }
    const head = pull.head.sha;
    const merge = inspectDraftMerge(
      run,
      work.number,
      base,
      head,
      deps.scratch,
      checkout,
    );
    if (merge.state === 'unavailable')
      throw new Error('could not test the merge');
    const actor = merge.state === 'clean' ? closeActor() : undefined;
    const fresh = read();
    if (
      !openOnBase(fresh, work.number) ||
      fresh.head.sha !== head ||
      inQueue(deps, queue, fresh) ||
      (fresh.draft === true && !deps.approved?.(work.number, head)) ||
      (deps.fastLane !== undefined &&
        deps.fastLane(work.number, head, fresh.labels ?? []) !== false) ||
      fresh.merge_commit_sha !== pull.merge_commit_sha ||
      currentBase(api) !== base
    )
      return false;
    pull = fresh;

    if (
      merge.state === 'conflicts' ||
      (fresh.base?.sha === base && fresh.mergeable === false)
    )
      work.notice = { kind: 'conflicts', head };
    else {
      // A mergeable PR with no test merge SHA may still be getting its first run.
      if (!fresh.merge_commit_sha) return false;
      // A rerun asked since the first look keeps the head and run id.
      if (
        unfinishedDraftRun(
          api,
          fresh,
          work.source ? undefined : work.retry?.run,
        ) !== null
      )
        return false;
      if (
        actor === undefined ||
        !reserveClose(deps, queue, work, fresh, actor, save)
      )
        return false;
      const closed = setPullState(api, work, 'closed');
      // The successful PATCH receipt identifies this close even when the
      // server clock or head differs from the pre-write observation.
      recordClose(work, closed, save);
      pull = recoverClose(
        run,
        api,
        state,
        work,
        closed,
        save,
        deps.now().getTime(),
      );
    }
    save();
  }

  if (
    !work.notice ||
    !openOnBase(pull, work.number) ||
    pull.head.sha !== work.notice.head
  )
    return true;
  const subject = `${PRODUCT.repo}#${work.number} at ${work.notice.head}`;
  // A retry keeps the same claim and queue reservation. The builder
  // already received the reopen notice for this landing.
  if (work.retry && work.notice.kind === 'reopened') return true;
  const message =
    work.notice.kind === 'conflicts'
      ? `Draft checks refresh skipped for ${subject} because it conflicts with ${PRODUCT.base}. Merge ${PRODUCT.base}, resolve the conflicts, and push.`
      : `The factory reopened ${subject} to refresh GitHub's test merge. The factory will check which merge Draft checks used. The refresh kept its task claim.`;
  deps.out(
    `workflow-refresh: #${work.number} ${work.notice.kind} for ${cause(work)}`,
  );
  if (deps.notify(pull, message) === false)
    throw new Error('could not deliver the notice');
  return true;
}

/** The Draft checks job Mergify requires before a pull request queues. */
const PREQUEUE_JOB = 'Pre-queue checks';
/** How long after a reopen or rerun a missing run still counts as starting. */
const VERIFY_GRACE_MS = 10 * 60_000;
/** GitHub's clock may run behind ours by this much. */
const CLOCK_SLACK_MS = 60_000;
const VERIFY_BATCH = 5;
// Allow one extra batch of pull reads for waits, even on their first look.
const VERIFY_READ_LIMIT = 2 * VERIFY_BATCH;
/** How long a reopened pull request is checked before it is dropped. */
const VERIFY_MAX_MS = 24 * 60 * 60_000;

interface Job {
  id: number;
  name?: string;
  status?: string | null;
  conclusion?: string | null;
  steps?: { name?: string }[];
}

/**
 * The newest Draft checks run on the head, started since `since`, that has a
 * Pre-queue checks job ("(ignored label)" runs have none), with that job and
 * the run's other jobs; 'wait' while any Draft checks run on the head runs.
 */
function prequeueJob(
  api: Api,
  head: string,
  since: number,
  inspect?: (id: number, jobs: Job[], running: boolean) => boolean,
  previousRun?: number,
): { run: number; job: Job; others: Job[] } | 'wait' | null {
  const query = new URLSearchParams({
    event: 'pull_request',
    head_sha: head,
    per_page: '20',
  });
  // A rerun keeps its old id and creation date. A full page can hide a
  // newer attempt even when its last creation predates the reopen.
  const recent: { id: number; started: number; running: boolean }[] = [];
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    query.set('page', String(page));
    const { workflow_runs: runs, total_count: total } = api<{
      total_count?: number;
      workflow_runs: {
        id: number;
        head_sha: string;
        status: string | null;
        conclusion?: string | null;
        created_at?: string;
        run_started_at?: string;
      }[];
    }>(`actions/workflows/draft-checks.yml/runs?${query}`);
    if (!Array.isArray(runs)) throw new Error('unreadable Draft checks runs');
    for (const one of runs) {
      if (seen.has(one.id) || !Number.isSafeInteger(one.id) || one.id <= 0)
        return 'wait';
      seen.add(one.id);
      if (one.head_sha !== head) return 'wait';
      // Clock slack can put the first stale run inside the second
      // reopen's window. Its result must never satisfy the new hold.
      if (one.id === previousRun) continue;
      if (one.status !== 'completed' && !inspect) return 'wait';
      if (one.conclusion === 'skipped') continue;
      const started = Date.parse(one.run_started_at ?? one.created_at ?? '');
      if (!Number.isFinite(started)) return 'wait';
      if (started >= since - CLOCK_SLACK_MS)
        recent.push({
          id: one.id,
          started,
          running: one.status !== 'completed',
        });
      else if (one.status !== 'completed') return 'wait';
    }
    if (total === seen.size || (total === undefined && runs.length < 20)) break;
    if (runs.length !== 20 || page >= 50) return 'wait';
  }
  recent.sort((a, b) => b.started - a.started || b.id - a.id);
  // A fourth candidate might have the job. Retry an inconclusive read.
  for (const one of recent.slice(0, 3)) {
    const { jobs, total_count: count } = api<{
      jobs: Job[];
      total_count?: number;
    }>(`actions/runs/${one.id}/jobs?per_page=100`);
    if (!Array.isArray(jobs)) throw new Error('unreadable Draft checks jobs');
    if (count !== undefined ? count !== jobs.length : jobs.length >= 100)
      return 'wait';
    // A stale checkout decides the refresh even when this workflow
    // predates Pre-queue checks or still has other jobs running.
    if (inspect && !inspect(one.id, jobs, one.running)) return 'wait';
    if (recent.some((candidate) => candidate.running)) return 'wait';
    // A run whose every job skipped (the refresh's own close, an ignored
    // event) ran nothing: it is no run with the job.
    if (
      jobs.length &&
      jobs.every(
        (entry) =>
          entry.status === 'completed' && entry.conclusion === 'skipped',
      )
    )
      continue;
    const job = jobs.find((entry) => entry.name === PREQUEUE_JOB);
    if (
      job &&
      (job.status !== 'completed' ||
        !Number.isSafeInteger(job.id) ||
        job.id <= 0)
    )
      return 'wait';
    if (job)
      return {
        run: one.id,
        job,
        others: jobs.filter((entry) => entry !== job),
      };
  }
  return recent.length > 3 ? 'wait' : null;
}

/**
 * After a refresh reopened a pull request, see that its head ends with a
 * successful Pre-queue checks job, and rerun only what that needs, once per
 * head: the job alone when every other job of its run passed or was skipped,
 * otherwise the run's failed and cancelled jobs. A second miss, or no run
 * with the job to rerun, goes to the lead.
 */
function verifyPrequeue(
  deps: Deps,
  retries: Map<number, Pull>,
  run: Runner,
  api: Api,
  state: State,
  save: Save,
) {
  const now = deps.now().getTime();
  const say = (line: string) => deps.out(`workflow-refresh: ${line}`);
  // Never checked first, then the longest unchecked, so entries that stay put
  // cannot block the rest.
  const due = Object.entries(state.verify ?? {})
    .filter(([key]) => !state.work.some((work) => work.number === Number(key)))
    .sort(
      ([, a], [, b]) =>
        Number(a.checked !== undefined) - Number(b.checked !== undefined) ||
        (a.checked ?? a.at) - (b.checked ?? b.at),
    );
  let active = 0;
  let waiting = 0;
  for (const [key, verify] of due) {
    if (active === VERIFY_BATCH || active + waiting === VERIFY_READ_LIMIT)
      break;
    // Leave the remaining reads for potentially active entries. Skipped
    // pauses keep their place at the front of the next tick.
    if (verify.pausedAt !== undefined && waiting >= VERIFY_BATCH) continue;
    active++;
    const number = Number(key);
    const drop = () => {
      delete state.verify![key];
      save();
    };
    const expired = () =>
      now - verify.at - (verify.pausedMs ?? 0) > VERIFY_MAX_MS;
    const expire = () => {
      say(
        `#${number} ${PREQUEUE_JOB} check dropped: 24 hours of active verification`,
      );
      drop();
    };
    const previous = verify.checked ?? verify.at;
    verify.checked = now;
    save();
    try {
      const pull = api<Pull>(`pulls/${number}`);
      if (
        pull.number !== number ||
        pull.state !== 'open' ||
        pull.merged ||
        pull.merged_at ||
        pull.head?.sha !== verify.head
      ) {
        drop();
        continue;
      }
      if (
        pull.draft ||
        pull.labels?.some(({ name }) => name === FACTORY.holdLabel)
      ) {
        active--;
        waiting++;
        if (verify.pausedAt === undefined) {
          // A hold can span a gap in collector ticks. Only charge time
          // through the last observation on which the pull was eligible.
          verify.pausedAt = Math.max(previous, verify.rerun?.at ?? verify.at);
          save();
        }
        continue;
      }
      if (verify.pausedAt !== undefined) {
        verify.pausedMs =
          (verify.pausedMs ?? 0) + Math.max(0, now - verify.pausedAt);
        delete verify.pausedAt;
        save();
      }
      if (expired()) {
        expire();
        continue;
      }
      const since = verify.rerun?.at ?? verify.at;
      const inspect = (id: number, jobs: Job[], running: boolean) => {
        const evidence = verify.merge;
        if (!evidence) return true;
        if (evidence.checkedRun === undefined) {
          const finished = jobs.filter(
            (job) => job.status === 'completed' && job.conclusion !== 'skipped',
          );
          if (!finished.length || (running && !finished.some(hasCheckout)))
            return true;
          let sha: string | null = null;
          let current: boolean | null = null;
          let threw = false;
          try {
            sha = checkedOutMerge(run, number, finished);
            if (sha)
              current = testMergeUsesWorkflows(
                api,
                deps.checkout,
                evidence.base,
                evidence,
                pull,
                sha,
              );
          } catch {
            threw = true;
            // An unreadable log or commit leaves the ordinary checks in charge.
          }
          // While other jobs are still running, a base-only checkout job may
          // have finished before the job that checks out pull/N/merge.
          const checkedCount = finished.filter(
            (job) =>
              Number.isSafeInteger(job.id) &&
              job.id! > 0 &&
              (hasCheckout(job) || job.steps === undefined),
          ).length;
          if (
            running &&
            !threw &&
            sha === null &&
            checkedCount < MAX_CHECKOUT_LOGS
          )
            return true;
          if (current === null) {
            say(
              `#${number} merge unknown for Draft checks run ${id}; judging by checks alone`,
            );
            // Keep the previous stale run excluded even with no receipt.
            evidence.checkedRun = id;
          } else {
            evidence.checkedRun = id;
            if (!current && sha) evidence.stale = sha;
          }
          save();
        }
        if (evidence.stale && evidence.checkedRun === id) {
          if (!evidence.retry) {
            // Transfer the hold atomically. A fresh live merge cannot
            // change what the completed run already checked out.
            state.work.push({
              number,
              workflows: evidence.workflows,
              retry: { head: verify.head, run: id },
            });
            say(
              `#${number} Draft checks run ${id} used stale merge ${evidence.stale}; refreshing once more`,
            );
            retries.set(number, pull);
            drop();
          } else if (
            !verify.escalated &&
            deps.lead(
              `ESCALATE: ${PRODUCT.repo}#${number} at ${verify.head}: Draft checks run ${id} used stale merge ${evidence.stale} again after the workflow refresh. Check the merge before queueing.`,
            )
          ) {
            verify.escalated = true;
            save();
          }
          return false;
        }
        return true;
      };
      const found = prequeueJob(
        api,
        verify.head,
        since,
        verify.merge ? inspect : undefined,
        verify.merge?.retry,
      );
      if (found === 'wait') continue;

      if (
        found?.job.status === 'completed' &&
        found.job.conclusion === 'success'
      ) {
        say(
          `#${number} Pre-queue checks passed at ${verify.head.slice(0, 7)} after the refresh`,
        );
        drop();
        continue;
      }
      const pausedSince =
        (verify.pausedMs ?? 0) - (verify.rerun?.pausedMs ?? 0);
      if (!found && now - since - pausedSince < VERIFY_GRACE_MS) continue;
      const subject = `${PRODUCT.repo}#${number} at ${verify.head}`;
      if (verify.escalated) continue;
      if (verify.rerun || !found) {
        const message = `ESCALATE: ${subject} has no successful ${PREQUEUE_JOB} after the workflow refresh, so Mergify keeps it waiting, ${
          verify.rerun?.failed
            ? `GitHub refused the factory's one rerun of Draft checks run ${verify.rerun.run}`
            : verify.rerun
              ? `the factory reran it once in Draft checks run ${verify.rerun.run} and it ended ${found?.job.conclusion ?? 'without the job'}`
              : 'no Draft checks run since the reopen has the job to rerun'
        }, decide whether to rerun Draft checks (toggle the ${PRODUCT.labels.noTask} label) or push.`;
        if (deps.lead(message)) {
          say(`#${number} ${PREQUEUE_JOB} escalated to the lead`);
          // Delivery ends the alert, but a missing job or refused rerun
          // still leaves the previous green result visible on this head.
          verify.escalated = true;
          save();
        }
        continue;
      }
      const single = found.others.every(
        (job) =>
          job.status === 'completed' &&
          ['success', 'skipped', 'neutral'].includes(job.conclusion ?? ''),
      );
      const path = rerunPath(
        api,
        say,
        {
          repo: pull.head.repo?.full_name ?? '',
          workflow: 'draft-checks.yml',
          event: 'pull_request',
          branch: pull.head.ref,
          runId: found.run,
        },
        single ? { job: found.job.id } : 'failed',
      );
      if (!path) continue;
      // Record first: an ambiguous reply must not spend a second rerun.
      verify.rerun = {
        run: found.run,
        pausedMs: verify.pausedMs,
        ...(single ? { job: found.job.id } : {}),
        at: now,
      };
      save();
      const posted = run('gh', [
        'api',
        `repos/${PRODUCT.repo}/${path}`,
        '--method',
        'POST',
      ]);
      if (posted.code !== 0) {
        verify.rerun.failed = true;
        save();
      }
      const what = single
        ? `the ${PREQUEUE_JOB} job`
        : 'the failed and cancelled jobs';
      say(
        `#${number} ${posted.code === 0 ? 'reran' : 'could not rerun'} ${what} of Draft checks run ${found.run}: it ended ${found.job.conclusion ?? 'without a result'} after the refresh`,
      );
      if (posted.code === 0)
        deps.notify(
          pull,
          `The factory reran ${what} of Draft checks run ${found.run} for ${subject}: after the workflow refresh its ${PREQUEUE_JOB} ended ${found.job.conclusion ?? 'without a result'}, and Mergify requires it. Nothing to do unless it fails again.`,
        );
    } catch {
      if (verify.pausedAt === undefined && expired()) {
        expire();
        continue;
      }
      say(`#${number} could not check ${PREQUEUE_JOB}; will retry`);
    }
  }
}

const currentBase = (api: Api) =>
  api<{ object?: { sha?: string } }>(
    `git/ref/heads/${PRODUCT.base.split('/').map(encodeURIComponent).join('/')}`,
  ).object?.sha;

/** Runs from the collect tick under its own single-instance lock. */
export function refreshWorkflows(deps: Deps): boolean {
  const { root, checkout, base, out } = deps;
  const say = (line: string) => out(`workflow-refresh: ${line}`);
  const now = deps.now().getTime();
  const run: Runner = (command, args, options) =>
    deps.run(command, args, { timeoutMs: 15_000, ...options });
  const api: Api = (path, ...args) =>
    json(run, 'gh', ['api', `repos/${PRODUCT.repo}/${path}`, ...args]);
  let actor: number | undefined;
  const closeActor = () => {
    actor ??= json<{ id: number }>(run, 'gh', ['api', 'user']).id;
    if (!Number.isSafeInteger(actor) || actor <= 0)
      throw new Error('could not verify GitHub write identity');
    return actor;
  };
  try {
    if (!SHA.test(base)) throw new Error('invalid base SHA');
    const state = readRefreshState(root);
    const save = () => writeRefreshState(root, state);
    if (!state.base) {
      state.base = base;
      save();
    }
    if (!SHA.test(state.base)) throw new Error('invalid recorded base SHA');
    const recheck =
      (deps.sourceChecks ?? rechecks(CHECK_REQUEST))
        ? readRecheckState(root)
        : { pulls: {}, moved: undefined };
    const sourceRequests = new Map(
      Object.entries(recheck.pulls)
        .filter(
          ([, entry]) =>
            entry.refresh &&
            !entry.conflict &&
            !entry.ready &&
            entry.commit === recheck.moved?.commit,
        )
        .map(([key, entry]) => [Number(key), entry] as const),
    );
    const retries = new Map<number, Pull>();
    const verifying = new Set(
      Object.keys(state.verify ?? {}).filter(
        (key) => !state.work.some((work) => work.number === Number(key)),
      ),
    );
    if (verifying.size) {
      const limited = rateProblem(run);
      if (limited) say(limited);
      else verifyPrequeue(deps, retries, run, api, state, save);
    }
    if (state.base === base && !state.work.length && !sourceRequests.size)
      return true;

    // Restore any interrupted close before throttling, discovery or more closes.
    for (const work of state.work) {
      if (!work.close) continue;
      try {
        recoverClose(
          run,
          api,
          state,
          work,
          api<Pull>(pullPath(work)),
          save,
          now,
        );
      } catch {
        say(`#${work.number} could not confirm reopen; will retry`);
        return false;
      }
    }

    const canRefresh = draftChecksRunOnReopen(checkout, base);
    if (!canRefresh)
      state.work = state.work.filter((work) => work.notice || work.source);
    const workflows =
      state.base === base || !canRefresh
        ? []
        : changedPullWorkflows(checkout, state.base, base);
    if (!workflows.length && !state.work.length && !sourceRequests.size) {
      state.base = base;
      save();
      return true;
    }
    const limited = rateProblem(run);
    if (limited) {
      say(limited);
      return true;
    }
    if (currentBase(api) !== base) return true;
    const pulls = openPullsRest(run).filter(isProductPull);
    const queue = queueView(run);
    const byNumber = new Map(pulls.map((pull) => [pull.number, pull]));
    if (workflows.length) {
      for (const { number } of pulls) {
        const work = state.work.find((entry) => entry.number === number);
        const range = { before: state.base, after: base };
        if (work) {
          work.workflows = [...new Set([...work.workflows, ...workflows])];
          work.range = {
            before: work.range?.before ?? state.base,
            after: base,
          };
          // A newer landing cannot make the stale run eligible again.
          delete work.source;
          if (
            work.retry &&
            work.retry.head !== byNumber.get(number)?.headRefOid
          )
            delete work.retry;
          delete work.notice;
          // A push before this landing did not run its workflow: mark again.
          delete work.draft;
          delete work.lane;
        } else state.work.push({ number, workflows, range });
      }
    }
    // Workflow and source landings share the close receipt. A concurrent
    // workflow refresh can satisfy the same request without a second close.
    let sourceBudget = BATCH_SIZE;
    const ordered = [...sourceRequests];
    const start = ordered.findIndex(
      ([number]) => number > (state.sourceCursor ?? 0),
    );
    if (start > 0) ordered.push(...ordered.splice(0, start));
    for (const [number, entry] of ordered) {
      const listed = byNumber.get(number);
      if (
        !Number.isSafeInteger(number) ||
        number <= 0 ||
        !listed ||
        listed.headRefOid !== entry.head ||
        !entry.refresh ||
        !entry.staleRun ||
        !Number.isSafeInteger(entry.staleRun) ||
        entry.staleRun <= 0 ||
        !SHA.test(entry.commit)
      )
        continue;
      const closed = state.closed[number];
      if (
        closed?.head === entry.head &&
        closed.requestedAt >= entry.refresh &&
        closed.closedAt
      ) {
        // Reopening can rebuild the merge a second too late for its own run.
        // Read once per tick. The label run still has to prove what it used.
        try {
          if (now - Date.parse(closed.closedAt) >= MERGE_WAIT_MS) {
            finishSourceRefresh(root, number, entry.head, entry.refresh);
            continue;
          }
          if (sourceBudget === 0) continue;
          sourceBudget--;
          state.sourceCursor = number;
          const pull = api<Pull>(`pulls/${number}`);
          if (!openOnBase(pull, number) || pull.head.sha !== entry.head)
            continue;
          const merge = pull.merge_commit_sha;
          if (merge && includesLanding(run, merge, entry.head, entry.commit))
            finishSourceRefresh(root, number, entry.head, entry.refresh);
        } catch {
          say(`#${number} could not read the refreshed merge; will retry`);
        }
        continue;
      }
      // The reopen rebuilds the merge. A source request starts the
      // deciding checks by label even in a workflow without reopened.

      if (!state.work.some((work) => work.number === number))
        state.work.push({
          number,
          workflows: ['.github/workflows/draft-checks.yml'],
          retry: { head: entry.head, run: entry.staleRun },
          source: true,
        });
    }
    state.base = base;
    for (const [number, close] of Object.entries(state.closed))
      if (now - close.requestedAt > CLOSE_HISTORY_MS)
        delete state.closed[number];
    save();

    // A draft is refreshed only once it is approved: its next push picks up
    // the new workflow, and a reopen is a full Draft checks run (owner,
    // 2026-12-23: only run CI when it is needed).
    const unapprovedDraft = (number: number, isDraft: boolean, head: string) =>
      isDraft && !deps.approved?.(number, head);
    const kept: RefreshWork[] = [];
    let changed = false;
    const lane = new Set<number>();
    for (const work of state.work) {
      const listed = byNumber.get(work.number);
      const sourceRequest = sourceRequests.get(work.number);
      if (
        work.source &&
        !work.close &&
        !work.notice &&
        (!sourceRequest ||
          sourceRequest.head !== work.retry?.head ||
          sourceRequest.staleRun !== work.retry?.run ||
          listed?.headRefOid !== sourceRequest.head)
      ) {
        changed = true;
        continue;
      }
      const inLane =
        listed && !work.close
          ? deps.fastLane?.(work.number, listed.headRefOid, listed.labels)
          : false;
      if (inLane === undefined && deps.fastLane) {
        // Unknown this tick: no refresh, and asked again on the next.
        lane.add(work.number);
        kept.push(work);
        continue;
      }
      if (listed && inLane) {
        lane.add(work.number);
        if (work.lane !== listed.headRefOid) {
          work.lane = listed.headRefOid;
          changed = true;
          say(
            `#${work.number} not refreshed: it is a fast-lane revert, and a reopen would restart its Draft checks`,
          );
        }
        kept.push(work);
        continue;
      }
      if (work.lane) {
        delete work.lane;
        changed = true;
      }
      if (listed && work.draft && listed.headRefOid !== work.draft) {
        say(
          `#${work.number} not refreshed: its push to ${listed.headRefOid.slice(0, 8)} picked up ${cause(work)}`,
        );
        changed = true;
        continue;
      }
      if (
        listed &&
        !work.close &&
        !work.notice &&
        unapprovedDraft(work.number, listed.isDraft, listed.headRefOid) &&
        work.draft !== listed.headRefOid
      ) {
        work.draft = listed.headRefOid;
        changed = true;
        say(
          `#${work.number} not refreshed while it is an unapproved draft: its next push picks up ${cause(work)}`,
        );
      } else if (
        listed &&
        work.draft &&
        !unapprovedDraft(work.number, listed.isDraft, listed.headRefOid)
      ) {
        delete work.draft;
        changed = true;
      }
      kept.push(work);
    }
    state.work = kept;
    if (changed) save();
    const batch = state.work
      .filter((work) => {
        // A held pull request, a fast-lane revert or an unapproved draft
        // takes no batch slot and no pull read.
        if (verifying.has(String(work.number)) && !retries.has(work.number))
          return false;
        const listed = byNumber.get(work.number);
        return (
          !listed ||
          (!held(deps, queue, listed, listed.headRefOid) &&
            !lane.has(work.number) &&
            !unapprovedDraft(work.number, listed.isDraft, listed.headRefOid))
        );
      })
      .slice(0, BATCH_SIZE);
    let ok = true;
    for (const work of batch) {
      let done = false;
      try {
        done = refreshOne(
          deps,
          queue,
          run,
          api,
          state,
          work,
          save,
          closeActor,
          retries.get(work.number),
        );
        const source = sourceRequests.get(work.number);
        if (
          done &&
          work.source &&
          work.notice?.kind === 'conflicts' &&
          source?.refresh &&
          source.head === work.notice.head
        )
          finishSourceRefresh(
            root,
            work.number,
            source.head,
            source.refresh,
            'conflicts',
          );
      } catch {
        say(`#${work.number} could not finish; will retry`);
        ok = false;
      }
      // Rotate deferred work so an unavailable PR cannot starve later ones.
      state.work = state.work.filter((entry) => entry !== work);
      if (!done) state.work.push(work);
      save();
      if (work.close) break;
    }
    return ok;
  } catch {
    say(
      'could not read the product base, pull requests, merge queue or refresh state',
    );
    return false;
  }
}
