// The merge-queue engine interface (docs/plans/easy-setup-and-runtimes.md,
// "The merge-queue interface"). Landing goes through one engine (`none`,
// `github` or `mergify`), while admission (approvals of the exact head,
// required checks, holds, freezes) stays in the merge job and is shared by
// every engine.
import type { BranchUpdate } from '../factory-branch-update.ts';
import type { ChangedFile } from '../patch-comparison.ts';
import type { RunResult, Runner } from '../runner.ts';
import type {
  Answers,
  Change,
  Check,
  Detected,
  SetupContext,
} from '../setup/step.ts';

export type MergeQueueKind = 'none' | 'github' | 'mergify';

/** How long an admission may go unanswered before the head is admitted once more. */
export const ACK_MS = 5 * 60_000;

/** A pull request reference handed to a merge-queue engine. */
export interface PullRef {
  repo: string;
  number: number;
  head?: string;
  base?: string;
  /** Pull request labels, when the caller already read them. */
  labels?: readonly string[];
  /** Whether an active queue draft is currently checking this pull request. */
  hasDraft?: boolean;
  /** Collector train identifier, when known from local state. */
  train?: string | null;
  /**
   * This pull request's entry from the engine's `readQueue`, or null when that
   * read found none. Absent when the caller did not read the queue, so an
   * engine whose pull request fields do not show the queue (`github`) reports
   * it absent.
   */
  queueEntry?: QueueEntrySnapshot | null;
  /** Closed or merged fields, when already read from GitHub. */
  state?: string;
  merged?: boolean;
  mergedBy?: string | null;
  mergeCommitSha?: string | null;
  mergedAt?: string | null;
}

/**
 * A branch or pull request checked by `isDraft`. When the `author` property is
 * present (even if undefined), the engine requires it to match its bot login so
 * a look-alike branch from another actor never passes as a queue draft.
 */
export interface DraftRef {
  branch?: string;
  title?: string;
  author?: string;
}

/** A pull request's place in the engine's queue, from one read of the queue. */
export interface QueueEntrySnapshot {
  /** `queued` while waiting its turn, `checking` once its group is tested or merging. */
  state: 'queued' | 'checking';
}

/**
 * A pull request's place in the engine's queue as the collector records it in
 * the pull request's `queueEntry` field: `none` when its read of the queue
 * found no entry. The field is absent when the engine has no queue read.
 */
export type CollectedQueueEntry = QueueEntrySnapshot['state'] | 'none';

/** The collector's `queueEntry` field for one pull request, from a read of the queue. */
export function collectedQueueEntry(
  entries: ReadonlyMap<number, QueueEntrySnapshot>,
  number: number,
): CollectedQueueEntry {
  return entries.get(number)?.state ?? 'none';
}

/**
 * A collected `queueEntry` field as `PullRef.queueEntry`: the entry, null when
 * the read found none, and undefined when no read was recorded.
 */
export function queueEntryFromField(
  value: unknown,
): QueueEntrySnapshot | null | undefined {
  if (value === 'queued' || value === 'checking') return { state: value };
  if (value === 'none') return null;
  return undefined;
}

/** Every entry of the engine's queue for the base, by pull request number. */
export type QueueSnapshot =
  | { ok: true; entries: ReadonlyMap<number, QueueEntrySnapshot> }
  | { ok: false; error: string };

export type AdmitRecheckResult =
  { kind: 'landed' } | { kind: 'moved'; reason: string } | { kind: 'continue' };

export interface AdmitOptions {
  /** Called between server-error retries on direct merges (`none` engine). */
  recheck?: () => AdmitRecheckResult;
  /** Wait function between retries (defaults to synchronous sleep). */
  wait?: (ms: number) => void;
  /** Maximum merge tries on server error. */
  maxTries?: number;
  /** Base wait between retries in milliseconds. */
  retryWaitMs?: number;
}

export type AdmitResult =
  | { kind: 'queued'; commentId?: number; createdAt?: string }
  | { kind: 'landed' }
  | { kind: 'moved'; reason: string }
  | {
      kind: 'failed';
      error: string;
      serverError?: boolean;
      tries?: number;
    };

export type DequeueResult =
  { ok: true; commentId?: number } | { ok: false; error: string };

export interface StatusOptions {
  /**
   * When true, inspect live queue activity on GitHub (acknowledgement events,
   * bot comments, or a GraphQL queue entry) in addition to snapshot fields on
   * `pull`. When omitted or false, `status` performs no network calls.
   */
  inspect?: boolean;
  /** Timestamp (ms) when the current head was admitted. */
  since?: number;
  /** Comment id of the admission command, to ignore older dequeue comments. */
  afterCommentId?: number;
  /** Whether admission was already acknowledged on an earlier pass. */
  acked?: boolean;
}

export type QueueStatus =
  | { kind: 'absent'; acked?: boolean }
  | { kind: 'queued'; acked?: boolean }
  | { kind: 'checking' }
  | {
      kind: 'landed';
      byEngine: boolean;
      head?: string;
      sha?: string | null;
      mergedBy?: string | null;
      mergedAt?: string | null;
    }
  | { kind: 'left'; reason?: string }
  | { kind: 'unreadable'; error: string; acked?: boolean };

export type FreezeState =
  { kind: 'off' } | { kind: 'on' } | { kind: 'unreadable'; reason: string };

export type FreezeResult = { ok: true } | { ok: false; error: string };

export type QueueMode =
  | { kind: 'off' }
  | { kind: 'on'; since: number; freeze: FreezeState }
  | { kind: 'unreadable'; reason: string };

export interface QueueNotices {
  queued: (url: string, head: string, base: string) => string;
  dequeued: (url: string, head: string, base: string, reason: string) => string;
  repeated: (message: string) => string;
  ownerless: (message: string) => string;
  withdrawn: (url: string, head: string, why: string) => string;
  unadmitted: (url: string, head: string, why: string) => string;
  movedInQueue: (url: string, admitted: string, head: string) => string;
  bypass: (url: string, sha: unknown, base: string, by: unknown) => string;
  headMoved: (url: string, admitted: string, landed: string) => string;
  unanswered: (url: string, comment?: number) => string;
  dequeueFailure: () => string;
  stackDequeueHint: string;
  draftWait: (draftNumber: string) => string;
}

export interface EngineBranchUpdateOptions {
  scratch?: string;
  base: string;
  branch: string;
  head: string;
  reviewed: { head: string; change: ChangedFile[] }[];
  current: () => boolean;
  retryable: (result: RunResult) => boolean;
  beforeReviewPush?: (head: string) => void;
}

export interface MergeQueueSetup {
  detect(context?: SetupContext): Promise<Detected>;
  plan(answers: Answers, detected?: Detected): Change[];
  test(context?: SetupContext): Promise<Check[]>;
}

export interface MergeQueueEngine {
  readonly kind: MergeQueueKind;
  /** Hand an admitted head to the engine; the factory decides admission. */
  admit(pull: PullRef, head: string, options?: AdmitOptions): AdmitResult;
  dequeue(pull: PullRef, reason: string): DequeueResult;
  status(pull: PullRef, options?: StatusOptions): QueueStatus;
  /** Whether a branch or pull request is the engine's own draft. */
  isDraft(ref: DraftRef): boolean;
  /** The checks the engine needs on a head and on its drafts. */
  requiredChecks(): string[];
  freeze(on: boolean): FreezeResult;
  /** Read-only check of whether the engine's queue is currently frozen. */
  freezeState(): FreezeState;
  /** Read-only check of whether the engine's queue mode is on, off, or unreadable. */
  mode(): QueueMode;
  /** Whether the engine requires the head to contain the current base before admission. */
  readonly requiresCurrentBase: boolean;
  /**
   * Whether the engine's own queue conditions take out a queued pull request
   * that gets the hold label, becomes a draft or changes its public text
   * (Mergify's queue rules). When false, the merge job takes out every queued
   * pull request that fails its pull request rules itself.
   */
  readonly enforcesPullRules: boolean;
  /**
   * Whether the engine lands a fork's pull request as its title alone, with
   * no body or commit message (Mergify's `fork` rule), which the merge job
   * needs before it takes forks at all.
   */
  readonly takesForks: boolean;
  /**
   * Reads the whole queue for the base in one request, for an engine whose
   * pull request fields do not show the queue. The merge job reads it once a
   * pass and hands each entry to `status` as `PullRef.queueEntry`.
   */
  readQueue?: () => QueueSnapshot;
  /** Engine-specific notice wording for queue lifecycle events. */
  readonly notices: QueueNotices;
  /** Behind-base branch update for engines that merge directly (`none`). */
  updateBranch?: (options: EngineBranchUpdateOptions) => BranchUpdate;
  /** Requeue an already-eligible pull request, where the engine distinguishes it from `admit`. */
  requeue?: (pull: PullRef) => AdmitResult;
  /** Classify a comment body as a queue command, for comment-driven engines. */
  parseCommand?: (body: string) => 'queue' | 'requeue' | 'dequeue' | null;
  /** GitHub login of the engine's bot, when the engine merges or comments as one. */
  readonly bot?: string;
  /** Branch prefix of the engine's own queue drafts, when it uses one. */
  readonly branchPrefix?: string;
  readonly setup: MergeQueueSetup;
}

/**
 * Whether a failed command failed on GitHub's side, so the same call may pass
 * a moment later: a 5xx, GraphQL's "Something went wrong", or a timeout. A
 * refusal (a push since, a ruleset, a conflict) is not one.
 */
export function serverError(result: RunResult): boolean {
  if (result.signal) return true;
  return /HTTP 5\d\d\b|GraphQL: Something went wrong|\b50[234]\b|Bad Gateway|Service Unavailable|Gateway Time-?out|timed? ?out|ETIMEDOUT|ECONNRESET/i.test(
    result.stderr,
  );
}

/** The first line of a failure, without GitHub's timestamp and request ID. */
export function firstLine(stderr: string): string {
  return (
    (stderr.trim().split('\n')[0] ?? '')
      .replace(/ on \d{4}-\d\d-\d\dT[\d:]+Z\.?/, '')
      .replace(/\s*Please include `[^`]*` when reporting this issue\.?/, '')
      .trim()
      .slice(0, 160) || 'no message'
  );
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

/** Default runner that fails loudly if a read-only engine instance tries to run a command. */
export const noOpRunner: Runner = (command) => ({
  code: 1,
  stdout: '',
  stderr: `no runner supplied to merge-queue engine for ${command}`,
});

const ENGINE_REPO = /^[\w.-]+\/[\w.-]+$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

export function validEngineRepo(repo: string): boolean {
  if (!ENGINE_REPO.test(repo)) return false;
  const [owner, name] = repo.split('/');
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
}

/**
 * Validate repository scoping, pull request number, and optional head SHA at
 * the engine boundary before executing any privileged GitHub read or write.
 */
export function validateEngineTarget(
  engineRepo: string,
  pull: PullRef,
  options?: { head?: string },
): string | null {
  if (!validEngineRepo(engineRepo)) return 'engine repository name is invalid';
  if (pull.repo && pull.repo !== engineRepo)
    return `pull request repository ${pull.repo} does not match engine repository ${engineRepo}`;
  if (!Number.isSafeInteger(pull.number) || pull.number <= 0)
    return 'pull request number must be a positive safe integer';
  if (options?.head !== undefined && !COMMIT_SHA.test(options.head))
    return 'head commit must be a 40-character lowercase hex SHA';
  return null;
}
