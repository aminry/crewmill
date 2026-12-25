// Merge-queue engine entry point and project factories.
import { FACTORY, PRODUCT, type Project } from '../project.ts';
import type { Runner } from '../runner.ts';
import {
  firstLine,
  noOpRunner,
  plainReason,
  serverError,
  type AdmitOptions,
  type AdmitRecheckResult,
  type AdmitResult,
  type DequeueResult,
  type DraftRef,
  type EngineBranchUpdateOptions,
  type FreezeResult,
  type FreezeState,
  type MergeQueueEngine,
  type MergeQueueKind,
  type MergeQueueSetup,
  type PullRef,
  type QueueMode,
  type QueueNotices,
  type QueueStatus,
  type StatusOptions,
} from './engine.ts';
import {
  ACK_MS,
  AUDIT_PAGE,
  AUDIT_WINDOW_MS,
  createMergifyEngine,
  DEQUEUE_COMMAND,
  DEQUEUED_LABEL,
  QUEUE_COMMAND,
  QUEUED_LABEL,
  REQUEUE_COMMAND,
  botReply,
  dequeueReason,
  queueEntryOf,
  queueNotices,
  readFreezeState,
  readQueueMode,
  unansweredNotice,
  type BotComment,
  type MergifyEngineOptions,
  type QueueEntry,
  type QueueEvent,
} from './mergify.ts';
import {
  createNoneEngine,
  MERGE_RETRY_WAIT_MS,
  MERGE_TRIES,
  type NoneEngineOptions,
} from './none.ts';

export {
  ACK_MS,
  AUDIT_PAGE,
  AUDIT_WINDOW_MS,
  DEQUEUE_COMMAND,
  DEQUEUED_LABEL,
  MERGE_RETRY_WAIT_MS,
  MERGE_TRIES,
  QUEUE_COMMAND,
  QUEUED_LABEL,
  REQUEUE_COMMAND,
  botReply,
  createMergifyEngine,
  createNoneEngine,
  dequeueReason,
  firstLine,
  noOpRunner,
  plainReason,
  queueEntryOf,
  queueNotices,
  readFreezeState,
  readQueueMode,
  serverError,
  unansweredNotice,
  type AdmitOptions,
  type AdmitRecheckResult,
  type AdmitResult,
  type BotComment,
  type DequeueResult,
  type DraftRef,
  type EngineBranchUpdateOptions,
  type FreezeResult,
  type FreezeState,
  type MergeQueueEngine,
  type MergeQueueKind,
  type MergeQueueSetup,
  type MergifyEngineOptions,
  type NoneEngineOptions,
  type PullRef,
  type QueueEntry,
  type QueueEvent,
  type QueueMode,
  type QueueNotices,
  type QueueStatus,
  type StatusOptions,
};

/** Build a `none` engine for a factory merge project. */
export function noneEngineForProject(
  project: Project,
  run?: Runner,
): MergeQueueEngine {
  return createNoneEngine({
    repo: project.repo,
    base: project.base,
    mergeMethod: project.mergeMethod,
    requiredChecks: project.requiredChecks.map((check) => check.name),
    project,
    run,
  });
}

/** Build the configured queue engine for a factory merge project, or undefined if none is configured. */
export function configuredQueueEngineForProject(
  project: Project,
  run?: Runner,
): MergeQueueEngine | undefined {
  if (!project.mergeQueue) return undefined;
  return createMergifyEngine({
    repo: project.repo,
    base: project.base,
    config: project.mergeQueue,
    requiredChecks: project.requiredChecks.map((check) => check.name),
    run,
  });
}

/** Build the active engine for a factory merge project (Mergify when configured, else none). */
export function factoryQueueEngine(
  project: Project = FACTORY,
  run?: Runner,
): MergeQueueEngine {
  return (
    configuredQueueEngineForProject(project, run) ??
    noneEngineForProject(project, run)
  );
}

/** Build the product repository's merge-queue engine from `PRODUCT.mergeQueue`. */
export function productQueueEngine(run?: Runner): MergeQueueEngine {
  return createMergifyEngine({
    repo: PRODUCT.repo,
    base: PRODUCT.base,
    config: PRODUCT.mergeQueue,
    requiredChecks: PRODUCT.queueChecks,
    run,
  });
}
