// The `mergify` merge-queue engine: today's Mergify path, extracted behind
// MergeQueueEngine. It posts `@mergifyio queue` / `@mergifyio dequeue` /
// `@mergifyio requeue` comments, reads Mergify's queued/dequeued labels, bot
// replies and payload comments, recognizes Mergify's queue draft branches, and
// reads/writes the queue and freeze repository variables.
import type { FactoryMergeQueue } from '../project-types.ts';
import type { RunResult, Runner } from '../runner.ts';
import type { SetupContext } from '../setup/step.ts';
import {
  firstLine,
  noOpRunner,
  plainReason,
  validateEngineTarget,
  validEngineRepo,
  type AdmitResult,
  type DequeueResult,
  type DraftRef,
  type FreezeResult,
  type FreezeState,
  type MergeQueueEngine,
  type PullRef,
  type QueueMode,
  type QueueNotices,
  type QueueStatus,
  type StatusOptions,
} from './engine.ts';

/** Mergify's own labels (its defaults `queued_label` and `dequeued_label`). */
export const QUEUED_LABEL = 'queued';
export const DEQUEUED_LABEL = 'dequeued';
/** The commands, each posted as a whole comment: prose around one is ignored. */
export const QUEUE_COMMAND = '@mergifyio queue';
export const DEQUEUE_COMMAND = '@mergifyio dequeue';
export const REQUEUE_COMMAND = '@mergifyio requeue';
/** How long a queue command may go unanswered before the head is admitted once more. */
export const ACK_MS = 5 * 60_000;
/** Landings older than this are past the closed pull request audit and follow-up scan. */
export const AUDIT_WINDOW_MS = 24 * 60 * 60_000;
/** Closed pull requests read for the bypass audit and Mergify follow-up, newest update first. */
export const AUDIT_PAGE = 20;

const MERGIFY_COMMAND = /^@mergify(?:io)? (queue|requeue|dequeue)$/i;

type Variable = { set: false } | { set: true; value: string; updated: number };

function readVariable(
  run: Runner,
  repo: string,
  name: string,
): Variable | string {
  const result: RunResult = run('gh', [
    'api',
    `repos/${repo}/actions/variables/${encodeURIComponent(name)}`,
  ]);
  if (result.code !== 0)
    return /\bHTTP 404\b/.test(result.stderr)
      ? { set: false }
      : `could not read the variable ${name}`;
  try {
    const read = JSON.parse(result.stdout) as {
      name?: unknown;
      value?: unknown;
      updated_at?: unknown;
    };
    if (read?.name !== name || typeof read.value !== 'string')
      return `could not read the variable ${name}`;
    return {
      set: true,
      value: read.value.trim(),
      updated: Date.parse(String(read.updated_at)),
    };
  } catch {
    return `could not read the variable ${name}`;
  }
}

/** Whether the freeze variable is set, unset, or unreadable. */
export function readFreezeState(
  run: Runner,
  repo: string,
  name: string,
): FreezeState {
  const freeze = readVariable(run, repo, name);
  if (typeof freeze === 'string') return { kind: 'unreadable', reason: freeze };
  return freeze.set && freeze.value !== '' ? { kind: 'on' } : { kind: 'off' };
}

/**
 * Whether the queue lands this repository's pull requests, since when, and
 * whether it is frozen. An unreadable freeze variable fails closed on
 * admission without mass-holding already-queued pull requests on a transient
 * read failure.
 */
export function readQueueMode(
  run: Runner,
  repo: string,
  queue: FactoryMergeQueue,
): QueueMode {
  const mode = readVariable(run, repo, queue.variable);
  if (typeof mode === 'string') return { kind: 'unreadable', reason: mode };
  if (!mode.set || mode.value !== queue.value) return { kind: 'off' };
  if (!Number.isFinite(mode.updated))
    return {
      kind: 'unreadable',
      reason: `the variable ${queue.variable} has no time`,
    };
  return {
    kind: 'on',
    since: mode.updated,
    freeze: queue.freezeVariable
      ? readFreezeState(run, repo, queue.freezeVariable)
      : { kind: 'off' },
  };
}

/** An issue event, as `issues/N/events` lists it. */
export interface QueueEvent {
  event?: string;
  label?: { name?: string } | null;
  actor?: { login?: string } | null;
  created_at?: string;
}

/** Mergify's queue entry, from the payload of its status comment. */
export interface QueueEntry {
  state?: unknown;
  queued_at?: unknown;
  left_at?: unknown;
  dequeue_reason?: {
    code?: unknown;
    label?: unknown;
    message?: unknown;
  } | null;
}

const PAYLOAD =
  /^<!---\r?\nDO NOT EDIT\r?\n-\*- Mergify Payload -\*-\r?\n(\{.*\})\r?\n/;

export function queueEntryOf(body: string): QueueEntry | null {
  const payload = PAYLOAD.exec(body)?.[1];
  if (!payload) return null;
  try {
    const entry = JSON.parse(payload) as unknown;
    return entry && typeof entry === 'object' && !Array.isArray(entry)
      ? (entry as QueueEntry)
      : null;
  } catch {
    return null;
  }
}

export interface BotComment {
  id?: number;
  body?: string | null;
  updated_at?: string;
  created_at?: string;
  user?: { login?: string } | null;
}

/**
 * What the queue bot's comments since a queue command say of it: `dequeued`
 * (with Mergify's reason) when its latest status says the entry left at or
 * after `since`, `answered` when it said anything else, or `silent`. When
 * `afterCommentId` is given, bot comments at or before that command comment id
 * are ignored so a quick re-admission does not match an earlier dequeue.
 */
export function botReply(
  comments: readonly BotComment[],
  bot: string,
  since: number,
  afterCommentId?: number,
): { kind: 'dequeued'; reason: string } | { kind: 'answered' | 'silent' } {
  const own = comments
    .filter(
      (comment) =>
        comment?.user?.login === bot &&
        (afterCommentId === undefined ||
          typeof comment.id !== 'number' ||
          comment.id > afterCommentId),
    )
    .sort((a, b) => Number(a.id) - Number(b.id));
  if (!own.length) return { kind: 'silent' };
  const latest = own
    .map((comment) => ({
      comment,
      entry: queueEntryOf(String(comment.body ?? '')),
    }))
    .filter(
      (one): one is { comment: BotComment; entry: QueueEntry } =>
        one.entry !== null,
    )
    .at(-1);
  if (latest?.entry.state === 'dequeued') {
    const left = Date.parse(String(latest.entry.left_at));
    const observed = Number.isFinite(left)
      ? left
      : Date.parse(
          String(latest.comment.updated_at ?? latest.comment.created_at),
        );
    if (Number.isFinite(observed) && observed >= since - 60_000)
      return { kind: 'dequeued', reason: dequeueReason(latest.entry) };
  }
  return { kind: 'answered' };
}

/** Mergify's reason, kept to plain words so it is safe in a notice. */
export function dequeueReason(entry: QueueEntry): string {
  const said = [
    entry.dequeue_reason?.message,
    entry.dequeue_reason?.label,
    entry.dequeue_reason?.code,
  ].find((one) => typeof one === 'string' && one.trim() !== '');
  return plainReason(said);
}

const SHA = /^[0-9a-f]{40}$/;
const LOGIN = /^[A-Za-z0-9_[\]-]{1,64}$/;
const short = (sha: string) => (SHA.test(sha) ? sha.slice(0, 8) : 'unknown');
const safeSha = (sha: unknown) =>
  typeof sha === 'string' && SHA.test(sha) ? sha : 'an unknown commit';
const safeLogin = (login: unknown) =>
  typeof login === 'string' && LOGIN.test(login) ? login : 'an unknown login';

export const unansweredNotice = (url: string, comment?: number) =>
  `Mergify did not label ${url} queued within ${ACK_MS / 60_000} minutes of the factory's queue command${comment ? ` (comment ${comment})` : ''}. The factory posts the command once more if the pull request still passes every merge rule; check the queue if Mergify does not answer that either.`;

export const queueNotices: QueueNotices = {
  queued: (url: string, head: string, base: string) =>
    `${url} at ${short(head)} is in the merge queue: Mergify tests it on top of ${base} and any pull requests ahead of it, then lands it. Do not push to it or edit its description, since either takes it out of the queue; put later links in an issue comment. The factory messages you when it lands or leaves the queue.`,
  dequeued: (url: string, head: string, base: string, reason: string) =>
    `${url} at ${short(head)} left the merge queue (${reason}). The factory does not queue this head again. Fix the cause and push; for a conflict, or a failure you have filed as flaky, merge ${base} into the branch and push. The factory queues the new head once its CI passes and its approvals carry or are given again.`,
  repeated: (message: string) => `INCIDENT Repeated dequeue: ${message}`,
  ownerless: (message: string) => `INCIDENT No live PR owner: ${message}`,
  withdrawn: (url: string, head: string, why: string) =>
    `${url} at ${short(head)} was taken out of the merge queue: ${plainReason(why, 'approval no longer holds')}. The factory queues it again once its approvals hold on its head.`,
  unadmitted: (url: string, head: string, why: string) =>
    `INCIDENT ${url} at ${short(head)} was in the merge queue without the factory's admission (${plainReason(why, 'admission rules not met')}). The factory posted ${DEQUEUE_COMMAND}. Find who queued it: only the merge job queues this repository's pull requests.`,
  movedInQueue: (url: string, admitted: string, head: string) =>
    `INCIDENT ${url} was in the merge queue at ${short(head)}, not at ${short(admitted)}, the head the factory admitted. The factory posted ${DEQUEUE_COMMAND}. Check what was pushed after admission.`,
  bypass: (url: string, sha: unknown, base: string, by: unknown) =>
    `INCIDENT ${url} landed on ${base} as ${safeSha(sha)}, merged by ${safeLogin(by)}, outside the factory's queue admission. Check that G5 and, where needed, G6 approved what landed, and revert it within 15 minutes if not.`,
  headMoved: (url: string, admitted: string, landed: string) =>
    `INCIDENT ${url} landed at ${short(landed)}, not at ${short(admitted)}, the head the factory admitted to the merge queue. Check what landed.`,
  unanswered: unansweredNotice,
  dequeueFailure: () => `could not post ${DEQUEUE_COMMAND}`,
  stackDequeueHint: `dequeue from the top of that stack (${DEQUEUE_COMMAND}) and queue them again in order`,
  draftWait: (draftNumber: string) =>
    `your pull request is in Mergify's queue (draft #${draftNumber}): its page shows the queue state, and a dequeue after a failed draft is reported there`,
};

function matchesBot(author: string, bot: string): boolean {
  if (!bot) return false;
  if (author === bot) return true;
  if (bot.endsWith('[bot]') && author === `app/${bot.slice(0, -5)}`)
    return true;
  return false;
}

function postComment(
  run: Runner,
  repo: string,
  number: number,
  body: string,
): { id: number; createdAt?: string } | { error: string } {
  const result = run('gh', [
    'api',
    '--method',
    'POST',
    `repos/${repo}/issues/${number}/comments`,
    '-f',
    `body=${body}`,
  ]);
  if (result.code !== 0)
    return { error: firstLine(result.stderr) || `exit ${result.code}` };
  try {
    const parsed = JSON.parse(result.stdout) as {
      id?: unknown;
      created_at?: unknown;
    };
    return typeof parsed.id === 'number' &&
      Number.isSafeInteger(parsed.id) &&
      parsed.id > 0
      ? {
          id: parsed.id,
          ...(typeof parsed.created_at === 'string'
            ? { createdAt: parsed.created_at }
            : {}),
        }
      : { error: 'GitHub returned no comment id' };
  } catch {
    return { error: 'GitHub returned no comment id' };
  }
}

function readPaginated<T>(
  run: Runner,
  repo: string,
  path: string,
): { ok: true; data: T[][] } | { ok: false; error: string } {
  const result = run('gh', [
    'api',
    '--paginate',
    '--slurp',
    `repos/${repo}/${path}`,
  ]);
  if (result.code !== 0)
    return {
      ok: false,
      error: `${path.split('?')[0]}: ${result.stderr.trim().split('\n')[0]?.slice(0, 160) ?? ''}`,
    };
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    if (!Array.isArray(parsed))
      return {
        ok: false,
        error: `${path.includes('/events') ? 'events' : 'comments'}: not a list`,
      };
    return { ok: true, data: parsed as T[][] };
  } catch {
    return { ok: false, error: `${path.split('?')[0]}: not JSON` };
  }
}

export interface MergifyEngineOptions {
  repo: string;
  base: string;
  config: FactoryMergeQueue;
  requiredChecks: readonly string[];
  run?: Runner;
}

export function createMergifyEngine(
  options: MergifyEngineOptions,
): MergeQueueEngine {
  const run = options.run ?? noOpRunner;
  const { config } = options;
  const checks = [...options.requiredChecks];

  const postCommand = (
    pull: PullRef,
    command: string,
    head?: string,
  ): AdmitResult => {
    const invalid = validateEngineTarget(
      options.repo,
      pull,
      head !== undefined ? { head } : undefined,
    );
    if (invalid) return { kind: 'failed', error: invalid };
    const posted = postComment(run, options.repo, pull.number, command);
    if ('error' in posted) return { kind: 'failed', error: posted.error };
    return {
      kind: 'queued',
      commentId: posted.id,
      ...(posted.createdAt !== undefined
        ? { createdAt: posted.createdAt }
        : {}),
    };
  };

  return {
    kind: 'mergify',
    requiresCurrentBase: false,
    bot: config.bot,
    branchPrefix: config.branchPrefix,
    notices: queueNotices,

    admit(pull: PullRef, head: string): AdmitResult {
      return postCommand(pull, QUEUE_COMMAND, head);
    },

    requeue(pull: PullRef): AdmitResult {
      return postCommand(pull, REQUEUE_COMMAND, pull.head);
    },

    dequeue(pull: PullRef): DequeueResult {
      const invalid = validateEngineTarget(options.repo, pull);
      if (invalid) return { ok: false, error: invalid };
      const posted = postComment(
        run,
        options.repo,
        pull.number,
        DEQUEUE_COMMAND,
      );
      if ('error' in posted) return { ok: false, error: posted.error };
      return { ok: true, commentId: posted.id };
    },

    status(pull: PullRef, statusOptions?: StatusOptions): QueueStatus {
      if (pull.merged === true) {
        return {
          kind: 'landed',
          byEngine: Boolean(config.bot) && pull.mergedBy === config.bot,
          head: pull.head,
          sha: pull.mergeCommitSha,
          mergedBy: pull.mergedBy,
          mergedAt: pull.mergedAt,
        };
      }
      const labels = pull.labels ?? [];
      const hasQueued = labels.includes(QUEUED_LABEL);
      const hasDequeued = labels.includes(DEQUEUED_LABEL);

      if (!statusOptions?.inspect) {
        if (pull.hasDraft) return { kind: 'checking' };
        if (hasQueued || (typeof pull.train === 'string' && !hasDequeued))
          return { kind: 'queued' };
        if (hasDequeued) return { kind: 'left' };
        return { kind: 'absent' };
      }

      const invalid = validateEngineTarget(options.repo, pull);
      if (invalid) return { kind: 'unreadable', error: invalid };
      const since = statusOptions.since;
      if (typeof since !== 'number' || !Number.isFinite(since))
        return {
          kind: 'unreadable',
          error: 'missing or invalid admission timestamp',
        };
      let acked = Boolean(statusOptions.acked);

      if (!acked) {
        const events = readPaginated<QueueEvent>(
          run,
          options.repo,
          `issues/${pull.number}/events?per_page=100`,
        );
        if (!events.ok) return { kind: 'unreadable', error: events.error };
        if (
          Boolean(config.bot) &&
          events.data
            .flat()
            .some(
              (event) =>
                event?.event === 'labeled' &&
                event.label?.name === QUEUED_LABEL &&
                event.actor?.login === config.bot &&
                Date.parse(String(event.created_at)) >= since - 60_000,
            )
        ) {
          acked = true;
        }
      }

      if (hasQueued) return { kind: 'queued', acked };

      const comments = readPaginated<BotComment>(
        run,
        options.repo,
        `issues/${pull.number}/comments?since=${new Date(since - 60_000).toISOString()}&per_page=100`,
      );
      if (!comments.ok)
        return { kind: 'unreadable', error: comments.error, acked };
      const reply = config.bot
        ? botReply(
            comments.data.flat(),
            config.bot,
            since,
            statusOptions.afterCommentId,
          )
        : ({ kind: 'silent' } as const);
      if (reply.kind === 'dequeued')
        return { kind: 'left', reason: reply.reason };
      return { kind: 'absent', acked };
    },

    isDraft(ref: DraftRef): boolean {
      if (
        !config.branchPrefix ||
        typeof ref.branch !== 'string' ||
        !ref.branch.startsWith(config.branchPrefix)
      )
        return false;
      if ('author' in ref)
        return (
          typeof ref.author === 'string' && matchesBot(ref.author, config.bot)
        );
      return true;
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
      const name = encodeURIComponent(config.freezeVariable);
      if (!on) {
        const deleted = run('gh', [
          'api',
          '--method',
          'DELETE',
          `repos/${options.repo}/actions/variables/${name}`,
        ]);
        if (deleted.code !== 0 && !/\bHTTP 404\b/.test(deleted.stderr))
          return {
            ok: false,
            error: firstLine(deleted.stderr) || `exit ${deleted.code}`,
          };
        return { ok: true };
      }
      const patched = run('gh', [
        'api',
        '--method',
        'PATCH',
        `repos/${options.repo}/actions/variables/${name}`,
        '-f',
        `name=${config.freezeVariable}`,
        '-f',
        'value=on',
      ]);
      if (patched.code === 0) return { ok: true };
      if (!/\bHTTP 404\b/.test(patched.stderr))
        return {
          ok: false,
          error: firstLine(patched.stderr) || `exit ${patched.code}`,
        };
      const created = run('gh', [
        'api',
        '--method',
        'POST',
        `repos/${options.repo}/actions/variables`,
        '-f',
        `name=${config.freezeVariable}`,
        '-f',
        'value=on',
      ]);
      if (created.code !== 0)
        return {
          ok: false,
          error: firstLine(created.stderr) || `exit ${created.code}`,
        };
      return { ok: true };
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

    mode(): QueueMode {
      if (!validEngineRepo(options.repo))
        return {
          kind: 'unreadable',
          reason: 'engine repository name is invalid',
        };
      return readQueueMode(run, options.repo, config);
    },

    parseCommand(body: string): 'queue' | 'requeue' | 'dequeue' | null {
      const verb = MERGIFY_COMMAND.exec(body.trim())?.[1]?.toLowerCase();
      return verb === 'queue' || verb === 'requeue' || verb === 'dequeue'
        ? verb
        : null;
    },

    setup: {
      async detect(context?: SetupContext) {
        const reader = context?.run ?? run;
        const current = readQueueMode(reader, options.repo, config);
        const stateText =
          current.kind === 'on'
            ? `on (${config.variable}=${config.value}, freeze ${current.freeze.kind})`
            : current.kind === 'off'
              ? `off (${config.variable} is not ${config.value})`
              : `unreadable (${current.reason})`;
        return {
          lines: [
            `merge queue engine: mergify (${options.repo}, ${stateText})`,
          ],
          facts: {
            engine: 'mergify',
            repo: options.repo,
            base: options.base,
            bot: config.bot,
            branchPrefix: config.branchPrefix,
            variable: config.variable,
            value: config.value,
            mode: current.kind,
          },
        };
      },
      plan() {
        return [];
      },
      async test(context?: SetupContext) {
        const reader = context?.run ?? run;
        const current = readQueueMode(reader, options.repo, config);
        if (current.kind === 'unreadable') {
          return [
            {
              name: 'merge queue (mergify)',
              ok: false,
              lines: [current.reason],
              fix: `Verify access to Actions variables on ${options.repo}.`,
            },
          ];
        }
        return [
          {
            name: 'merge queue (mergify)',
            ok: true,
            lines: [
              current.kind === 'on'
                ? `Mergify queue is active (${config.variable}=${config.value})`
                : `Mergify queue variable ${config.variable} is not set to ${config.value} (direct merges active)`,
            ],
          },
        ];
      },
    },
  };
}
