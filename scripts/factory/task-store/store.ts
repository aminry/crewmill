// The task-store interface (docs/plans/easy-setup-and-runtimes.md, section
// "The task-store interface"). Every factory task read and write goes through
// this seam so the backing store (GitHub Issues today) is isolated in one
// module while the public text guard and label rules stay above the interface.

export type TaskState = 'open' | 'closed';

export type TaskStateReason =
  'completed' | 'not_planned' | 'duplicate' | 'reopened' | null;

export type CloseReason = 'completed' | 'not_planned';

export interface Task {
  /** Task ID: the issue number as a decimal string for GitHub Issues. */
  id: string;
  title: string;
  body: string | null;
  state: TaskState;
  stateReason: TaskStateReason;
  labels: string[];
  /** Parent task ID within the same store/target, or null. */
  parentId: string | null;
  /** True when the task carries a parent reference outside this store/target. */
  hasForeignParent?: boolean;
  /** Sub-task summary counts when the store tracks child tasks. */
  subTasks?: { total: number; completed: number };
  /** Upstream blocker count (including closed blockers) reported by the store. */
  blockedByCount?: number;
  /** Comment count reported by the store. */
  commentCount?: number;
  closedAt?: string | null;
  updatedAt?: string | null;
  /** The login that opened the task, when the store reports it. */
  authorLogin?: string;
}

export interface TaskFilter {
  state?: 'open' | 'closed' | 'all';
  label?: string;
  sort?: 'created' | 'updated';
  direction?: 'asc' | 'desc';
  since?: string;
  maxPages?: number;
  /** Stop once at least this many tasks have been collected. */
  limit?: number;
}

/** Options for searching tasks by text within a store. */
export interface TaskSearchOptions {
  state?: 'open' | 'closed' | 'all';
  limit?: number;
}

/** Result of an incremental changed-tasks read (e.g. the escapes collector). */
export interface TaskChangePage {
  tasks: Task[];
  /** The updated cursor to resume from when `complete` is false. */
  nextSince: string;
  /** True when the store returned fewer than a full page (caught up to now). */
  complete: boolean;
}

export interface NewTask {
  title: string;
  body: string;
  labels?: string[];
  parentId?: string;
}

export interface TaskChange {
  title?: string;
  body?: string;
  state?: TaskState;
  addLabels?: string[];
  removeLabels?: string[];
}

export interface TaskComment {
  id: number;
  body: string;
  /** Whether the comment author is the repository/store owner. */
  isOwner: boolean;
  authorLogin?: string;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
  taskId?: string;
}

export interface CommentFilter {
  since?: string;
  perPage?: number;
  page?: number;
  /** Fetch every page of comments (paginated). */
  all?: boolean;
}

/** The tasks blocking one task, and which of them are completed. */
export interface TaskBlockers {
  /**
   * A task of this store by its ID, or one of another repository as
   * `owner/repo#number`.
   */
  ids: string[];
  /** Each blocker as the store reports it now: closed as completed. */
  completed: Map<string, boolean>;
}

export interface PullRef {
  repo: string;
  number: number;
  /** When set, refuse if the pull request head does not match. */
  head?: string | null;
}

export interface ClosingTask {
  repo: string;
  id: string;
}

/** How a task was closed, for dependency notices and orphaned-PR reopens. */
export interface TaskClosure {
  state: 'open' | 'closed' | 'missing';
  stateReason: TaskStateReason;
  closer?: {
    kind: 'commit' | 'pull';
    sha?: string;
    repo?: string;
    pullNumber?: string;
    pullBody?: string;
    merged?: boolean;
  } | null;
}

/** Lightweight existence/state probe distinguishing pull requests, 404s and errors. */
export interface TaskInspection {
  kind: 'open' | 'closed' | 'not_found' | 'pull_request' | 'error';
  body?: string | null;
  error?: string;
}

export interface TaskStore {
  readonly kind: string;
  /** Store target (for GitHub Issues, `owner/repo`). */
  readonly target: string;

  /** List tasks matching the filter. Fails closed on truncation unless `limit` is reached before `maxPages`. */
  list(filter: TaskFilter): Task[];

  /** Search tasks by store-native query text (e.g. matching a spec filename). */
  search(query: string, options?: TaskSearchOptions): Task[];

  /** Read changed tasks incrementally from `since`, up to `maxPages` pages. */
  listChanges(since: string, maxPages: number): TaskChangePage;

  /** Read one task by ID, returning undefined when missing, invalid, or unavailable. */
  get(id: string): Task | undefined;

  /** Probe a task's state without requiring full metadata, distinguishing 404/PR/error. */
  inspect(id: string): TaskInspection;

  /**
   * Create a new task (used by goal mode and standing task creation). With a
   * `parentId`, the task is created and then linked under the parent; a link
   * the store already holds counts, and a link that still fails throws
   * `TaskAttachError` carrying the created task, so the caller links it with
   * `attachSubTask` rather than creating it again.
   */
  create(task: NewTask): Task;

  /** Update a task's title, body, state, or labels. */
  update(id: string, change: TaskChange): void;

  /** Post a comment on a task. */
  comment(id: string, body: string): void;

  /** Close a task with a reason and optional closing note. */
  close(id: string, reason: CloseReason, note?: string): void;

  /**
   * Upstream dependency IDs of a task (`Depends on:` lines in body plus
   * store-level blocked-by dependencies).
   */
  dependencies(id: string): string[];

  /**
   * Tasks closed when a pull request lands (closing keywords and manual links),
   * or null when unreadable.
   */
  closedBy(pull: PullRef): ClosingTask[] | null;

  /** Store-level blocked-by dependencies for an already-read task. */
  blockers(task: Task): TaskBlockers;

  /** Read the child tasks of a parent/bundle task, or null when invalid or unavailable. */
  subTasks(parent: Task, maxMembers: number): Task[] | null;

  /**
   * Attach a task as a child of a parent task. Returns true once the store
   * holds the link (also when it already did); a failed link is tried once
   * more unless the task is under another parent.
   */
  attachSubTask(parentId: string, childId: string): boolean;

  /** Detach a child task from its parent task. Returns true on confirmed removal. */
  detachSubTask(parentId: string, childId: string): boolean;

  /** Read comments on a task. */
  comments(id: string, filter?: CommentFilter): TaskComment[];

  /** Read every comment body on a task in order. Throws if comments cannot be read. */
  commentBodies(id: string): string[];

  /** Read a single comment by its comment ID. */
  getComment(commentId: string): TaskComment | undefined;

  /** Read a task's closure details (state, reason, closing PR or commit). */
  closure(id: string): TaskClosure;
}

/** Thrown when a TaskStore write fails or is refused by policy. */
export class TaskStoreWriteError extends Error {
  readonly notFound: boolean;
  constructor(message: string, options?: { notFound?: boolean }) {
    super(message);
    this.name = 'TaskStoreWriteError';
    this.notFound = options?.notFound === true;
  }
}

/**
 * Thrown by `create` with a `parentId` when the task was created but could not
 * be linked under its parent. The task exists in the store: `task` is it as
 * created (not under the parent), for `attachSubTask(parentId, task.id)`.
 */
export class TaskAttachError extends TaskStoreWriteError {
  readonly task: Task;
  readonly parentId: string;
  constructor(message: string, task: Task, parentId: string) {
    super(message);
    this.name = 'TaskAttachError';
    this.task = task;
    this.parentId = parentId;
  }
}

/** Standalone `Depends on: #N, #M` lines on a task body, retaining their stated order. */
export function issueBodyDependencies(
  body: string | null | undefined,
): string[] {
  const lines = (body ?? '').matchAll(
    /^Depends on:[ \t]*(#[1-9]\d*(?:[ \t]*,[ \t]*#[1-9]\d*)*)[ \t]*\r?$/gim,
  );
  return [
    ...new Set(
      Array.from(lines).flatMap((line) => line[1]!.match(/\d+/g) ?? []),
    ),
  ];
}
