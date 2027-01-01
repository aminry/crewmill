import { sleepSync } from './platform/scheduler.ts';
import {
  requireVerifiedRepository,
  UnverifiedRepository,
} from './repository-boundary.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { LockBusyError, withLock, type LockOptions } from './lock.ts';
import { ensureRoot, refuseRealFactoryHome, type Paths } from './log.ts';
import {
  appendReviewArchive,
  backfillReviewArchive,
  readArchiveSlice,
  reviewArchiveFiles,
  type ReviewHistoryScope,
} from './review-archive.ts';
import { savedRepository, repositoryRows } from './repository-name.ts';
import { repositoryAfterRename } from './legacy-installation.ts';
import {
  CHECK_REQUEST,
  FACTORY,
  namesTeam,
  ownerOf,
  ownerProjectOf,
  PRODUCT_REPO,
  PROJECT,
  REVIEW_POLICY,
  sharedRepository,
  TASK_PROJECT,
} from './project.ts';
import type { CheckRequestSettings } from './project-types.ts';
import { batchRollups, LiveReadError, rateProblem } from './github-reads.ts';
import {
  checksWait,
  requestedChecksOf,
  checkRequestFacts,
} from './check-request.ts';
import { DEFAULT_MAX_REVIEWS_PER_ROLE } from './project-operations.ts';
import {
  checklistText,
  selfCheckMissing,
  selfCheckTemplate,
  isHeadLineItem,
  statedHead,
  withHeadLine,
} from './review-checklist.ts';
import {
  answeredGates,
  carriedGates,
  requiredGates,
  reviewerLogin,
} from './review-gates-owed.ts';
import {
  PROOF_PLAN_REFUSAL,
  rereviewRefusal,
  sessionVerdicts,
  spentRereview,
} from './review-cap.ts';
import { issueCommentsRest } from './github-reads.ts';
import {
  openGrant,
  readRoundGrants,
  RoundGrantGone,
  spendGrant,
  validGrantUse,
  type GrantUse,
  type RoundGrant,
} from './review-grants.ts';
import { earlierVerdicts, type Findings } from './review-findings.ts';
import { g5Needed, g6Needed, labelsNeedG6 } from './review-facts.ts';
import { readStoredTier, type StoredTier } from './review-tier.ts';
import { fetchedDeltaReader, type OwnDeltaReader } from './review-delta.ts';
import {
  decideScope,
  readStoredScope,
  scopeText,
  type ReviewScope,
} from './review-scope.ts';
import { tierForHead, tierOfDelta } from './review-tier-read.ts';
import { limitFor } from './priority-labels.ts';
import { REVIEW_WAIT_MIN } from './resets/watch.ts';
import { json, type Runner } from './runner.ts';
import { isHostName } from './runtime/standalone/store.ts';
import { WORKSPACE_ID, LOCAL_HOST } from './runtime/runtime.ts';
import { writePrivate } from './seat-state.ts';
import type { FactoryState } from './fold.ts';
import { current } from './state.ts';

export const SHA = /^[0-9a-f]{40}$/;
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** A review's workspace, which the installation's runtime opened (runtime.ts). */
export const WORKSPACE = WORKSPACE_ID;
export { REVIEW_LABEL } from './project-roles.ts';
export const REVIEW_ROLLOUT = 'review-sessions.on';
export { REVIEW_ARCHIVE } from './review-archive.ts';
export type { ReviewHistoryScope } from './review-archive.ts';
/** Retired review rows stay in the live queue for this long before moving to the archive. */
export const REVIEW_COMPACT_AFTER_MS = 24 * 60 * 60_000;
export const MAX_REVIEWS_PER_ROLE = DEFAULT_MAX_REVIEWS_PER_ROLE;
export const REVIEW_VERDICT_GRACE = 2 * 60_000;
/** Bounded window to retry reading a finished review's cost before archiving without it. */
export const REVIEW_COST_RETRY_MS = 2 * 60_000;
const COST_MISSING_REASON = /^[a-z0-9-]{1,64}$/;
const MAX_REREVIEW_REASON_BYTES = 500;

function validRereviewReason(reason: unknown): reason is string {
  return (
    typeof reason === 'string' &&
    reason.trim().length > 0 &&
    Buffer.byteLength(reason) <= MAX_REREVIEW_REASON_BYTES
  );
}

export type Reviewer = 'g5' | 'g6';
export interface ReviewTarget {
  repo: string;
  number: number;
  reviewer: Reviewer;
  /**
   * A separate G5 proof-plan review. Only rows from before one-review mode
   * have one (review-cap.ts): they still read, and are never started again.
   */
  proofPlan: boolean;
  head: string;
  /** The pull request body a proof-plan row was asked for. */
  proofRevision?: string;
  rereviewReason?: string;
  /**
   * The lead allowed this G5 round beyond the one re-review that one-review
   * mode gives a pull request (`crewmill review --extra-round`, review-cap.ts).
   */
  extraRound?: true;
  /**
   * The lead's grant (`crewmill-task grant-round`, review-grants.ts) that this
   * extra round spent, when the pull request's owner session asked for it.
   */
  grant?: GrantUse;
  /**
   * The pull request's review tier when this was asked, in shadow mode (issue
   * 4879): the highest it had had by then. It is not part of what makes two
   * requests the same review.
   */
  tier?: StoredTier;
  /**
   * Whether the review covers the whole change or only the change since the
   * gate's approved head (review-scope.ts), as last decided: when it was
   * asked, where the asker could read it, and again when its session starts.
   * It is not part of what makes two requests the same review.
   */
  scope?: ReviewScope;
}

export interface ReviewRequest extends ReviewTarget {
  id: string;
  requestedAt: string;
  status: 'queued' | 'starting' | 'active' | 'finished' | 'stale' | 'failed';
  attempts: number;
  workspace?: string;
  host?: string;
  agent?: string;
  startedAt?: string;
  /** This reviewer's verdict number on the pull request, set when the session is prompted. */
  round?: number;
  /** When the review ended: its verdict, superseded, or lost (`failed`). */
  finishedAt?: string;
  /**
   * Why a `failed` request was given up before any session took it: its pull
   * request is another project's, whose own review desk serves it
   * (`otherProjectPull`), or it could not be started (review-runner.ts): its
   * start kept failing (`startFailures`), or no session appeared for any of
   * its launches (`attempts`).
   */
  unstarted?: 'other-project' | 'start-failed';
  /**
   * How a started review ended other than by its session's own verdict
   * command: `agent-lost`, the agent runtime answered that its session no
   * longer exists (a daemon restart can lose one), so the review runner
   * settled the row from the verdict comment the session posted, or failed it.
   */
  ended?: 'agent-lost';
  /**
   * How many starts in a row failed before a session was asked for (a read,
   * the scratch root), and since when: a start that gets as far as its launch
   * (`starting`) clears both.
   */
  startFailures?: number;
  failingSince?: string;
  archivedAt?: string;
  /** The stopped session needs archiving before this request can run again. */
  quotaStop?: true;
  /** Only the first quota refusal can refund this request's launch. */
  quotaRetried?: true;
  /** A failed start waits until here, so frequent passes do not repeat its calls. */
  retryAt?: string;
  /** Since when every pass that saw the session found it between turns. */
  settledAt?: string;
  /** When a pass last said it could not reconcile the session. */
  troubleLoggedAt?: string;
  /** When the session's verdict was refused for naming a project (public-text.ts). */
  publicTextRefusedAt?: string;
  /** When the factory asked the session, once, to reword a refused verdict. */
  rewordAskedAt?: string;
  /** Since when retirement deferred archiving a finished review while waiting for cost/transcript flush. */
  costRetrySince?: string;
  /** Diagnostic reason recorded when a finished review retired without a readable cost. */
  costMissing?: string;
  verdict?: {
    word: 'APPROVE' | 'CHANGES' | 'WITHDRAWN';
    id?: number;
    findings?: Findings;
  };
  cost?: {
    amount: number;
    model: string;
    at: string;
    created: string;
    /** True when priced from local transcripts at list price rather than runtime-reported dollars. */
    estimated?: true;
    /** Child requests omitted from a partial list-price estimate. */
    unpricedRequests?: number;
  };
}

/**
 * Whether this review holds one of its role's slots. A recorded verdict frees
 * it at once; a stale or failed review holds it until its session is cleared.
 */
export const occupiesSlot = (row: ReviewRequest) =>
  !row.archivedAt &&
  row.status !== 'finished' &&
  (row.status === 'active' ||
    row.status === 'starting' ||
    row.agent !== undefined);

export type ReviewActivity = Pick<ReviewRequest, keyof ReviewTarget | 'status'>;

/** A request still in progress for this exact final review. */
export function pendingFinalReviews(
  rows: readonly ReviewActivity[],
  repo: string,
  number: number,
  head: string,
): ReadonlySet<Reviewer> {
  return new Set(
    rows
      .filter(
        (row) =>
          row.repo === repo &&
          row.number === number &&
          row.head === head &&
          !row.proofPlan &&
          (row.status === 'queued' ||
            row.status === 'starting' ||
            row.status === 'active'),
      )
      .map(({ reviewer }) => reviewer),
  );
}

/**
 * The heads of a repository whose final G5 has been requested, as
 * `<number> <head>`, unless that review already asked for changes. The queue
 * gate starts on them. Only pull requests numbered `from` or above are read.
 */
export function finalReviewHeads(
  paths: Paths,
  repo: string,
  from = 1,
): Set<string> {
  return new Set(
    readAllReviews(paths, { pulls: { repo, from } })
      .filter(
        (row) =>
          row.repo === repo &&
          row.reviewer === 'g5' &&
          !row.proofPlan &&
          row.status !== 'stale' &&
          row.verdict?.word !== 'CHANGES' &&
          row.verdict?.word !== 'WITHDRAWN',
      )
      .map(({ number, head }) => `${number} ${head}`),
  );
}

export interface ReviewPull {
  mergeable?: boolean | null;
  state?: string;
  labels?: { name?: string }[];
  body?: string | null;
  head?: { sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; sha?: string };
  changed_files?: number;
}

export const sameHeadRepo = (
  repo: string,
  pull: ReviewPull | null | undefined,
) => pull?.head?.repo?.full_name === repo;

/** Whether a pull request's head is a fork's: another repository GitHub still has. */
export const forkHead = (repo: string, pull: ReviewPull | null | undefined) =>
  typeof pull?.head?.repo?.full_name === 'string' &&
  pull.head.repo.full_name.toLowerCase() !== repo.toLowerCase();

/**
 * Whether a review may run on a pull request's head: a branch of its own
 * repository, or a fork's in the factory's repository once it takes outside
 * contributions (`factory.forks`), which are reviewed as untrusted
 * (review-prompt.ts).
 */
export const reviewableHead = (
  repo: string,
  pull: ReviewPull | null | undefined,
  factory: { repo: string; forks?: boolean } = FACTORY,
) =>
  sameHeadRepo(repo, pull) ||
  (factory.forks === true &&
    forkHead(repo, pull) &&
    repo.toLowerCase() === factory.repo.toLowerCase());

/**
 * Whether this review desk does not serve a pull request of the factory's
 * repository, where every project's seats open pull requests: one whose body
 * names another project as its owner (`factory-owner-project`), on the desk of
 * a project whose own repository is another. That project's desk serves it,
 * with its own gates and sessions, and the desk of the project whose
 * repository the factory's is serves all of them (its overdue pass asks their
 * reviews). Only a branch of the repository itself is read for it, since
 * anyone can write a fork's body (pr-owner-markers.ts `ownerReadable`), and a
 * body with no project line is served by the desk it was asked of.
 */
export function otherProjectPull(repo: string, pull: ReviewPull): boolean {
  if (
    sharedRepository() ||
    repo.toLowerCase() !== FACTORY.repo.toLowerCase() ||
    !sameHeadRepo(repo, pull)
  )
    return false;
  const project = ownerProjectOf(pull.body);
  return project !== null && !namesTeam(project, PROJECT.team);
}

/** How many launches a request gets whose session never appears (`failed`, review-runner.ts). */
export const REVIEW_START_ATTEMPTS = 3;
/**
 * How long a request's start may keep failing before it is given up, with at
 * least REVIEW_START_ATTEMPTS failures: longer than an hour, so that an outage
 * every request shares, such as the account's GitHub quota running out until
 * its hourly reset, only delays the queue.
 */
export const REVIEW_START_GIVE_UP_MS = 65 * 60_000;

/** What `crewmill review` and the review runner say of another project's pull request. */
export const OTHER_PROJECT_PULL =
  "its factory-owner-project line names another project, whose own review desk serves it: ask its review from that project's seat";

export const reviewTarget = (review: Pick<ReviewTarget, 'repo' | 'number'>) =>
  `${review.repo}#${review.number}`;

export const sameReview = (a: ReviewTarget, b: ReviewTarget) =>
  a.repo === b.repo &&
  a.number === b.number &&
  a.reviewer === b.reviewer &&
  a.head === b.head &&
  a.proofPlan === b.proofPlan;

export const reviewsEnabled = (paths: Pick<Paths, 'root'>) =>
  existsSync(join(paths.root, REVIEW_ROLLOUT));

const reviewsFile = (paths: Paths) => join(paths.root, 'review-sessions.json');

const TERMINAL_STATUSES = new Set<ReviewRequest['status']>([
  'finished',
  'stale',
  'failed',
]);

// Structural parsing only. Queue readers apply repositoryRows and the
// installation sweep checks the registry before accepting any evidence.
export function parseReviewRow(raw: unknown): ReviewRequest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as ReviewRequest;
  if (
    typeof row.repo !== 'string' ||
    typeof row.id !== 'string' ||
    !UUID.test(row.id) ||
    !/^[\w.-]+\/[\w.-]+$/.test(row.repo) ||
    !Number.isSafeInteger(row.number) ||
    row.number < 1 ||
    !['g5', 'g6'].includes(row.reviewer) ||
    typeof row.proofPlan !== 'boolean' ||
    (row.proofPlan &&
      (row.reviewer !== 'g5' ||
        !/^[0-9a-f]{64}$/.test(row.proofRevision ?? ''))) ||
    (row.rereviewReason !== undefined &&
      !validRereviewReason(row.rereviewReason)) ||
    (row.extraRound !== undefined && row.extraRound !== true) ||
    (row.grant !== undefined &&
      (row.extraRound !== true || !validGrantUse(row.grant))) ||
    (row.unstarted !== undefined &&
      row.unstarted !== 'other-project' &&
      row.unstarted !== 'start-failed') ||
    (row.ended !== undefined && row.ended !== 'agent-lost') ||
    (row.quotaStop !== undefined && row.quotaStop !== true) ||
    (row.quotaRetried !== undefined && row.quotaRetried !== true) ||
    typeof row.head !== 'string' ||
    !SHA.test(row.head) ||
    typeof row.requestedAt !== 'string' ||
    !Number.isFinite(Date.parse(row.requestedAt)) ||
    [
      row.retryAt,
      row.settledAt,
      row.troubleLoggedAt,
      row.failingSince,
      row.costRetrySince,
    ].some(
      (time) =>
        time !== undefined &&
        (typeof time !== 'string' || !Number.isFinite(Date.parse(time))),
    ) ||
    (row.costMissing !== undefined &&
      (typeof row.costMissing !== 'string' ||
        !COST_MISSING_REASON.test(row.costMissing))) ||
    (row.cost !== undefined &&
      row.cost.estimated !== undefined &&
      row.cost.estimated !== true) ||
    (row.cost?.unpricedRequests !== undefined &&
      (!Number.isSafeInteger(row.cost.unpricedRequests) ||
        row.cost.unpricedRequests < 1)) ||
    !Number.isSafeInteger(row.attempts) ||
    row.attempts < 0 ||
    (row.startFailures !== undefined &&
      (!Number.isSafeInteger(row.startFailures) || row.startFailures < 1)) ||
    !['queued', 'starting', 'active', 'finished', 'stale', 'failed'].includes(
      row.status,
    ) ||
    (row.host !== undefined &&
      (!isHostName(row.host) || row.host === LOCAL_HOST)) ||
    (row.workspace !== undefined &&
      (typeof row.workspace !== 'string' || !WORKSPACE.test(row.workspace))) ||
    (row.agent !== undefined &&
      (typeof row.agent !== 'string' || !UUID.test(row.agent)))
  )
    return undefined;
  const { tier, scope, ...rest } = row;
  const stored = readStoredTier(tier);
  // A scope that does not read is left out, as a tier is: the session's
  // start decides it again.
  const kept = readStoredScope(scope);
  return {
    ...rest,
    ...(stored ? { tier: stored } : {}),
    ...(kept ? { scope: kept } : {}),
  };
}

export function readReviews(paths: Paths): ReviewRequest[] {
  return reviewQueue(paths).rows;
}

// Persist the original name on archival as well as on queue saves.
const originalNames = new WeakMap<ReviewRequest, string>();

export function storedReviews(paths: Paths): ReviewRequest[] {
  let contents: string;
  try {
    contents = readFileSync(reviewsFile(paths), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const raw = JSON.parse(contents) as unknown;
  if (!Array.isArray(raw)) throw new Error('Unreadable review session state');
  return raw.map((item) => {
    const parsed = parseReviewRow(item);
    if (!parsed) throw new Error('Unreadable review session state');
    return parsed;
  });
}

function reviewQueue(paths: Paths, saved = storedReviews(paths)) {
  const queue = repositoryRows(paths, saved, (row) => row.requestedAt);
  for (const row of queue.rows)
    originalNames.set(row, queue.original(row).repo);
  return queue;
}

/** The rows read of one archive file, and how far it was read. */
interface ArchivedRead {
  rows: ReviewRequest[];
  /** Byte offset just past the last complete newline-terminated line read. */
  bytes: number;
}

/**
 * Read the archive files that may hold a row in scope, keeping the rows that
 * `match`. Given an earlier read, a file that only grew since is read from
 * where that read stopped.
 */
function readArchived(
  paths: Paths,
  scope: ReviewHistoryScope,
  match: (row: ReviewRequest) => boolean,
  earlier?: ReadonlyMap<string, ArchivedRead>,
): Map<string, ArchivedRead> {
  const read = new Map<string, ArchivedRead>();
  const resolve = savedRepository(paths);
  const sameRepo = (a: string, b: string) => {
    const name = resolve(a);
    // A reused name needs the row's date. The index only has a name.
    return name ? name.toLowerCase() === b.toLowerCase() : b === PRODUCT_REPO;
  };
  for (const file of reviewArchiveFiles(paths.root, scope, sameRepo)) {
    const before = earlier?.get(file);
    const grown = before !== undefined && archiveFileSize(file) >= before.bytes;
    const slice = readArchiveSlice(file, grown ? before.bytes : 0);
    const rows = grown ? [...before.rows] : [];
    for (const value of slice.values) {
      const row = parseReviewRow(value);
      if (!row) continue;
      const repo = resolve(row.repo, row.requestedAt);
      if (!repo) continue;
      row.repo = repo;
      if (match(row)) rows.push(row);
    }
    read.set(file, { rows, bytes: slice.bytes });
  }
  return read;
}

function archiveFileSize(file: string): number {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new Error('Unreadable review session archive');
    return stat.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

function dedupeById(rows: readonly ReviewRequest[]): ReviewRequest[] {
  const seen = new Set<string>();
  const unique: ReviewRequest[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    unique.push(row);
  }
  return unique;
}

const byRequestedOrder = (a: ReviewRequest, b: ReviewRequest) =>
  Date.parse(a.requestedAt) - Date.parse(b.requestedAt);

/** Whether a row is in scope: of the pull requests asked, and retired no earlier than asked. */
function inScope(scope: ReviewHistoryScope, archived: boolean) {
  const since = scope.since?.getTime();
  return (row: ReviewRequest) =>
    (!scope.pulls ||
      (row.repo === scope.pulls.repo && row.number >= scope.pulls.from)) &&
    (!archived ||
      since === undefined ||
      row.archivedAt === undefined ||
      !(Date.parse(row.archivedAt) < since));
}

/**
 * Retired review rows moved out of the live queue (the month files of
 * review-archive.ts and the earlier single file), deduplicated by request ID
 * and ordered by `requestedAt`. With a scope, only the rows in it, read from
 * the files that may hold them.
 */
export function readReviewArchive(
  paths: Paths,
  scope: ReviewHistoryScope = {},
): ReviewRequest[] {
  return dedupeById(
    [...readArchived(paths, scope, inScope(scope, true)).values()].flatMap(
      ({ rows }) => rows,
    ),
  ).sort(byRequestedOrder);
}

/**
 * Every review request in scope (all of them without one), deduplicated by
 * request ID and ordered by `requestedAt`: live rows of the pull requests
 * asked, and archived rows of them retired since the time asked. Reads the
 * live file before the archive so a concurrent compaction that moves a row
 * from live to archive never hides it from a lock-free reader.
 */
export function readAllReviews(
  paths: Paths,
  scope: ReviewHistoryScope = {},
): ReviewRequest[] {
  const live = readReviews(paths).filter(inScope(scope, false));
  const liveIds = new Set(live.map((row) => row.id));
  const archived = readReviewArchive(paths, scope).filter(
    (row) => !liveIds.has(row.id),
  );
  return [...archived, ...live].sort(byRequestedOrder);
}

/**
 * Whether a review row is retired (verdict and cost recorded, agent and
 * workspace archived) and old enough to move out of the live queue.
 */
export function isCompactableReview(
  row: ReviewRequest,
  now: Date,
  olderThanMs = REVIEW_COMPACT_AFTER_MS,
): boolean {
  if (
    !Number.isFinite(olderThanMs) ||
    olderThanMs < 0 ||
    typeof row.archivedAt !== 'string' ||
    !TERMINAL_STATUSES.has(row.status)
  )
    return false;
  const archived = Date.parse(row.archivedAt);
  return Number.isFinite(archived) && now.getTime() - archived >= olderThanMs;
}

/**
 * Compact already-loaded rows under `review-sessions.lock`: appends and fsyncs
 * eligible rows to `review-sessions-archive.jsonl` before rewriting the live
 * file, so a crash between them loses no row (and readers deduplicate by ID).
 */
export function compactLoadedReviews(
  paths: Paths,
  rows: ReviewRequest[],
  save: () => void,
  now: Date,
  olderThanMs = REVIEW_COMPACT_AFTER_MS,
): number {
  const toArchive: ReviewRequest[] = [];
  const kept: ReviewRequest[] = [];
  for (const row of rows) {
    if (isCompactableReview(row, now, olderThanMs)) toArchive.push(row);
    else kept.push(row);
  }
  if (!toArchive.length) return 0;
  ensureRoot(paths);
  const stored = toArchive.map((row) => ({
    ...row,
    repo: originalNames.get(row) ?? row.repo,
  }));
  appendReviewArchive(paths.root, stored, now, (path) =>
    refuseRealFactoryHome(path),
  );
  const previous = [...rows];
  rows.splice(0, rows.length, ...kept);
  try {
    save();
  } catch (error) {
    rows.splice(0, rows.length, ...previous);
    throw error;
  }
  return toArchive.length;
}

/**
 * Move retired review rows older than `olderThanMs` from `review-sessions.json`
 * to `review-sessions-archive.jsonl`. Returns how many rows were moved.
 */
export function compactReviews(
  paths: Paths,
  now: Date,
  options: { olderThanMs?: number; lockOptions?: LockOptions } = {},
): number {
  const olderThanMs = options.olderThanMs ?? REVIEW_COMPACT_AFTER_MS;
  return withReviews(
    paths,
    (rows, save) => compactLoadedReviews(paths, rows, save, now, olderThanMs),
    options.lockOptions,
  );
}

/**
 * Backfill missing `cost` fields onto live and archived review rows under
 * `review-sessions.lock`, clearing any `costMissing` or `costRetrySince`
 * markers. Returns the number of distinct review rows updated.
 */
export function backfillReviewCosts(
  paths: Paths,
  updates: ReadonlyMap<string, NonNullable<ReviewRequest['cost']>>,
  scope: ReviewHistoryScope = {},
  options: LockOptions = {},
): number {
  if (!updates.size) return 0;
  return withStoredReviews(
    paths,
    (saved, write) => {
      const updated = new Set<string>();
      let liveChanged = false;
      for (const row of saved) {
        if (row.cost) continue;
        const cost = updates.get(row.id);
        if (!cost) continue;
        row.cost = cost;
        delete row.costMissing;
        delete row.costRetrySince;
        liveChanged = true;
        updated.add(row.id);
      }
      if (liveChanged) write(saved);
      const archived = backfillReviewArchive(
        paths.root,
        updates,
        scope,
        (path) => refuseRealFactoryHome(path),
      );
      for (const id of archived) updated.add(id);
      return updated.size;
    },
    options,
  );
}

/**
 * The tier a new request for this head records: the head's own tier from its
 * files and labels, and never below a tier this pull request has had before,
 * on an earlier review row or in the ledger. A tier that cannot be read is the
 * earlier one, or none: a request is never held back by it. An automated
 * pass that must stay quick passes `readFiles` false and relies on the earlier
 * tiers and the labels.
 */
export function requestTier(
  paths: Paths,
  run: Runner,
  repo: string,
  number: number,
  head: string,
  labels: readonly string[],
  readFiles = true,
  state?: FactoryState,
): StoredTier | undefined {
  try {
    const earlier = readAllReviews(paths, { pulls: { repo, from: number } })
      .filter((row) => row.repo === repo && row.number === number)
      .map((row) => row.tier);
    if (repo === PRODUCT_REPO)
      earlier.push(
        readStoredTier(
          (state ?? current(paths)).subjects[`pr:${number}`]?.fields.reviewTier,
        ),
      );
    return tierForHead(run, repo, number, head, labels, earlier, readFiles);
  } catch {
    return undefined;
  }
}

/** How long callers that wait for the review queue or dispatch lock wait before failing. */
export const REVIEW_LOCK_WAIT = 60_000;

/** Serialize reads and writes of the review session queue across requests, verdicts and dispatch passes. */
export function withReviews<T>(
  paths: Paths,
  action: (rows: ReviewRequest[], save: () => void) => T,
  options: LockOptions = {},
): T {
  return withStoredReviews(
    paths,
    (saved, write) => {
      const queue = reviewQueue(paths, saved);
      return action(queue.rows, () => write(queue.stored(queue.rows)));
    },
    options,
  );
}

/** Include inactive repositories only for explicit session retirement. */
export function withStoredReviews<T>(
  paths: Paths,
  action: (saved: ReviewRequest[], write: (rows: ReviewRequest[]) => void) => T,
  options: LockOptions = {},
): T {
  ensureRoot(paths);
  return withLock(
    join(paths.root, 'review-sessions.lock'),
    () => {
      return action(storedReviews(paths), (rows) =>
        writePrivate(reviewsFile(paths), JSON.stringify(rows) + '\n'),
      );
    },
    { timeoutMs: REVIEW_LOCK_WAIT, ...options },
  );
}

/**
 * Queue the review each overdue `review-waiting` line of a product PR asks
 * for, and return the lines that are left to notify. The tier comes from the
 * ledger and the labels, with no file read, so a slow product script cannot
 * stretch the watch pass: the collector read this head's files when it was
 * pushed.
 */
/** What the review-ready pass reads and writes of a product pull request. */
export interface ReadyPulls {
  /**
   * The pull request's body, head and head branch, and its base branch when
   * GitHub gave one, or null when unreadable.
   */
  read(number: number): {
    body: string;
    head: string;
    branch: string;
    base?: string;
    labels?: { name: string }[];
  } | null;
  /** Write the body; whether GitHub then holds it. */
  write(number: number, body: string): boolean;
  /**
   * Whether the Draft checks passed on this head, whoever owns the pull
   * request: the check notice's record when it has one, otherwise the head's
   * own Draft runs.
   */
  green(number: number, head: string, branch: string): boolean;
  /**
   * Whether the pull request's own change is the same at both heads, each
   * against its merge base: the approval-carry rule, so commits since the
   * stated head only merged the base. Unreadable counts as different.
   */
  samePatch(stated: string, head: string): boolean;
  /**
   * Whether every commit of the pull request's own since the stated head is
   * a merge of the base, the stated head an ancestor of this one: design
   * rule 1 of the pull request mover (issue 3), which also lets the head
   * line move over a merge that resolved a conflict, whose resolution the
   * re-review then sees. Unreadable, or more commits than GitHub lists,
   * counts as no.
   */
  baseMergesOnly(stated: string, head: string): boolean;
}

/** At most this many pull requests are read for their Self-check in a pass. */
export const READY_READS = 10;

/** A head whose Draft checks were not green is read again after this long. */
export const READY_RECHECK_MS = 5 * 60_000;

/**
 * What the review-ready pass remembers of a head between passes, so that a
 * head already told about, or not green yet, costs no read each tick: per
 * pull request, its head, when its checks were last not green, and per gate
 * the notice already built. The watch tick is its only writer.
 */
type ReadyRecord = Record<
  string,
  {
    head: string;
    notGreenAt?: number;
    mergeUnknownAt?: number;
    told?: Partial<Record<Reviewer, string>>;
  }
>;

const readyFile = (paths: Paths) => join(paths.root, 'review-ready.json');

function readReady(paths: Paths): ReadyRecord {
  try {
    const parsed: unknown = JSON.parse(readFileSync(readyFile(paths), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {};
    const record: ReadyRecord = {};
    for (const [number, entry] of Object.entries(parsed)) {
      if (!/^[1-9]\d{0,9}$/.test(number) || !entry || typeof entry !== 'object')
        continue;
      const { head, notGreenAt, told, mergeUnknownAt } = entry as Record<
        string,
        unknown
      >;
      if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head)) continue;
      const kept: ReadyRecord[string] = { head };
      if (typeof notGreenAt === 'number' && Number.isFinite(notGreenAt))
        kept.notGreenAt = notGreenAt;
      if (typeof mergeUnknownAt === 'number' && Number.isFinite(mergeUnknownAt))
        kept.mergeUnknownAt = mergeUnknownAt;
      if (told && typeof told === 'object')
        for (const gate of ['g5', 'g6'] as const) {
          const line = (told as Record<string, unknown>)[gate];
          if (
            typeof line === 'string' &&
            line.startsWith(
              `ACTION review-self-check pr:${number} ${gate}:${head} `,
            )
          )
            (kept.told ??= {})[gate] = line;
        }
      record[number] = kept;
    }
    return record;
  } catch {
    // Missing or damaged: start again from GitHub. At worst a head is read
    // once more, and its notice is deduplicated by the notice route.
    return {};
  }
}

const WAITING_LINE =
  /^ACTION (review-waiting|review-ready) pr:([1-9]\d{0,9}) (g5|g6):([0-9a-f]{40}) (\d+)$/;

export function queueOverdueReviews(
  paths: Paths,
  state: FactoryState,
  lines: readonly string[],
  now: Date,
  err: (text: string) => void,
  pulls?: ReadyPulls,
  checkRequest: CheckRequestSettings | null = CHECK_REQUEST,
): string[] {
  // A damaged queue file costs only this queueing: the lines are still
  // returned, so the notices that follow go out, as each line's own catch did.
  // Only the history of the pull requests the lines name is read.
  const numbers = lines.flatMap((line) => {
    const number = WAITING_LINE.exec(line)?.[2];
    return number ? [Number(number)] : [];
  });
  let rows: ReviewRequest[] | undefined;
  try {
    rows = numbers.length
      ? readAllReviews(paths, {
          pulls: { repo: PRODUCT_REPO, from: Math.min(...numbers) },
        })
      : [];
  } catch {
    err('crewmill watch: could not queue an overdue review\n');
  }
  const read = new Map<
    number,
    { body: string; head: string; branch: string } | null
  >();
  const same = new Map<string, boolean>();
  const before = readReady(paths);
  const ready: ReadyRecord = {};
  const reported = new Set<string>();
  const notices: string[] = [];
  const kept = lines.filter((line) => {
    const match = WAITING_LINE.exec(line);
    if (!match) return true;
    const [, kind, number, reviewer, head, age] = match;
    const subject = state.subjects[`pr:${number}`];
    const target: ReviewTarget = {
      repo: PRODUCT_REPO,
      number: Number(number),
      reviewer: reviewer as Reviewer,
      head: head!,
      proofPlan: false,
    };
    // A review already asked for this head stays as it is: nothing to read.
    const asked = rows && standingRequest(rows, target, false) !== undefined;
    // A round past the configured limit is the lead's to allow, not the
    // watch's: the builder's own request says so (review-cap.ts).
    // Never auto-queue a gate absent from `review.policy.default` or cleared by
    // the PR's observed policy gates (except an explicit G6 label).
    const gate = reviewer as Reviewer;
    const labels = Array.isArray(subject?.fields.labels)
      ? subject.fields.labels
      : [];
    const allowed =
      gate === 'g5'
        ? REVIEW_POLICY.gateInDefault('g5') &&
          (!subject || g5Needed(subject) !== false)
        : (REVIEW_POLICY.gateInDefault('g6') ||
            REVIEW_POLICY.guardedPathsFloor ||
            labelsNeedG6(labels)) &&
          (!subject || g6Needed(subject) !== false);
    const limit = REVIEW_POLICY.maxRoundsFor(gate);
    const capped =
      limit !== null &&
      rows !== undefined &&
      spentRereview(
        sessionVerdicts(
          rows,
          PRODUCT_REPO,
          Number(number),
          reviewer as Reviewer,
        ),
        limit,
      ) !== undefined;
    // Reuse the collected rollup. All gates on a head share the same
    // deadline and the same informational line.
    let uncertain = false;
    if (
      rows &&
      subject?.fields.foreign_head === false &&
      allowed &&
      !asked &&
      !capped
    ) {
      if (subject.sha !== head) return false;
      const merge =
        state.collectors.github?.ok === false
          ? undefined
          : subject.fields.mergeable;
      const entry = (ready[number!] ??= { head: head! });
      if (entry.head !== head) return false;
      const prior = before[number!];
      if (prior?.head === head && prior.mergeUnknownAt !== undefined)
        entry.mergeUnknownAt ??= prior.mergeUnknownAt;
      const answer = automaticMerge(merge, entry, now.getTime());
      if (answer === 'conflict') {
        err(
          `crewmill watch: ${PRODUCT_REPO}#${number} at ${head}: ${MERGE_CONFLICT}\n`,
        );
        return false;
      }
      if (answer === 'wait') return false;
      uncertain = answer === 'unconfirmed';
    }
    // Under a check request a review is asked only once the head's
    // requested checks passed (check-request.ts): before that it is spent.
    const checksPassed =
      !subject || checksWait(subject, now.getTime(), checkRequest) === null;
    if (
      rows &&
      subject?.fields.foreign_head === false &&
      allowed &&
      checksPassed &&
      !asked &&
      !capped &&
      (kind === 'review-waiting' ||
        readyToAsk(
          Number(number),
          reviewer as Reviewer,
          head!,
          // A priority head waits at most PRIORITY_CEILING_MIN for its
          // Self-check (issue 505, item 8), never for its Draft checks.
          Number(age) >= limitFor(labels, REVIEW_WAIT_MIN),
        ))
    ) {
      try {
        const labels = subject.fields.labels;
        const tier = requestTier(
          paths,
          // Nothing is read: the runner is never called.
          () => ({ code: 1, stdout: '', stderr: 'no reads' }),
          PRODUCT_REPO,
          Number(number),
          head!,
          Array.isArray(labels)
            ? labels.filter(
                (label): label is string => typeof label === 'string',
              )
            : [],
          false,
          state,
        );
        const queued = enqueueReview(
          paths,
          {
            repo: PRODUCT_REPO,
            number: Number(number),
            reviewer: reviewer as Reviewer,
            head: head!,
            proofPlan: false,
            ...(tier ? { tier } : {}),
          },
          now,
          false,
        );
        if (queued && uncertain && !reported.has(number!)) {
          reported.add(number!);
          err(
            `crewmill watch: ${PRODUCT_REPO}#${number} at ${head}: ${MERGE_UNCONFIRMED}\n`,
          );
        }
      } catch {
        err('crewmill watch: could not queue an overdue review\n');
      }
    }
    return false;
  });
  if (
    (pulls || numbers.length) &&
    JSON.stringify(ready) !== JSON.stringify(before)
  )
    try {
      writePrivate(readyFile(paths), JSON.stringify(ready) + '\n');
    } catch {
      err('crewmill watch: could not record the ready heads\n');
    }
  return [...kept, ...notices];

  /**
   * Whether a review-ready head may be asked now. It waits, telling nobody,
   * until the Draft checks passed on it: a head ready this long has not moved
   * for REVIEW_GRACE_MIN, and a review of a red head is spent. Then its
   * Self-check for the gate must be complete, except for a head line the
   * factory may write: one missing from an otherwise complete Self-check, or
   * one naming a head whose own change is this head's (only base merges
   * since). Otherwise the owner is told once what is missing, and the review
   * waits for the owner, whom the notice tells how to ask it, or for
   * REVIEW_WAIT_MIN. A head told about, or not green within READY_RECHECK_MS,
   * is not read again (review-ready.json), so READY_READS goes to the rest.
   */
  function readyToAsk(
    number: number,
    gate: Reviewer,
    head: string,
    selfCheckDue = false,
  ): boolean {
    if (!pulls) return false;
    const key = String(number);
    const known = before[key]?.head === head ? before[key] : undefined;
    const entry = (ready[key] ??= { head });
    if (entry.head !== head) return false;
    // Told once for this head and gate: the notice stands, with no read,
    // until its Self-check wait is over.
    const told = entry.told?.[gate] ?? known?.told?.[gate];
    if (told) {
      (entry.told ??= {})[gate] = told;
      notices.push(told);
      if (!selfCheckDue) return false;
    }
    const notGreenAt = entry.notGreenAt ?? known?.notGreenAt;
    if (
      notGreenAt !== undefined &&
      now.getTime() - notGreenAt < READY_RECHECK_MS
    ) {
      entry.notGreenAt = notGreenAt;
      return false;
    }
    if (!read.has(number)) {
      if (read.size >= READY_READS) {
        if (known) Object.assign(entry, known);
        return false;
      }
      const pull = pulls.read(number);
      read.set(number, pull);
      if (pull?.head === head && !pulls.green(number, head, pull.branch)) {
        entry.notGreenAt = now.getTime();
        read.set(number, null);
      }
    }
    const pull = read.get(number);
    if (!pull || pull.head !== head) return false;
    if (told) return true;
    const missing = selfCheckMissing(pull.body, [gate], head);
    if (!missing.length || selfCheckDue) return true;
    const stated = statedHead(pull.body);
    if (
      missing.every(isHeadLineItem) &&
      (stated === undefined || (stated !== null && headMoves(stated, head)))
    ) {
      const body = withHeadLine(pull.body, head);
      if (body !== null && pulls.write(number, body)) {
        read.set(number, { ...pull, body });
        err(
          `crewmill watch: wrote the Self-check head line of ${PRODUCT_REPO}#${number} for ${head}\n`,
        );
        return true;
      }
    }
    const notice = `ACTION review-self-check pr:${number} ${gate}:${head} ${missing.map(missingId).join(',')}`;
    (entry.told ??= {})[gate] = notice;
    notices.push(notice);
    return false;
  }

  /**
   * Whether the head line may move from the stated head to this one, once per
   * pair of heads in a pass: the same change at both, or only base merges
   * since (each costs the same two compares).
   */
  function headMoves(stated: string, head: string): boolean {
    const key = `${stated} ${head}`;
    if (!same.has(key))
      same.set(
        key,
        pulls!.samePatch(stated, head) || pulls!.baseMergesOnly(stated, head),
      );
    return same.get(key)!;
  }
}

/** A Self-check gap as one token for a notice line. */
export const missingId = (item: string) =>
  isHeadLineItem(item) ? 'head-line' : item.startsWith('a ') ? 'section' : item;

/**
 * Whether a plain request for the same review asks a failed one again. A
 * comment it posted counts for its gate and stands, so asking again would only
 * spend another session; a product G6 approval is the exception, because its
 * label is added after the comment and may be missing.
 */
export const failedAsksAgain = (row: ReviewRequest) =>
  !row.verdict?.id ||
  (row.repo === PRODUCT_REPO &&
    row.reviewer === 'g6' &&
    row.verdict.word === 'APPROVE');

/**
 * The marker that ends the verdict comment a review session posts for this
 * request (`crewmill verdict`), and the one earlier versions wrote.
 */
export const reviewRequestMarkers = (id: string): [string, string] => [
  `<!-- factory-review-request: ${id} -->`,
  `<!-- ${TASK_PROJECT.prefix}-review-request: ${id} -->`,
];

const sameRequests = (rows: readonly ReviewRequest[], target: ReviewTarget) =>
  rows.filter((row) => sameReview(row, target));

/**
 * The request `enqueueReview` returns for a plain request on this target, if
 * one stands: the latest for the same review and proof plan, unless it failed
 * and a manual request (`retryFailed`) asks it again, archived or not. One rule
 * for the dedup and for every caller that skips work for a review already
 * asked.
 */
export function standingRequest(
  rows: readonly ReviewRequest[],
  target: ReviewTarget,
  retryFailed: boolean,
): ReviewRequest | undefined {
  const last = sameRequests(rows, target).at(-1);
  return last &&
    (!retryFailed || last.status !== 'failed' || !failedAsksAgain(last))
    ? last
    : undefined;
}

/**
 * The reason of a lost re-review that a plain request asks again: the
 * replacement keeps it, so the notice's command needs no `--again`.
 */
export function lostRereviewReason(
  rows: readonly ReviewRequest[],
  target: ReviewTarget,
): string | undefined {
  const last = sameRequests(rows, target).at(-1);
  return last?.status === 'failed' && failedAsksAgain(last)
    ? last.rereviewReason
    : undefined;
}

/**
 * Whether the latest request for this review is a round the lead allowed
 * (`--extra-round`) whose session was lost before it tried a verdict: the
 * plain request a lost notice names asks it again with the same allowance, as
 * a lost re-review keeps its reason, so the round costs no second trip to the
 * lead. A row holding a verdict word without a comment ID may have posted it
 * (`crewmill verdict` saves the word before the post, and the response can be
 * lost), so that round goes back to the lead.
 */
export function lostExtraRound(
  rows: readonly ReviewRequest[],
  target: ReviewTarget,
): boolean {
  const last = sameRequests(rows, target).at(-1);
  return (
    last?.status === 'failed' &&
    last.extraRound === true &&
    last.verdict === undefined
  );
}

/**
 * Record a request unless an earlier one for the same review stands.
 *
 * A manual request (`retryFailed`) asks a failed session again, archived or
 * not: the command a lost notice names must queue a review even when cleanup
 * of the failed row has not finished. A retry keeps the reason of the
 * re-review it replaces. `--again` treats a failed row as a review only for a
 * verdict it posted. The automatic callers pass `false` and never retry.
 */
export function enqueueReview(
  paths: Paths,
  target: ReviewTarget,
  now: Date,
  retryFailed = true,
  /** A re-review reason may open the first request on a head whose approval was carried. */
  carried = false,
  lockOptions?: LockOptions,
): ReviewRequest | undefined {
  // Read archive matches before taking the queue lock so holds stay brief:
  // only this pull request's, from the files that may hold them.
  const scope: ReviewHistoryScope = {
    pulls: { repo: target.repo, from: target.number },
  };
  const match = (row: ReviewRequest) => sameReview(row, target);
  const before = readArchived(paths, scope, match);
  return withReviews(
    paths,
    (rows, save) => {
      if (target.repo === PRODUCT_REPO) requireVerifiedRepository(paths);
      // A compaction since may have appended to a file or begun a new one.
      const archived = [
        ...readArchived(paths, scope, match, before).values(),
      ].flatMap((one) => one.rows);
      const liveIds = new Set(rows.map((row) => row.id));
      const same = [
        ...dedupeById(archived).filter((row) => !liveIds.has(row.id)),
        ...sameRequests(rows, target),
      ].sort(byRequestedOrder);
      const reason = target.rereviewReason;
      let kept: string | undefined;
      if (reason !== undefined) {
        const reviews = retryFailed
          ? same.filter((row) => row.status !== 'failed' || row.verdict?.id)
          : same;
        const latest = reviews.at(-1);
        if (!latest && !carried) return undefined;
        if (
          latest &&
          ((latest.status !== 'finished' && latest.status !== 'failed') ||
            latest.verdict?.word !== 'CHANGES' ||
            reviews.some((row) => row.rereviewReason === reason))
        )
          return latest;
      } else {
        const standing = standingRequest(same, target, retryFailed);
        if (standing) return standing;
        kept = lostRereviewReason(same, target);
      }
      const requested: ReviewRequest = {
        ...target,
        ...(kept !== undefined ? { rereviewReason: kept } : {}),
        id: randomUUID(),
        requestedAt: now.toISOString(),
        status: 'queued',
        attempts: 0,
      };
      // Spent before the row is saved: a row whose save fails leaves the
      // lead to grant again, never a grant that pays for two rounds.
      if (target.grant) spendGrant(paths, target.grant.id, requested.id, now);
      rows.push(requested);
      save();
      return requested;
    },
    lockOptions,
  );
}

export function getReviewPull(
  run: Runner,
  target: Pick<ReviewTarget, 'repo' | 'number'>,
): ReviewPull {
  return json<ReviewPull>(run, 'gh', [
    'api',
    `repos/${target.repo}/pulls/${target.number}`,
  ]);
}

export const MERGE_CONFLICT =
  'This head conflicts with the base. Merge the base first, resolve the conflicts and push.';
export const MERGE_UNCONFIRMED =
  'GitHub could not confirm mergeability. Proceeding without confirmation.';
export const MERGE_RECHECK_MS = 10 * 60_000;

/** The watch and mover each keep their clock in the record for this head.
 * A known answer clears the clock. Expiry never changes the collected fact. */
export function automaticMerge(
  value: unknown,
  record: { mergeUnknownAt?: number },
  now: number,
) {
  if (value === 'MERGEABLE' || value === 'CONFLICTING') {
    delete record.mergeUnknownAt;
    return value === 'CONFLICTING' ? 'conflict' : 'clean';
  }
  record.mergeUnknownAt = Math.min(record.mergeUnknownAt ?? now, now);
  return now - record.mergeUnknownAt < MERGE_RECHECK_MS
    ? 'wait'
    : 'unconfirmed';
}

export function reviewCandidate(run: Runner, repo: string, number: number) {
  const target = { repo, number };
  const pull = getReviewPull(run, target);
  if (pull.state !== 'open' || typeof pull.mergeable === 'boolean') return pull;
  // GitHub computes mergeability asynchronously. A failed probe cannot
  // override the validated PR metadata. Validate the second snapshot when
  // available, including its owner and head, before using it.
  sleepSync(800);
  try {
    return (
      getReviewPull(
        (cmd, args, opts) => run(cmd, args, { ...opts, timeoutMs: 2000 }),
        target,
      ) ?? pull
    );
  } catch {
    return pull;
  }
}

/** What a request that failed for a passing reason says: asking again may work. */
export const REVIEW_QUEUE_BUSY =
  'crewmill review: the review queue is busy; run the same command again';
export const REVIEW_REQUEST_FAILED =
  'crewmill review: could not read the pull request or record the request';

function liveReviewChecks(run: Runner, number: number, expectedHead: string) {
  const deadline = performance.now() + 6000;
  const bounded: Runner = (cmd, args, options) => {
    const timeoutMs = Math.floor(deadline - performance.now());
    if (timeoutMs <= 0) throw new LiveReadError('request timed out');
    const result = run(cmd, args, { ...options, timeoutMs });
    if (result.signal || performance.now() >= deadline)
      throw new LiveReadError('request timed out');
    const limit =
      /rate.limit exceeded|rate_limited|secondary rate limit|HTTP 429/i;
    if (result.code !== 0 && limit.test(result.stderr))
      throw new LiveReadError('API limit reached');
    if (args[1] === 'graphql') {
      const { errors } = JSON.parse(result.stdout);
      if (
        Array.isArray(errors) &&
        errors.some(
          (error) => limit.test(error?.type) || limit.test(error?.message),
        )
      )
        throw new LiveReadError('API limit reached');
    }
    return result;
  };
  try {
    if (rateProblem(bounded)) return 'API limit reached';
    const checks = batchRollups(bounded, [number], {
      expectedHead,
      includeRequestSuites: true,
    }).get(number);
    return checks?.head ? checks : 'request failed';
  } catch (error) {
    return error instanceof LiveReadError ? error.message : 'request failed';
  }
}

interface RequestDeps {
  /** The watch retries with the next collection. */
  automatic?: boolean;
  paths: Paths;
  run: Runner;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
  legacy: (target: ReviewTarget) => number;
  /** Whether the caller is the lead's session or the owner's shell, who may allow an extra G5 round. */
  lead?: boolean;
  /**
   * The caller's session ID (`callerSessionId`): the pull request's owner
   * session may spend the lead's grant of an extra round (review-grants.ts).
   */
  session?: string;
  /** Lock options for taking the review queue lock (tests shorten the wait). */
  lockOptions?: LockOptions;
  /** The project's check request; CHECK_REQUEST when absent (tests). */
  checkRequest?: CheckRequestSettings | null;
  /** How a delta review reads the change since the approved head; with git in the scratch root when absent. */
  ownDelta?: OwnDeltaReader;
}

export function requestReview(args: string[], deps: RequestDeps): number {
  const usage =
    'usage: crewmill review <owner/repo>#<pr> [--as g5|g6] [--head <sha>] [--again <reason>] [--extra-round] [--checklist]';
  if (args.length === 1 && args[0] === '--help') {
    deps.out(usage);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        as: { type: 'string' },
        head: { type: 'string' },
        'proof-plan': { type: 'boolean' },
        again: { type: 'string' },
        'extra-round': { type: 'boolean' },
        checklist: { type: 'boolean' },
      },
    });
  } catch {
    deps.err(usage);
    return 2;
  }
  const [target] = parsed.positionals;
  const [name, pr] = target?.split('#') ?? [];
  const repo = [PRODUCT_REPO, FACTORY.repo].find(
    (one) =>
      one.toLowerCase() ===
      repositoryAfterRename(FACTORY.repo, name?.toLowerCase() ?? ''),
  );
  const number = Number(pr);
  const asked = parsed.values.as;
  const expected = parsed.values.head;
  const checklist = parsed.values.checklist ?? false;
  const reason = parsed.values.again?.trim();
  const extra = parsed.values['extra-round'] ?? false;
  if (parsed.values['proof-plan']) {
    deps.err(PROOF_PLAN_REFUSAL);
    return 2;
  }
  if (
    parsed.positionals.length !== 1 ||
    !repo ||
    target !== `${name}#${number}` ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    (asked !== undefined && asked !== 'g5' && asked !== 'g6') ||
    (checklist && (reason !== undefined || extra)) ||
    (extra && (!asked || REVIEW_POLICY.maxRoundsFor(asked) === null)) ||
    (expected !== undefined && !SHA.test(expected))
  ) {
    deps.err(usage);
    return 2;
  }
  const reviewer: Reviewer | undefined = asked;
  if (extra && !deps.lead) {
    deps.err(
      `crewmill review: --extra-round is the lead's: send the lead a DECISION: asking for another ${reviewer!.toUpperCase()} round`,
    );
    return 2;
  }

  if (reason !== undefined && !validRereviewReason(reason)) {
    deps.err(
      `crewmill review: --again requires a nonblank reason of at most ${MAX_REREVIEW_REASON_BYTES} bytes`,
    );
    return 2;
  }
  if (reason !== undefined && !reviewer) {
    deps.err('crewmill review: --again needs --as, the gate to ask again');
    return 2;
  }

  try {
    if (repo === PRODUCT_REPO && !checklist)
      requireVerifiedRepository(deps.paths);
    const enabled = reviewsEnabled(deps.paths);
    if (reason !== undefined && !enabled) {
      deps.err('crewmill review: --again requires the review session queue');
      return 1;
    }
    if (!enabled && !reviewer && !checklist) {
      deps.err(
        'crewmill review: without the review session queue, name one gate with --as',
      );
      return 2;
    }
    const pull = checklist
      ? getReviewPull(deps.run, { repo, number })
      : reviewCandidate(deps.run, repo, number);
    const head = pull.head?.sha;
    if (!reviewableHead(repo, pull)) {
      deps.err(
        'crewmill review: the head must belong to the pull request repository',
      );
      return 1;
    }
    if (
      pull.state !== 'open' ||
      !head ||
      !SHA.test(head) ||
      (expected && expected !== head)
    ) {
      deps.err(
        'crewmill review: the pull request is closed or the requested head has moved',
      );
      return 1;
    }
    // This desk's gates, policy and sessions are not that project's.
    if (otherProjectPull(repo, pull)) {
      deps.err(
        `crewmill review: ${repo}#${number} is not reviewed here: ${OTHER_PROJECT_PULL}`,
      );
      return 1;
    }
    // Read once, and only for a request that makes a new row.
    let tier: StoredTier | undefined;
    let tierRead = false;
    const tierOnce = () => {
      if (!tierRead) {
        tierRead = true;
        tier = requestTier(
          deps.paths,
          deps.run,
          repo,
          number,
          head,
          (pull.labels ?? []).flatMap(({ name }) => (name ? [name] : [])),
        );
      }
      return tier;
    };
    const extraRounds = new Set<Reviewer>();
    const grantsSpent = new Map<Reviewer, RoundGrant>();
    const review = (gate: Reviewer, again?: string): ReviewTarget => {
      const target: ReviewTarget = {
        repo,
        number,
        reviewer: gate,
        proofPlan: false,
        head,
        ...(again !== undefined ? { rereviewReason: again } : {}),
        ...(extraRounds.has(gate) ? { extraRound: true as const } : {}),
        ...(grantsSpent.has(gate)
          ? {
              grant: {
                id: grantsSpent.get(gate)!.id,
                by: grantsSpent.get(gate)!.by,
                reason: grantsSpent.get(gate)!.reason,
              },
            }
          : {}),
      };
      // The legacy path records no row, so it reads nothing, and a request
      // already queued for this head is returned as it is, so it reads nothing
      // either. An explicit re-review makes a new row, so it reads.
      const made =
        enabled &&
        (again !== undefined ||
          !standingRequest(
            readAllReviews(deps.paths, { pulls: { repo, from: number } }),
            target,
            true,
          ));
      const scope = made ? scopeOf(gate) : undefined;
      // A delta review's tier is its delta's; a full review's, or a delta's
      // whose diff could not be read, is the whole pull request's.
      const stored = made ? (deltaTier(scope) ?? tierOnce()) : undefined;
      return {
        ...target,
        ...(stored ? { tier: stored } : {}),
        ...(scope ? { scope } : {}),
      };
    };
    // Whether the gate reviews the whole change or only the change since the
    // head it approved; unreadable comments leave it to the session's start.
    const delta = deps.ownDelta ?? fetchedDeltaReader();
    const scopeOf = (gate: Reviewer): ReviewScope | undefined => {
      try {
        return decideScope(
          { repo, number, reviewer: gate, head },
          pull,
          readComments(),
          reviewerLogin(repo),
          { fork: forkHead(repo, pull), delta },
        );
      } catch {
        return undefined;
      }
    };
    const deltaTier = (scope: ReviewScope | undefined) => {
      const base = pull.base?.sha;
      if (scope?.kind !== 'delta' || !base) return undefined;
      try {
        const change = delta(repo, { from: scope.from, head, base });
        return 'problem' in change
          ? undefined
          : tierOfDelta(
              repo,
              change,
              scope.from,
              head,
              (pull.labels ?? []).flatMap(({ name }) => (name ? [name] : [])),
            );
      } catch {
        return undefined;
      }
    };
    const report = (row: ReviewRequest) =>
      deps.out(
        `${row.status}: ${row.reviewer.toUpperCase()} ${reviewTarget(row)} at ${head}${row.scope?.from ? ` (${scopeText(row.scope)})` : ''}${row.grant ? ' (extra round the lead granted)' : row.extraRound ? ' (extra round the lead allowed)' : ''}`,
      );
    // A final review asks every gate the change needs under the review policy;
    // when no explicit policy is set, G5 reviews every change and asking G6
    // says the builder knows it is needed.
    const gates = (): Reviewer[] => {
      if (!REVIEW_POLICY.hasExplicitPolicy && reviewer === 'g6')
        return ['g5', 'g6'];
      const policyGates = requiredGates(
        deps.run,
        repo,
        { number, labels: pull.labels, base: pull.base },
        head,
      );
      return reviewer && !policyGates.includes(reviewer)
        ? (['g5', 'g6'] as const).filter(
            (gate) => gate === reviewer || policyGates.includes(gate),
          )
        : policyGates;
    };
    if (checklist) {
      const needed = gates();
      deps.out(
        needed.length
          ? checklistText(needed, head)
          : `No review gates are required for ${repo}#${number} at ${head}.`,
      );
      return 0;
    }
    // Under a check request a product head is reviewed only once its
    // requested checks passed (check-request.ts), whoever asks; the lead may
    // still ask, and is told what the head waits on. It comes after the round
    // cap: a refusal past the limit is final and needs no collected state.
    const checksRefusal = (): string | undefined => {
      const checkRequest =
        deps.checkRequest === undefined ? CHECK_REQUEST : deps.checkRequest;
      if (checkRequest && repo === PRODUCT_REPO) {
        const state = current(deps.paths);
        const subject = state.subjects[`pr:${number}`];
        const now = deps.now().getTime();
        let wait =
          !subject || subject.sha !== head
            ? 'unseen'
            : checksWait(subject, now, checkRequest);
        let detail = '';
        if (
          subject &&
          !deps.automatic &&
          (wait === 'failed' || wait === 'running' || wait === 'missing')
        ) {
          const live = liveReviewChecks(deps.run, number, head);
          if (
            live === 'head changed while reading' ||
            (typeof live !== 'string' && live.head !== head)
          ) {
            const github = state.collectors.github;
            const at = github?.ok ? github.ts : subject.updated;
            return `crewmill review: the requested head has moved (head changed while reading, based on facts collected at ${at})`;
          }
          if (typeof live !== 'string') {
            const askedAt = subject.fields.checks_requested_at;
            const evidence =
              typeof askedAt === 'string'
                ? { askedAt, suites: live.requestSuites ?? null }
                : undefined;
            const facts = checkRequestFacts(live.items, checkRequest, evidence);
            const fields = {
              ...subject.fields,
              checksReadAt: now,
              requestedChecks: facts.requestedChecks,
              requiredChecksMissing: facts.requiredChecksMissing ?? null,
            };
            wait = checksWait({ ...subject, fields }, now, checkRequest);
            const jobs = evidence
              ? live.items.map((item) => ({ ...item, runStatus: undefined }))
              : live.items;
            const blocked = new Map<string, string>();
            for (const name of checkRequest.checks) {
              const result = requestedChecksOf(jobs, {
                ...checkRequest,
                checks: [name],
              });
              if (result !== 'success') blocked.set(name, result);
            }
            for (const name of facts.requiredChecksMissing ?? [])
              if (!blocked.has(name)) blocked.set(name, 'absent');
            if (blocked.size)
              detail =
                ' (' +
                [...blocked]
                  .map(([name, result]) => name + ': ' + result)
                  .join(', ') +
                ')';
          } else {
            const github = state.collectors.github;
            const at = github?.ok ? github.ts : subject.updated;
            detail = ` (live checks unavailable: ${live}, based on facts collected at ${at})`;
          }
        }
        const why =
          wait === 'unseen'
            ? `the factory has not collected ${head} yet; ask again in a few minutes`
            : wait === 'not-requested'
              ? `no checks are requested for ${head}: run crewmill-task request-checks pr:${number} first`
              : wait === 'unknown'
                ? `the requested checks on ${head} are unknown; ask again after the next collection`
                : wait === 'failed'
                  ? `the requested checks failed on ${head}; ask again once they pass`
                  : wait === 'running'
                    ? `the requested checks have not passed on ${head} yet; ask again once they have`
                    : wait === 'missing'
                      ? `required checks missing on head ${head}: rerun them, or run crewmill-task request-checks pr:${number} again`
                      : null;
        if (why && !deps.lead) return `crewmill review: ${why}${detail}`;
        if (why)
          deps.err(
            `crewmill review: asking as the lead, although ${why}${detail}`,
          );
      }
      return undefined;
    };
    // Round cap: a new round past the gate's limit is refused unless the lead
    // allowed it, and only such a round is marked as the lead's. A request
    // already standing for this head is no new round, and makes no new row.
    let comments: ReturnType<typeof issueCommentsRest> | undefined;
    const readComments = () =>
      (comments ??= issueCommentsRest(deps.run, number, repo));
    const gateCapped = (gate: Reviewer) => {
      const limit = REVIEW_POLICY.maxRoundsFor(gate);
      if (limit === null) return undefined;
      const rows = enabled
        ? readAllReviews(deps.paths, { pulls: { repo, from: number } })
        : [];
      const again = reviewer === gate ? reason : undefined;
      const asking: ReviewTarget = {
        repo,
        number,
        reviewer: gate,
        proofPlan: false,
        head,
      };
      if (enabled && again === undefined && standingRequest(rows, asking, true))
        return undefined;
      // GitHub's comments hold every verdict, the sessions' records those
      // GitHub may not attribute to the reviewer's login: either can show it.
      const spent =
        spentRereview(
          earlierVerdicts(
            readComments(),
            { number, reviewer: gate, proofPlan: false },
            reviewerLogin(repo),
          ),
          limit,
        ) ?? spentRereview(sessionVerdicts(rows, repo, number, gate), limit);
      if (!spent) return undefined;
      if ((extra && reviewer === gate) || lostExtraRound(rows, asking)) {
        extraRounds.add(gate);
        return undefined;
      }
      // The lead's grant for this gate at this exact head, which only the
      // pull request's owner session spends (a fork's markers name none).
      const grant = enabled
        ? openGrant(readRoundGrants(deps.paths), asking, deps.now())
        : undefined;
      const owner =
        deps.session !== undefined &&
        sameHeadRepo(repo, pull) &&
        ownerOf(pull.body) === deps.session;
      if (grant && owner) {
        extraRounds.add(gate);
        grantsSpent.set(gate, grant);
        return undefined;
      }
      const refusal = rereviewRefusal(
        reviewTarget(asking),
        spent,
        repo,
        number,
        gate,
        REVIEW_POLICY.hasExplicitPolicy ? limit : undefined,
      );
      return grant
        ? `${refusal} The lead's grant of a ${gate.toUpperCase()} round at ${head} is for the pull request's owner session, which this session is not.`
        : refusal;
    };
    const mergeCheck = (eligible: readonly Reviewer[]): boolean => {
      if (!eligible.length || pull.mergeable === true) return true;
      const names = eligible.map((gate) => gate.toUpperCase()).join(', ');
      const gates = names.length && !reviewer ? `${names}: ` : '';
      if (pull.mergeable === false) {
        deps.err(`crewmill review: ${gates}${MERGE_CONFLICT}`);
        return false;
      }
      deps.out(`crewmill review: ${gates}${MERGE_UNCONFIRMED}`);
      return true;
    };
    if (!enabled) {
      const refusal = gateCapped(reviewer!);
      if (refusal) {
        deps.err(refusal);
        return 1;
      }
      const waiting = checksRefusal();
      if (waiting) {
        deps.err(waiting);
        return 1;
      }
      if (!mergeCheck([reviewer!])) return 1;
      return deps.legacy(review(reviewer!));
    }

    const needed = gates();
    // Every read comes before the first request, so none is left half made.
    const others = needed.filter((gate) => gate !== reviewer);
    const answered = others.length
      ? answeredGates(deps.run, repo, number, head, readComments())
      : new Set<Reviewer>();
    const carried = needed.length
      ? carriedGates(deps.run, repo, number, head)
      : new Map<Reviewer, string>();
    const capped = new Map<Reviewer, string>();
    for (const gate of needed) {
      if (gate !== reviewer && (answered.has(gate) || carried.has(gate)))
        continue;
      const refusal = gateCapped(gate);
      if (refusal) capped.set(gate, refusal);
    }
    // A refused requested gate needs no self-check first.
    if (reviewer && capped.has(reviewer)) {
      deps.err(capped.get(reviewer)!);
      return 1;
    }
    // The wait on the head's checks applies only to a gate that would be
    // asked; a request that only meets refusals or verdicts gets those.
    const toAsk = needed.filter(
      (gate) =>
        !capped.has(gate) &&
        (gate === reviewer || !(answered.has(gate) || carried.has(gate))),
    );
    const waiting = toAsk.length ? checksRefusal() : undefined;
    if (waiting) {
      for (const gate of needed)
        if (capped.has(gate)) deps.err(capped.get(gate)!);
      deps.err(waiting);
      return 1;
    }
    // The self-check covers the gates that will be asked: not a refused gate.
    const asking = needed.filter((gate) => !capped.has(gate));
    if (asking.length) {
      const missing = selfCheckMissing(pull.body, asking, head);
      if (missing.length) {
        deps.err(
          [
            `crewmill review: the pull request body needs a self-check for this head before a final review. Missing: ${missing.join(', ')}.`,
            `Run \`crewmill review '${repo}#${number}' --checklist\` for what each item asks, then add:`,
            '',
            selfCheckTemplate(asking, head),
          ].join('\n'),
        );
        return 1;
      }
    }
    const priorApproval = reviewer ? carried.get(reviewer) : undefined;
    // The gate named is asked unless its approval is carried to this head,
    // which `--again` overrides, as does a lost re-review asked again; the
    // others only while they owe.
    if (reviewer) {
      if (
        priorApproval !== undefined &&
        reason === undefined &&
        lostRereviewReason(
          readAllReviews(deps.paths, { pulls: { repo, from: number } }),
          {
            repo,
            number,
            reviewer,
            proofPlan: false,
            head,
          },
        ) === undefined
      ) {
        // Name the plain form first: it asks only the gates that still owe,
        // which is the next step when another gate owes.
        deps.err(
          `crewmill review: ${reviewer.toUpperCase()} approval is already carried to ${head} from ${priorApproval}, so a review would be paid for twice. Check \`crewmill status\` or the Review gates check. To ask only the gates that still owe a verdict on this head, run \`crewmill review '${repo}#${number}' --head ${head}\` without --as; to ask ${reviewer.toUpperCase()} anyway, repeat the command with --again '<why the carried approval is not enough>'.`,
        );
        return 1;
      }
    }

    // A capped gate keeps its policy refusal. Only outstanding gates
    // receive the one shared mergeability notice.
    if (toAsk.length && pull.mergeable === false)
      for (const refusal of capped.values()) deps.err(refusal);
    if (!mergeCheck(toAsk)) return 1;

    if (reviewer) {
      const row = enqueueReview(
        deps.paths,
        review(reviewer, reason),
        deps.now(),
        true,
        priorApproval !== undefined,
        deps.lockOptions,
      );
      if (!row) return noPrevious(deps);
      report(row);
    }
    let asks = reviewer ? 1 : 0;
    for (const gate of others) {
      if (answered.has(gate) || carried.has(gate)) {
        deps.out(
          answered.has(gate)
            ? `${gate.toUpperCase()} already has a verdict on ${head}; not asked`
            : `${gate.toUpperCase()} approval is carried to ${head} from ${carried.get(gate)}; not asked`,
        );
        continue;
      }
      if (capped.has(gate)) {
        deps.err(capped.get(gate)!);
        continue;
      }
      const row = enqueueReview(
        deps.paths,
        review(gate),
        deps.now(),
        true,
        false,
        deps.lockOptions,
      );
      if (row) report(row);
      asks += 1;
    }
    if (capped.size > 0) return 1;
    if (!asks) deps.out(`No gate owes a verdict on ${head}`);
    return 0;
  } catch (error) {
    if (error instanceof UnverifiedRepository) {
      deps.err(error.message);
      return 1;
    }
    if (error instanceof LockBusyError) {
      deps.err(REVIEW_QUEUE_BUSY);
      return 1;
    }
    if (error instanceof RoundGrantGone) {
      deps.err(
        "crewmill review: the lead's grant of this round was spent by another request while this one was made; run the same command again to see where the review stands",
      );
      return 1;
    }
    deps.err(REVIEW_REQUEST_FAILED);
    return 1;
  }
}

function noPrevious(deps: RequestDeps): number {
  deps.err('crewmill review: --again requires a previous review of this head');
  return 1;
}
