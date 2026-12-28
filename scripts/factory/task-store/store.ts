// The task-store interface (docs/plans/easy-setup-and-runtimes.md, section
// "The task-store interface"). Every factory task read and write goes through
// this seam so the backing store (GitHub Issues today) is isolated in one
// module while the public text guard and label rules stay above the interface.

import { printable } from '../printable.ts';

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
  /** Relationship to this repository reported by GitHub, when available. */
  authorAssociation?: string;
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
  /** Relationship to this repository reported by GitHub, when available. */
  authorAssociation?: string;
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

/** One issue a `Depends on:` line names: `#N`, `issue N` or `issue #N`. */
const DEPENDENCY = String.raw`(?:#|issue[ \t]+#?)([1-9]\d*)`;
/** A line that holds `Depends on:` and a comma list of dependencies, nothing else. */
const READ_LINE = new RegExp(
  String.raw`^Depends on:[ \t]*(${DEPENDENCY}(?:[ \t]*,[ \t]*${DEPENDENCY})*)[ \t]*$`,
  'i',
);
/** A line that says it depends on nothing. */
const NONE_LINE = /^Depends on:[ \t]*none[ \t]*$/i;
/**
 * A line a reader takes for a `Depends on:` line: also one indented, in a
 * list or a quote, or with the words in bold, which `READ_LINE` does not read.
 */
const DEPENDS_ON_LINE =
  /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d{1,3}[.)])[ \t]+)?(?:\*\*|__)?Depends on(?::(?:\*\*|__)?|(?:\*\*|__):)/i;
/** Longest an unread line is kept, so a pasted paragraph stays a line. */
const UNREAD_LINE_MAX = 120;

/**
 * What a task body's `Depends on:` lines say: the issue IDs the lines it reads
 * name, in their stated order without repeats, and each line that looks like
 * one but names nothing it reads (`unread`: trimmed, each character a
 * terminal acts on escaped by `printable`, and clipped), so a dependency a
 * reader sees is never dropped without a word (issue 362). A line is read
 * only whole: `Depends on:` at its start and nothing after the
 * comma list, so `Depends on: #12, PR #456` names nothing; `Depends on: none`
 * is no dependency and no unread line.
 */
export function issueBodyDependencyLines(body: string | null | undefined): {
  ids: string[];
  unread: string[];
} {
  const ids = new Set<string>();
  const unread: string[] = [];
  for (const line of (body ?? '').split(/\r?\n/)) {
    if (!DEPENDS_ON_LINE.test(line)) continue;
    const listed = READ_LINE.exec(line)?.[1];
    if (listed)
      for (const [, id] of listed.matchAll(new RegExp(DEPENDENCY, 'gi')))
        ids.add(id!);
    else if (!NONE_LINE.test(line)) {
      // An issue's author writes the line, and the status report shows it.
      const text = printable(line.trim());
      unread.push(
        text.length > UNREAD_LINE_MAX
          ? `${text.slice(0, UNREAD_LINE_MAX - 3)}...`
          : text,
      );
    }
  }
  return { ids: [...ids], unread };
}

/** The issue IDs a task body's `Depends on:` lines name (`issueBodyDependencyLines`). */
export function issueBodyDependencies(
  body: string | null | undefined,
): string[] {
  return issueBodyDependencyLines(body).ids;
}
