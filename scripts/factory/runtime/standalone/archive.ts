// What archiving a standalone session does to its workspace: once no turn
// runs, a worktree the runtime made goes with `git worktree remove` when it
// is clean and no other live session uses it; otherwise it stays, and the
// session record says why (`workspaceKept`). Archiving the session again
// tries again, so a kept worktree goes once its changes are committed.
import type { SessionStore } from './store.ts';
import type { WorkspaceStore } from './workspaces.ts';

export function settleArchivedWorkspace(
  sessions: SessionStore,
  workspaces: WorkspaceStore,
  id: string,
): void {
  const record = sessions.read(id);
  if (record.status !== 'archived' || record.turn || !record.workspaceId)
    return;
  const workspace = workspaces.read(record.workspaceId);
  if (workspace.archivedAt) return;
  const users = sessions
    .ids()
    .filter((other) => other !== id)
    .flatMap((other) => {
      try {
        return [sessions.read(other)];
      } catch {
        return [];
      }
    })
    .filter(
      (other) =>
        other.status !== 'archived' && other.workspaceId === record.workspaceId,
    );
  const outcome = users.length
    ? {
        removed: false,
        reason: `the workspace ${workspace.cwd} is still used by session ${users[0]!.id}`,
      }
    : workspaces.archive(record.workspaceId);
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
