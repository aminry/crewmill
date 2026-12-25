// The `github` merge-queue engine: GitHub's own merge queue behind
// MergeQueueEngine. It admits a head with GraphQL `enqueuePullRequest` and the
// expected head, takes one out with `dequeuePullRequest`, reads the queue from
// `mergeQueue.entries` and a pull request's place from `mergeQueueEntry`, and
// tells a queue landing by the queue's own `RemovedFromMergeQueueEvent` with
// reason `merged`: GitHub records the enqueuer, not a bot, as `merged_by`.
// The queue is on while a ruleset's `merge_queue` rule applies to the base.
// GitHub's queue does not look at the hold label or the pull request's text,
// so the merge job takes out a queued pull request that fails its rules
// (`enforcesPullRules: false`).
import type { GitHubLandingQueue } from '../project-types.ts';
import type { RunResult, Runner } from '../runner.ts';
import type { SetupContext } from '../setup/step.ts';
import {
  firstLine,
  noOpRunner,
  plainReason,
  serverError,
  validateEngineTarget,
  validEngineRepo,
  type AdmitResult,
  type DequeueResult,
  type DraftRef,
  type FreezeResult,
  type FreezeState,
  type MergeQueueEngine,
  type PullRef,
  type QueueEntrySnapshot,
  type QueueMode,
  type QueueNotices,
  type QueueSnapshot,
  type QueueStatus,
  type StatusOptions,
} from './engine.ts';
import { readFreezeState, writeFreezeVariable } from './variables.ts';

/** How long an admission may go without GitHub holding it before it is admitted once more. */
export const GITHUB_ACK_MS = 5 * 60_000;
/** The queue's own actor on its timeline events (with and without the app suffix). */
export const GITHUB_QUEUE_ACTORS: readonly string[] = [
  'github-merge-queue',
  'github-merge-queue[bot]',
];
/** Entries read per page of the queue, and the most pages one read takes. */
export const QUEUE_PAGE = 100;
export const QUEUE_PAGES = 5;

const SHA = /^[0-9a-f]{40}$/;
const LOGIN = /^[A-Za-z0-9_[\]-]{1,64}$/;
const short = (sha: string) => (SHA.test(sha) ? sha.slice(0, 8) : 'unknown');
const safeSha = (sha: unknown) =>
  typeof sha === 'string' && SHA.test(sha) ? sha : 'an unknown commit';
const safeLogin = (login: unknown) =>
  typeof login === 'string' && LOGIN.test(login) ? login : 'an unknown login';

export const githubQueueNotices: QueueNotices = {
  queued: (url, head, base) =>
    `${url} at ${short(head)} is in GitHub's merge queue: GitHub tests it on top of ${base} and any pull requests ahead of it, then lands it. Do not push to it or edit its description: a push takes it out of the queue, and the description is what lands. Put later links in an issue comment. The factory messages you when it lands or leaves the queue.`,
  dequeued: (url, head, base, reason) =>
    `${url} at ${short(head)} left GitHub's merge queue (${reason}). The factory does not queue this head again. Fix the cause and push; for a conflict, or a failure you have filed as flaky, merge ${base} into the branch and push. The factory queues the new head once its CI passes and its approvals carry or are given again.`,
  repeated: (message) => `INCIDENT Repeated dequeue: ${message}`,
  ownerless: (message) => `INCIDENT No live PR owner: ${message}`,
  withdrawn: (url, head, why) =>
    `${url} at ${short(head)} was taken out of GitHub's merge queue: ${plainReason(why, 'approval no longer holds')}. The factory queues it again once its approvals hold on its head.`,
  unadmitted: (url, head, why) =>
    `INCIDENT ${url} at ${short(head)} was in GitHub's merge queue without the factory's admission (${plainReason(why, 'admission rules not met')}). The factory took it out of the queue. Find who queued it: only the merge job queues this repository's pull requests.`,
  movedInQueue: (url, admitted, head) =>
    `INCIDENT ${url} was in GitHub's merge queue at ${short(head)}, not at ${short(admitted)}, the head the factory admitted. The factory took it out of the queue. Check what was pushed after admission.`,
  bypass: (url, sha, base, by) =>
    `INCIDENT ${url} landed on ${base} as ${safeSha(sha)}, merged by ${safeLogin(by)}, outside the factory's queue admission. Check that G5 and, where needed, G6 approved what landed, and revert it within 15 minutes if not.`,
  headMoved: (url, admitted, landed) =>
    `INCIDENT ${url} landed at ${short(landed)}, not at ${short(admitted)}, the head the factory admitted to the merge queue. Check what landed.`,
  unanswered: (url) =>
    `GitHub's merge queue did not hold ${url} within ${GITHUB_ACK_MS / 60_000} minutes of the factory's admission. The factory admits it once more if it still passes every merge rule; check the queue if GitHub does not hold that either.`,
  dequeueFailure: () => "could not take it out of GitHub's merge queue",
  stackDequeueHint:
    'take that stack out of the merge queue from the top and queue it again in order',
  draftWait: (draftNumber) =>
    `your pull request is in GitHub's merge queue (group ${draftNumber}): the queue page shows its state`,
};

type GraphQLResult<T> =
  { ok: true; data: T } | { ok: false; error: string; serverError: boolean };

/** One GraphQL request through `gh api graphql`, with typed variables. */
function graphql<T>(
  run: Runner,
  query: string,
  variables: Record<string, string | number>,
): GraphQLResult<T> {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [name, value] of Object.entries(variables))
    args.push(
      typeof value === 'number' ? '-F' : '-f',
      `${name}=${String(value)}`,
    );
  const result: RunResult = run('gh', args);
  if (result.code !== 0)
    return {
      ok: false,
      error: firstLine(result.stderr) || `exit ${result.code}`,
      serverError: serverError(result),
    };
  try {
    const parsed = JSON.parse(result.stdout) as {
      data?: unknown;
      errors?: { message?: unknown }[];
    };
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0)
      return {
        ok: false,
        error: plainReason(parsed.errors[0]?.message, 'GraphQL error'),
        serverError: false,
      };
    if (!parsed.data || typeof parsed.data !== 'object')
      return {
        ok: false,
        error: 'GraphQL returned no data',
        serverError: false,
      };
    return { ok: true, data: parsed.data as T };
  } catch {
    return { ok: false, error: 'GraphQL returned no JSON', serverError: false };
  }
}

interface EntryNode {
  state?: unknown;
  enqueuedAt?: unknown;
  headCommit?: { oid?: unknown } | null;
}

interface TimelineNode {
  __typename?: unknown;
  createdAt?: unknown;
  reason?: unknown;
  actor?: { login?: unknown } | null;
  beforeCommit?: { oid?: unknown } | null;
}

interface PullNode {
  id?: unknown;
  number?: unknown;
  state?: unknown;
  merged?: unknown;
  mergedAt?: unknown;
  mergedBy?: { login?: unknown } | null;
  headRefOid?: unknown;
  mergeCommit?: { oid?: unknown } | null;
  mergeQueueEntry?: EntryNode | null;
  timelineItems?: { nodes?: (TimelineNode | null)[] | null } | null;
}

type PullData = { repository?: { pullRequest?: PullNode | null } | null };

const PULL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id number state merged mergedAt mergedBy { login } headRefOid
      mergeCommit { oid }
      mergeQueueEntry { state enqueuedAt headCommit { oid } }
      timelineItems(last: 20, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes {
          __typename
          ... on AddedToMergeQueueEvent { createdAt actor { login } }
          ... on RemovedFromMergeQueueEvent { createdAt reason actor { login } beforeCommit { oid } }
        }
      }
    }
  }
}`;

const QUEUE_QUERY = `query($owner: String!, $name: String!, $branch: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: $branch) {
      entries(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { state headCommit { oid } pullRequest { number headRefOid } }
      }
    }
  }
}`;

const ENQUEUE = `mutation($id: ID!, $head: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) {
    mergeQueueEntry { state enqueuedAt headCommit { oid } }
  }
}`;

const DEQUEUE = `mutation($id: ID!) {
  dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { state } }
}`;

/** A queue entry's state as the engine reports it. */
export function entryState(state: unknown): QueueEntrySnapshot['state'] | null {
  if (state === 'QUEUED') return 'queued';
  if (
    state === 'AWAITING_CHECKS' ||
    state === 'MERGEABLE' ||
    state === 'UNMERGEABLE' ||
    state === 'LOCKED'
  )
    return 'checking';
  return null;
}

const isQueueActor = (login: unknown) =>
  typeof login === 'string' && GITHUB_QUEUE_ACTORS.includes(login);

/** GitHub's removal reason (`failed_checks`), kept to plain words for a notice. */
export function removalReason(reason: unknown): string {
  return plainReason(
    typeof reason === 'string' ? reason.replace(/_/g, ' ') : reason,
  );
}

/** Whether the pull request's timeline shows the queue itself merged it. */
export function landedByQueue(pull: PullNode): boolean {
  const merge = pull.mergeCommit?.oid;
  return (pull.timelineItems?.nodes ?? []).some(
    (event) =>
      event?.__typename === 'RemovedFromMergeQueueEvent' &&
      event.reason === 'merged' &&
      isQueueActor(event.actor?.login) &&
      (typeof merge !== 'string' ||
        typeof event.beforeCommit?.oid !== 'string' ||
        event.beforeCommit.oid === merge),
  );
}

export interface GitHubEngineOptions {
  repo: string;
  base: string;
  config: GitHubLandingQueue;
  requiredChecks: readonly string[];
  run?: Runner;
}

export function createGitHubEngine(
  options: GitHubEngineOptions,
): MergeQueueEngine {
  const run = options.run ?? noOpRunner;
  const { config } = options;
  const checks = [...options.requiredChecks];
  const [owner = '', name = ''] = options.repo.split('/');
  /** Landings are final, so one read of a merged pull request serves the pass. */
  const landings = new Map<number, QueueStatus>();

  const readPull = (number: number): GraphQLResult<PullNode> => {
    const read = graphql<PullData>(run, PULL_QUERY, { owner, name, number });
    if (!read.ok) return read;
    const pull = read.data.repository?.pullRequest;
    if (!pull || pull.number !== number || typeof pull.id !== 'string')
      return {
        ok: false,
        error: `pull request ${number} was not found`,
        serverError: false,
      };
    return { ok: true, data: pull };
  };

  const landedStatus = (pull: PullRef, node: PullNode): QueueStatus => ({
    kind: 'landed',
    byEngine: landedByQueue(node),
    head: typeof node.headRefOid === 'string' ? node.headRefOid : pull.head,
    sha:
      typeof node.mergeCommit?.oid === 'string'
        ? node.mergeCommit.oid
        : (pull.mergeCommitSha ?? null),
    mergedBy:
      typeof node.mergedBy?.login === 'string'
        ? node.mergedBy.login
        : (pull.mergedBy ?? null),
    mergedAt:
      typeof node.mergedAt === 'string'
        ? node.mergedAt
        : (pull.mergedAt ?? null),
  });

  const readQueueMode = (): QueueMode => {
    if (!validEngineRepo(options.repo))
      return {
        kind: 'unreadable',
        reason: 'engine repository name is invalid',
      };
    const rules = run('gh', [
      'api',
      `repos/${options.repo}/rules/branches/${encodeURIComponent(options.base)}?per_page=100`,
    ]);
    if (rules.code !== 0)
      return {
        kind: 'unreadable',
        reason: `could not read the rules of ${options.base}: ${firstLine(rules.stderr)}`,
      };
    let rule: { type?: unknown; ruleset_id?: unknown } | undefined;
    try {
      const parsed = JSON.parse(rules.stdout) as unknown;
      if (!Array.isArray(parsed))
        return {
          kind: 'unreadable',
          reason: `the rules of ${options.base} are not a list`,
        };
      rule = (parsed as { type?: unknown; ruleset_id?: unknown }[]).find(
        (one) => one?.type === 'merge_queue',
      );
    } catch {
      return {
        kind: 'unreadable',
        reason: `the rules of ${options.base} are not JSON`,
      };
    }
    if (!rule) return { kind: 'off' };
    if (!Number.isSafeInteger(rule.ruleset_id))
      return {
        kind: 'unreadable',
        reason: 'the merge queue rule names no ruleset',
      };
    const ruleset = run('gh', [
      'api',
      `repos/${options.repo}/rulesets/${String(rule.ruleset_id)}`,
    ]);
    let since = Number.NaN;
    if (ruleset.code === 0) {
      try {
        since = Date.parse(
          String(
            (JSON.parse(ruleset.stdout) as { updated_at?: unknown }).updated_at,
          ),
        );
      } catch {
        since = Number.NaN;
      }
    }
    if (!Number.isFinite(since))
      return {
        kind: 'unreadable',
        reason: `could not read when the merge queue ruleset ${String(rule.ruleset_id)} changed`,
      };
    return {
      kind: 'on',
      since,
      freeze: config.freezeVariable
        ? readFreezeState(run, options.repo, config.freezeVariable)
        : { kind: 'off' },
    };
  };

  return {
    kind: 'github',
    requiresCurrentBase: false,
    enforcesPullRules: false,
    takesForks: false,
    branchPrefix: config.branchPrefix,
    notices: githubQueueNotices,

    admit(pull: PullRef, head: string): AdmitResult {
      const invalid = validateEngineTarget(options.repo, pull, { head });
      if (invalid)
        return { kind: 'failed', error: invalid, serverError: false };
      const read = readPull(pull.number);
      if (!read.ok)
        return {
          kind: 'failed',
          error: read.error,
          serverError: read.serverError,
        };
      const node = read.data;
      // Merged since the merge job read it: the closed read audits that landing.
      if (node.merged === true)
        return { kind: 'moved', reason: 'it was merged' };
      if (node.state !== 'OPEN')
        return { kind: 'moved', reason: 'it is not open' };
      if (node.headRefOid !== head)
        return { kind: 'moved', reason: 'its head moved' };
      // An earlier admission whose answer was lost: already held at this head.
      if (node.mergeQueueEntry && entryState(node.mergeQueueEntry.state))
        return {
          kind: 'queued',
          ...(typeof node.mergeQueueEntry.enqueuedAt === 'string'
            ? { createdAt: node.mergeQueueEntry.enqueuedAt }
            : {}),
        };
      const queued = graphql<{
        enqueuePullRequest?: { mergeQueueEntry?: EntryNode | null } | null;
      }>(run, ENQUEUE, { id: node.id as string, head });
      if (!queued.ok)
        return {
          kind: 'failed',
          error: queued.error,
          serverError: queued.serverError,
        };
      const entry = queued.data.enqueuePullRequest?.mergeQueueEntry;
      if (!entry || !entryState(entry.state))
        return {
          kind: 'failed',
          error: 'GitHub returned no merge queue entry',
          serverError: false,
        };
      return {
        kind: 'queued',
        ...(typeof entry.enqueuedAt === 'string'
          ? { createdAt: entry.enqueuedAt }
          : {}),
      };
    },

    dequeue(pull: PullRef): DequeueResult {
      const invalid = validateEngineTarget(options.repo, pull);
      if (invalid) return { ok: false, error: invalid };
      const read = readPull(pull.number);
      if (!read.ok) return { ok: false, error: read.error };
      // Already out (GitHub took it out, or it landed): nothing to do.
      if (!read.data.mergeQueueEntry) return { ok: true };
      const dequeued = graphql<unknown>(run, DEQUEUE, {
        id: read.data.id as string,
      });
      if (!dequeued.ok) return { ok: false, error: dequeued.error };
      return { ok: true };
    },

    readQueue(): QueueSnapshot {
      if (!validEngineRepo(options.repo))
        return { ok: false, error: 'engine repository name is invalid' };
      const entries = new Map<number, QueueEntrySnapshot>();
      let after: string | undefined;
      for (let page = 0; page < QUEUE_PAGES; page += 1) {
        const read = graphql<{
          repository?: {
            mergeQueue?: {
              entries?: {
                pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
                nodes?: ({
                  state?: unknown;
                  headCommit?: { oid?: unknown } | null;
                  pullRequest?: {
                    number?: unknown;
                    headRefOid?: unknown;
                  } | null;
                } | null)[];
              } | null;
            } | null;
          } | null;
        }>(run, QUEUE_QUERY, {
          owner,
          name,
          branch: options.base,
          first: QUEUE_PAGE,
          ...(after !== undefined ? { after } : {}),
        });
        if (!read.ok)
          return {
            ok: false,
            error: `could not read the merge queue: ${read.error}`,
          };
        if (!read.data.repository)
          return { ok: false, error: `${options.repo} was not found` };
        // No queue for the base: nothing is queued.
        const queue = read.data.repository.mergeQueue;
        if (!queue) return { ok: true, entries };
        const listed = queue.entries;
        if (!listed || !Array.isArray(listed.nodes))
          return { ok: false, error: 'the merge queue entries are not a list' };
        for (const node of listed.nodes) {
          const number = node?.pullRequest?.number;
          const state = entryState(node?.state);
          if (!Number.isSafeInteger(number) || !state)
            return {
              ok: false,
              error: 'a merge queue entry could not be read',
            };
          const head = node?.pullRequest?.headRefOid;
          entries.set(number as number, {
            state,
            ...(typeof head === 'string' ? { head } : {}),
          });
        }
        if (listed.pageInfo?.hasNextPage !== true) return { ok: true, entries };
        if (typeof listed.pageInfo.endCursor !== 'string')
          return {
            ok: false,
            error: 'the merge queue has no next page cursor',
          };
        after = listed.pageInfo.endCursor;
      }
      return {
        ok: false,
        error: `the merge queue holds more than ${QUEUE_PAGE * QUEUE_PAGES} entries`,
      };
    },

    status(pull: PullRef, statusOptions?: StatusOptions): QueueStatus {
      if (!statusOptions?.inspect) {
        if (pull.merged === true)
          return (
            landings.get(pull.number) ?? {
              kind: 'landed',
              byEngine: false,
              head: pull.head,
              sha: pull.mergeCommitSha,
              mergedBy: pull.mergedBy,
              mergedAt: pull.mergedAt,
            }
          );
        if (pull.queueEntry) return { kind: pull.queueEntry.state };
        return { kind: 'absent' };
      }

      const invalid = validateEngineTarget(options.repo, pull);
      if (invalid) return { kind: 'unreadable', error: invalid };
      const known = landings.get(pull.number);
      if (known) return known;
      // The pass's read of the queue already holds it: no further request.
      if (pull.merged !== true && pull.queueEntry)
        return pull.queueEntry.state === 'checking'
          ? { kind: 'checking' }
          : { kind: 'queued', acked: true };
      const read = readPull(pull.number);
      if (!read.ok)
        return {
          kind: 'unreadable',
          error: read.error,
          ...(statusOptions.acked ? { acked: true } : {}),
        };
      const node = read.data;
      if (node.merged === true) {
        const landed = landedStatus(pull, node);
        landings.set(pull.number, landed);
        return landed;
      }
      const state = node.mergeQueueEntry
        ? entryState(node.mergeQueueEntry.state)
        : null;
      if (state === 'checking') return { kind: 'checking' };
      if (state === 'queued') return { kind: 'queued', acked: true };
      if (node.state !== 'OPEN')
        return { kind: 'absent', acked: Boolean(statusOptions.acked) };

      const since = statusOptions.since;
      if (typeof since !== 'number' || !Number.isFinite(since))
        return {
          kind: 'unreadable',
          error: 'missing or invalid admission timestamp',
        };
      // The latest queue event since admission says what became of it.
      const latest = (node.timelineItems?.nodes ?? [])
        .filter(
          (event): event is TimelineNode =>
            (event?.__typename === 'AddedToMergeQueueEvent' ||
              event?.__typename === 'RemovedFromMergeQueueEvent') &&
            Date.parse(String(event.createdAt)) >= since - 60_000,
        )
        .at(-1);
      if (latest?.__typename === 'RemovedFromMergeQueueEvent') {
        // Merged by the queue a moment ago: the closed read settles it.
        if (latest.reason === 'merged') return { kind: 'absent', acked: true };
        return { kind: 'left', reason: removalReason(latest.reason) };
      }
      if (latest?.__typename === 'AddedToMergeQueueEvent')
        return { kind: 'absent', acked: true };
      return { kind: 'absent', acked: Boolean(statusOptions.acked) };
    },

    isDraft(ref: DraftRef): boolean {
      // GitHub's queue branches have no pull request: one with an author is a
      // look-alike from somebody else.
      if ('author' in ref) return false;
      return (
        Boolean(config.branchPrefix) &&
        typeof ref.branch === 'string' &&
        ref.branch.startsWith(config.branchPrefix)
      );
    },

    requiredChecks() {
      return [...checks];
    },

    freeze(on: boolean): FreezeResult {
      if (!validEngineRepo(options.repo))
        return { ok: false, error: 'engine repository name is invalid' };
      if (!config.freezeVariable)
        return {
          ok: false,
          error: 'no freeze variable is configured for this merge queue',
        };
      return writeFreezeVariable(run, options.repo, config.freezeVariable, on);
    },

    freezeState(): FreezeState {
      if (!validEngineRepo(options.repo))
        return {
          kind: 'unreadable',
          reason: 'engine repository name is invalid',
        };
      return config.freezeVariable
        ? readFreezeState(run, options.repo, config.freezeVariable)
        : { kind: 'off' };
    },

    mode: readQueueMode,

    setup: {
      async detect(context?: SetupContext) {
        const current = context?.run
          ? createGitHubEngine({ ...options, run: context.run }).mode()
          : readQueueMode();
        const stateText =
          current.kind === 'on'
            ? `on (a merge queue rule applies to ${options.base}, freeze ${current.freeze.kind})`
            : current.kind === 'off'
              ? `off (no merge queue rule applies to ${options.base})`
              : `unreadable (${current.reason})`;
        return {
          lines: [`merge queue engine: github (${options.repo}, ${stateText})`],
          facts: {
            engine: 'github',
            repo: options.repo,
            base: options.base,
            branchPrefix: config.branchPrefix,
            mode: current.kind,
          },
        };
      },
      plan() {
        return [];
      },
      async test(context?: SetupContext) {
        const current = context?.run
          ? createGitHubEngine({ ...options, run: context.run }).mode()
          : readQueueMode();
        if (current.kind === 'unreadable')
          return [
            {
              name: 'merge queue (github)',
              ok: false,
              lines: [current.reason],
              fix: `Verify access to the rulesets of ${options.repo}.`,
            },
          ];
        return [
          {
            name: 'merge queue (github)',
            ok: current.kind === 'on',
            lines: [
              current.kind === 'on'
                ? `GitHub's merge queue is on for ${options.base}`
                : `no ruleset of ${options.repo} has a merge queue rule for ${options.base}, so admitted heads merge directly`,
            ],
            ...(current.kind === 'off'
              ? {
                  fix: `Add a merge queue rule to the ruleset of ${options.base} (an organization's repository only).`,
                }
              : {}),
          },
        ];
      },
    },
  };
}
