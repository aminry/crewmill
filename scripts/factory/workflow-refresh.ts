import { join } from 'node:path';
import { parse } from 'yaml';
import { withLock } from './lock.ts';
import { hasPendingQueueCommand } from './queue-command.ts';
import {
  openPullsRest,
  rateProblem,
  type ListedPull,
} from './collectors/github.ts';
import { inspectDraftMerge } from './pr-conflict-paths.ts';
import { PRODUCT } from './project.ts';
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
const CLOSE_HISTORY_MS = 60 * 60_000;

interface Pull extends PullClosure {
  body?: string | null;
  merge_commit_sha?: string | null;
  mergeable?: boolean | null;
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base?: { sha?: string; ref: string; repo?: { full_name: string } | null };
  labels?: { name: string }[];
}

interface Deps {
  root: string;
  checkout: string;
  scratch?: string;
  /** The trusted product checkout's current default-branch commit. */
  base: string;
  run: Runner;
  now: () => Date;
  notify: (pull: Pull, message: string) => boolean | 'absent';
  out: (line: string) => void;
}

function isProductPull(pull: ListedPull) {
  return (
    Number.isSafeInteger(pull.number) &&
    pull.number > 0 &&
    !pull.foreignHead &&
    pull.baseRefName === PRODUCT.base &&
    !pull.headRefName.startsWith(PRODUCT.mergeQueue.branchPrefix)
  );
}

const queued = (pull: { labels?: { name: string }[] }) =>
  pull.labels?.some(({ name }) => name === 'queued');

function openOnBase(pull: Pull, number: number) {
  return (
    pull.number === number &&
    pull.state === 'open' &&
    !pull.merged &&
    !pull.merged_at &&
    pull.head.repo?.full_name === PRODUCT.repo &&
    typeof pull.head.ref === 'string' &&
    !pull.head.ref.startsWith(PRODUCT.mergeQueue.branchPrefix) &&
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
    return (on as { pull_request?: { types?: string[] } | null }).pull_request;
  return undefined;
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
  work: RefreshWork,
  pull: Pull,
) {
  const sha = pull.merge_commit_sha;
  if (!sha || !SHA.test(sha)) return false;
  const { parents } = api<{ parents: { sha: string }[] }>(`git/commits/${sha}`);
  const mergeBase = parents[0]?.sha;
  return (
    parents.length === 2 &&
    parents[1]?.sha === pull.head.sha &&
    mergeBase &&
    SHA.test(mergeBase) &&
    !checkoutGit(
      checkout,
      'diff',
      '--name-only',
      mergeBase,
      base,
      '--',
      ...work.workflows.map((path) => `:(literal)${path}`),
    )
  );
}

const pullPath = (work: RefreshWork) => `pulls/${work.number}`;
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
      if (openOnBase(pull, work.number))
        work.notice = { kind: 'reopened', head: pull.head.sha };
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
  work: RefreshWork,
  head: string,
  actor: number,
  save: Save,
) {
  return withLock(join(deps.root, 'queue-commands.lock'), () => {
    if (hasPendingQueueCommand(deps.root, work.number, head)) return false;
    work.close = { head, actor, requestedAt: deps.now().getTime() };
    save();
    return true;
  });
}

function refreshOne(
  deps: Deps,
  run: Runner,
  api: Api,
  state: State,
  work: RefreshWork,
  save: Save,
  closeActor: () => number,
) {
  const { checkout, base } = deps;
  const read = () => api<Pull>(pullPath(work));
  let pull = read();
  if (!openOnBase(pull, work.number)) return true;
  if (work.notice && work.notice.head !== pull.head.sha) delete work.notice;

  if (!work.notice) {
    if (queued(pull)) return false;
    if (testMergeUsesWorkflows(api, checkout, base, work, pull)) return true;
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
      queued(fresh) ||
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
      if (actor === undefined || !reserveClose(deps, work, head, actor, save))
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
  const message =
    work.notice.kind === 'conflicts'
      ? `Draft checks refresh skipped for ${subject} because it conflicts with ${PRODUCT.base}. Merge ${PRODUCT.base}, resolve the conflicts, and push.`
      : `The factory reopened ${subject} to refresh GitHub's test merge. GitHub starts Draft checks from the updated workflow when the PR is mergeable. The refresh kept its task claim.`;
  deps.out(`workflow-refresh: #${work.number} ${work.notice.kind}`);
  if (deps.notify(pull, message) === false)
    throw new Error('could not deliver the notice');
  return true;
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
      return true;
    }
    if (!SHA.test(state.base)) throw new Error('invalid recorded base SHA');
    if (state.base === base && !state.work.length) return true;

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
    if (!canRefresh) state.work = state.work.filter((work) => work.notice);
    const workflows =
      state.base === base || !canRefresh
        ? []
        : changedPullWorkflows(checkout, state.base, base);
    if (!workflows.length && !state.work.length) {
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
    const byNumber = new Map(pulls.map((pull) => [pull.number, pull]));
    if (workflows.length) {
      for (const { number } of pulls) {
        const work = state.work.find((entry) => entry.number === number);
        if (work) {
          work.workflows = [...new Set([...work.workflows, ...workflows])];
          delete work.notice;
        } else state.work.push({ number, workflows });
      }
    }
    state.base = base;
    for (const [number, close] of Object.entries(state.closed))
      if (now - close.requestedAt > CLOSE_HISTORY_MS)
        delete state.closed[number];
    save();

    const batch = state.work
      .filter((work) => !queued(byNumber.get(work.number) ?? {}))
      .slice(0, BATCH_SIZE);
    let ok = true;
    for (const work of batch) {
      let done = false;
      try {
        done = refreshOne(deps, run, api, state, work, save, closeActor);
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
    say('could not read the product base, pull requests or refresh state');
    return false;
  }
}
