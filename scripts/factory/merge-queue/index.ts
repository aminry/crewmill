// Merge-queue engine entry point and project factories.
import {
  FACTORY,
  PRODUCT,
  PRODUCT_LANDING_QUEUE,
  type LandingQueue,
  type Project,
} from '../project.ts';
import type { Runner } from '../runner.ts';
import {
  collectedQueueEntry,
  firstLine,
  noOpRunner,
  plainReason,
  queueEntryFromField,
  serverError,
  type AdmitOptions,
  type AdmitRecheckResult,
  type AdmitResult,
  type CollectedQueueEntry,
  type DequeueResult,
  type DraftRef,
  type EngineBranchUpdateOptions,
  type FreezeResult,
  type FreezeState,
  type MergeQueueEngine,
  type MergeQueueKind,
  type MergeQueueSetup,
  type PullRef,
  type QueueEntrySnapshot,
  type QueueMode,
  type QueueNotices,
  type QueueSnapshot,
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
  createGitHubEngine,
  githubQueueNotices,
  type GitHubEngineOptions,
} from './github.ts';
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
  collectedQueueEntry,
  createGitHubEngine,
  createMergifyEngine,
  createNoneEngine,
  dequeueReason,
  firstLine,
  githubQueueNotices,
  noOpRunner,
  plainReason,
  queueEntryFromField,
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
  type CollectedQueueEntry,
  type DequeueResult,
  type DraftRef,
  type EngineBranchUpdateOptions,
  type FreezeResult,
  type FreezeState,
  type GitHubEngineOptions,
  type MergeQueueEngine,
  type MergeQueueKind,
  type MergeQueueSetup,
  type MergifyEngineOptions,
  type NoneEngineOptions,
  type PullRef,
  type QueueEntry,
  type QueueEntrySnapshot,
  type QueueEvent,
  type QueueMode,
  type QueueNotices,
  type QueueSnapshot,
  type QueueStatus,
  type StatusOptions,
};

/** Build a merge-queue engine from a resolved `landing.queue` setting. */
export function queueEngineFromConfig(options: {
  repo: string;
  base: string;
  mergeMethod?: Project['mergeMethod'];
  requiredChecks: readonly string[];
  queue: LandingQueue;
  project?: Project;
  run?: Runner;
}): MergeQueueEngine {
  if (options.queue.engine === 'none') {
    return createNoneEngine({
      repo: options.repo,
      base: options.base,
      mergeMethod: options.mergeMethod ?? 'squash',
      requiredChecks: options.requiredChecks,
      project: options.project,
      run: options.run,
    });
  }
  if (options.queue.engine === 'github') {
    return createGitHubEngine({
      repo: options.repo,
      base: options.base,
      config: options.queue,
      requiredChecks: options.requiredChecks,
      run: options.run,
    });
  }
  return createMergifyEngine({
    repo: options.repo,
    base: options.base,
    config: {
      bot: options.queue.bot,
      branchPrefix: options.queue.branchPrefix,
      variable: options.queue.variable,
      value: options.queue.value,
      ...(options.queue.freezeVariable !== undefined
        ? { freezeVariable: options.queue.freezeVariable }
        : {}),
    },
    requiredChecks: options.requiredChecks,
    run: options.run,
  });
}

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
  const queue: LandingQueue | undefined =
    project.landingQueue ??
    (project.mergeQueue
      ? { engine: 'mergify', ...project.mergeQueue }
      : undefined);
  if (!queue || queue.engine === 'none') return undefined;
  return queueEngineFromConfig({
    repo: project.repo,
    base: project.base,
    mergeMethod: project.mergeMethod,
    requiredChecks: project.requiredChecks.map((check) => check.name),
    queue,
    project,
    run,
  });
}

/** Build the active engine for a factory merge project (configured queue engine, else none). */
export function factoryQueueEngine(
  project: Project = FACTORY,
  run?: Runner,
): MergeQueueEngine {
  return (
    configuredQueueEngineForProject(project, run) ??
    noneEngineForProject(project, run)
  );
}

/** Build the product repository's merge-queue engine from `landing.queue` (or legacy `product.mergeQueue`). */
export function productQueueEngine(run?: Runner): MergeQueueEngine {
  return queueEngineFromConfig({
    repo: PRODUCT.repo,
    base: PRODUCT.base,
    mergeMethod: 'squash',
    requiredChecks: PRODUCT.queueChecks,
    queue: PRODUCT_LANDING_QUEUE,
    run,
  });
}
