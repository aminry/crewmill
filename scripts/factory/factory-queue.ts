// The factory merge job's merge-queue mode (issue 352): what it reads of the
// queue switch, the freeze switch, and Mergify's replies, and what it tells
// people. The pass itself (factory-merge.ts) decides admission exactly as it
// decides a merge, and only asks the queue to land an admitted head.
//
// The switch is the repository variable `factory.mergeQueue.variable`. It is
// not the product's merge-queue variable: in a project whose product is the
// factory repository itself, that one would also start the product's Mergify
// passes (landed, auto-queue), which need hooks such a project does not have.
import type { FactoryMergeQueue } from './project-types.ts';
import type { RunResult, Runner } from './runner.ts';

/** Mergify's own labels (its defaults `queued_label` and `dequeued_label`). */
export const QUEUED_LABEL = 'queued';
export const DEQUEUED_LABEL = 'dequeued';
/** The commands, each posted as a whole comment: prose around one is ignored. */
export const QUEUE_COMMAND = '@mergifyio queue';
export const DEQUEUE_COMMAND = '@mergifyio dequeue';
/** How long a queue command may go unanswered before the head is admitted once more. */
export const ACK_MS = 5 * 60_000;
/** Landings older than this are past the closed pull request audit and follow-up scan. */
export const AUDIT_WINDOW_MS = 24 * 60 * 60_000;
/** Closed pull requests read for the bypass audit and Mergify follow-up, newest update first. */
export const AUDIT_PAGE = 20;

export type FreezeState =
  { kind: 'off' } | { kind: 'on' } | { kind: 'unreadable'; reason: string };

export type QueueMode =
  | { kind: 'off' }
  | { kind: 'on'; since: number; freeze: FreezeState }
  | { kind: 'unreadable'; reason: string };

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

/** Keeps untrusted text (bot reasons, PR paths) to bounded plain characters for notices. */
export function plainReason(
  text: unknown,
  fallback = 'no reason given',
): string {
  const plain = (typeof text === 'string' ? text : '')
    .replace(/[^\w .,:;()'/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return plain || fallback;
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

export const queueNotices = {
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
};
