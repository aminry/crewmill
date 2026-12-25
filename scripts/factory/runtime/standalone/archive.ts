// What archiving a standalone session does to its workspace: once no turn
// runs, a worktree the runtime made goes with `git worktree remove` when it
// is clean and no other live session runs in it; otherwise it stays, and the
// session record says why (`workspaceKept`), git's own refusal included.
// Archiving the session again tries again, so a kept worktree goes once its
// changes are committed. A session archived with `keepWorkspace` leaves its
// workspace to the caller, as Paseo does with every archive.
import type { SessionRecord, SessionStore } from './store.ts';
import type { WorkspaceRecord, WorkspaceStore } from './workspaces.ts';

/** Whether a folder is the workspace's or inside it. */
const inside = (cwd: string, workspace: WorkspaceRecord) =>
  cwd === workspace.cwd || cwd.startsWith(`${workspace.cwd}/`);

/**
 * The live sessions, other than `except`, that run in a workspace: by its ID,
 * or, for a worktree the runtime removes, by a folder in it (a session
 * started on the worktree's path). A local workspace is a record on a folder
 * that stays, so another workspace's session in that folder (the lead's
 * successor on the same checkout) does not hold it.
 */
export function sessionsIn(
  sessions: SessionStore,
  workspace: WorkspaceRecord,
  except?: string,
): SessionRecord[] {
  return sessions
    .ids()
    .filter((other) => other !== except)
    .flatMap((other) => {
      try {
        return [sessions.read(other)];
      } catch {
        return [];
      }
    })
    .filter(
      (other) =>
        other.status !== 'archived' &&
        (other.workspaceId === workspace.id ||
          (workspace.isolation === 'worktree' && inside(other.cwd, workspace))),
    );
}

export function settleArchivedWorkspace(
  sessions: SessionStore,
  workspaces: WorkspaceStore,
  id: string,
): void {
  const record = sessions.read(id);
  if (
    record.status !== 'archived' ||
    record.turn ||
    !record.workspaceId ||
    record.keepWorkspace
  )
    return;
  const workspace = workspaces.read(record.workspaceId);
  if (workspace.archivedAt) return;
  const users = sessionsIn(sessions, workspace, id);
  let outcome: { removed: boolean; reason?: string };
  if (users.length)
    outcome = {
      removed: false,
      reason: `the workspace ${workspace.cwd} is still used by session ${users[0]!.id}`,
    };
  else
    try {
      outcome = workspaces.archive(record.workspaceId);
    } catch (error) {
      // A locked worktree, one with submodules, a moved repository: git
      // refused, and the worktree stays with git's reason.
      outcome = {
        removed: false,
        reason: `the worktree ${workspace.cwd} stays: ${(error as Error).message}`,
      };
    }
  if (outcome.reason) {
    sessions.log(id, `workspace kept: ${outcome.reason}`);
    sessions.update(id, (current) => ({
      ...current,
      workspaceKept: { path: workspace.cwd, reason: outcome.reason! },
    }));
    return;
  }
  sessions.log(
    id,
    outcome.removed
      ? `worktree ${workspace.cwd} removed`
      : `workspace ${workspace.cwd} archived; the folder stays`,
  );
  if (record.workspaceKept)
    sessions.update(id, (current) => {
      const next = { ...current };
      delete next.workspaceKept;
      return next;
    });
}
