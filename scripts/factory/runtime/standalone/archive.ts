// What archiving a standalone session does to its workspace: once no turn
// runs, a worktree the runtime made goes with `git worktree remove` when it
// is clean and no other live session runs in it; otherwise it stays, and the
// session record says why (`workspaceKept`), git's own refusal included.
// Archiving the session again tries again, so a kept worktree goes once its
// changes are committed. A session archived with `keepWorkspace` leaves its
// workspace to the caller, as Paseo does with every archive. A session that
// worked in a local workspace on such a worktree's folder settles the worktree
// too, once no other live session runs in it.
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
  if (!workspace.archivedAt && !settle(sessions, workspaces, id, workspace))
    return;
  // A local workspace on a worktree this runtime made (a replacement's, or a
  // resumed task's): the worktree goes with the last session working in it,
  // as Paseo removes a worktree with its last workspace. Archiving the local
  // workspace by itself (a start that did not happen) never removes it.
  if (workspace.isolation !== 'local') return;
  const worktree = workspaces
    .list()
    .find((one) => one.isolation === 'worktree' && one.cwd === workspace.cwd);
  if (worktree) settle(sessions, workspaces, id, worktree);
}

/**
 * Archive a workspace the archived session `id` worked in, unless another live
 * session runs in it or git keeps the worktree: whether it went. The session
 * record says why a workspace stayed (`workspaceKept`).
 */
function settle(
  sessions: SessionStore,
  workspaces: WorkspaceStore,
  id: string,
  workspace: WorkspaceRecord,
): boolean {
  const users = sessionsIn(sessions, workspace, id);
  let outcome: { removed: boolean; reason?: string };
  if (users.length)
    outcome = {
      removed: false,
      reason: `the workspace ${workspace.cwd} is still used by session ${users[0]!.id}`,
    };
  else
    try {
      outcome = workspaces.archive(workspace.id);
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
    return false;
  }
  sessions.log(
    id,
    outcome.removed
      ? `worktree ${workspace.cwd} removed`
      : `workspace ${workspace.cwd} archived; the folder stays`,
  );
  if (sessions.read(id).workspaceKept)
    sessions.update(id, (current) => {
      const next = { ...current };
      delete next.workspaceKept;
      return next;
    });
  return true;
}
