// Rules that apply above every TaskStore implementation:
// - Public text guard: nothing written to the factory's own public repository
//   names a registered or policy-listed project.
// - Label and task-ID rules: labels are non-empty, bounded, control-char-free
//   and deduplicated; contradictory add/remove label mutations are refused;
//   `Depends on:` body dependencies combine with store blockers above the seam.
import {
  installedGuard,
  projectNamesIn,
  REFUSED,
  type PublicTextGuard,
} from '../public-text.ts';
import {
  issueBodyDependencies,
  TaskStoreWriteError,
  type CloseReason,
  type NewTask,
  type Task,
  type TaskChange,
  type TaskStore,
} from './store.ts';

const MAX_LABEL_LENGTH = 100;
const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Whether a task ID is safe above the store: non-empty, no path segments or option prefixes. */
export function isSafeTaskId(id: string): boolean {
  return (
    typeof id === 'string' &&
    SAFE_TASK_ID.test(id) &&
    !id.includes('..') &&
    id !== '.'
  );
}

/** Validate a task ID above the store: non-empty, no path segments or option prefixes. */
export function assertTaskId(id: string): string {
  if (!isSafeTaskId(id))
    throw new Error(`invalid task id: ${JSON.stringify(id)}`);
  return id;
}

/** Validate and deduplicate task labels above the store. */
export function normalizeTaskLabels(
  labels: readonly string[] | undefined,
): string[] {
  if (!labels) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of labels) {
    if (typeof raw !== 'string') throw new Error('task label must be a string');
    const label = raw.trim();
    if (
      !label ||
      label === '.' ||
      label === '..' ||
      label.length > MAX_LABEL_LENGTH ||
      hasControlChar(label) ||
      label.startsWith('-')
    )
      throw new Error(`invalid task label: ${JSON.stringify(raw)}`);
    if (!seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

/**
 * Why a task write to `target` may not proceed under the public text guard, or null.
 * Mirrors `publicTextRefusal` in `public-text.ts` above the TaskStore interface so
 * every store implementation gets the same protection.
 */
export function publicTaskTextRefusal(
  target: string,
  texts: readonly (string | undefined)[],
  guard: PublicTextGuard,
): string | null {
  if (!guard.factoryRepo) return null;
  if (target.toLowerCase() !== guard.factoryRepo.toLowerCase()) return null;
  const combined = texts
    .filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    )
    .join('\n');
  if (!combined) return null;
  const found = projectNamesIn(combined, guard.terms);
  return found.length
    ? `${REFUSED}the text to post on ${guard.factoryRepo} names a project (${found.length} match(es)); the factory's repository is public, so describe the change as a capability any project could use, keep a project's evidence in its own issues, and run the same command again with the reworded text`
    : null;
}

function assertPublicText(
  target: string,
  texts: readonly (string | undefined)[],
  guard: PublicTextGuard,
): void {
  const refusal = publicTaskTextRefusal(target, texts, guard);
  if (refusal) throw new TaskStoreWriteError(refusal);
}

/** Wrap any TaskStore so the public text guard and label/dependency rules apply above it. */
export function guardedTaskStore(
  inner: TaskStore,
  guard: PublicTextGuard = installedGuard(),
): TaskStore {
  return {
    kind: inner.kind,
    target: inner.target,

    list(filter) {
      const label =
        filter.label !== undefined
          ? normalizeTaskLabels([filter.label])[0]
          : undefined;
      return inner.list({
        ...filter,
        ...(label !== undefined ? { label } : {}),
      });
    },

    search(query, options) {
      if (typeof query !== 'string' || !query.trim() || hasControlChar(query))
        throw new Error('invalid task search query');
      return inner.search(query, options);
    },

    listChanges(since, maxPages) {
      return inner.listChanges(since, maxPages);
    },

    get(id) {
      if (!isSafeTaskId(id)) return undefined;
      return inner.get(id);
    },

    inspect(id) {
      if (!isSafeTaskId(id)) return { kind: 'error', error: 'invalid task id' };
      return inner.inspect(id);
    },

    create(task: NewTask): Task {
      const title = task.title.trim();
      if (!title) throw new Error('task title must not be empty');
      const labels = normalizeTaskLabels(task.labels);
      const parentId =
        task.parentId !== undefined ? assertTaskId(task.parentId) : undefined;
      assertPublicText(inner.target, [title, task.body, ...labels], guard);
      return inner.create({
        title,
        body: task.body,
        ...(labels.length ? { labels } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
      });
    },

    update(id: string, change: TaskChange): void {
      assertTaskId(id);
      if (
        change.state !== undefined &&
        change.state !== 'open' &&
        change.state !== 'closed'
      )
        throw new Error(`invalid task state: ${String(change.state)}`);
      const title =
        change.title !== undefined ? change.title.trim() : undefined;
      if (title !== undefined && !title)
        throw new Error('task title must not be empty');
      const addLabels = normalizeTaskLabels(change.addLabels);
      const removeLabels = normalizeTaskLabels(change.removeLabels);
      const conflict = addLabels.find((label) => removeLabels.includes(label));
      if (conflict)
        throw new Error(
          `task update cannot both add and remove label ${JSON.stringify(conflict)}`,
        );
      assertPublicText(
        inner.target,
        [title, change.body, ...addLabels, ...removeLabels],
        guard,
      );
      inner.update(id, {
        ...(title !== undefined ? { title } : {}),
        ...(change.body !== undefined ? { body: change.body } : {}),
        ...(change.state !== undefined ? { state: change.state } : {}),
        ...(addLabels.length ? { addLabels } : {}),
        ...(removeLabels.length ? { removeLabels } : {}),
      });
    },

    comment(id: string, body: string): void {
      assertTaskId(id);
      assertPublicText(inner.target, [body], guard);
      inner.comment(id, body);
    },

    close(id: string, reason: CloseReason, note?: string): void {
      assertTaskId(id);
      if (reason !== 'completed' && reason !== 'not_planned')
        throw new Error(`invalid close reason: ${String(reason)}`);
      assertPublicText(inner.target, [note], guard);
      inner.close(id, reason, note);
    },

    dependencies(id: string): string[] {
      assertTaskId(id);
      const task = inner.get(id);
      if (!task) throw new Error(`task ${id} could not be read`);
      const bodyDeps = issueBodyDependencies(task.body);
      const storeDeps = inner.blockers(task).ids;
      return [...new Set([...bodyDeps, ...storeDeps])];
    },

    closedBy(pull) {
      return inner.closedBy(pull);
    },

    blockers(task) {
      assertTaskId(task.id);
      return inner.blockers(task);
    },

    subTasks(parent, maxMembers) {
      if (!isSafeTaskId(parent.id)) return null;
      return inner.subTasks(parent, maxMembers);
    },

    attachSubTask(parentId, childId) {
      assertTaskId(parentId);
      assertTaskId(childId);
      return inner.attachSubTask(parentId, childId);
    },

    detachSubTask(parentId, childId) {
      assertTaskId(parentId);
      assertTaskId(childId);
      return inner.detachSubTask(parentId, childId);
    },

    comments(id, filter) {
      assertTaskId(id);
      return inner.comments(id, filter);
    },

    commentBodies(id) {
      assertTaskId(id);
      return inner.commentBodies(id);
    },

    getComment(commentId) {
      if (!isSafeTaskId(commentId)) return undefined;
      return inner.getComment(commentId);
    },

    closure(id) {
      assertTaskId(id);
      return inner.closure(id);
    },
  };
}
