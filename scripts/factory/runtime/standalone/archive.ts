// What archiving a standalone session does to its workspace: once no turn
// runs, a worktree the runtime made goes with `git worktree remove` when it
// is clean and no other live session runs in it; otherwise it stays, and the
// session record says why (`workspaceKept`), git's own refusal included.
// Archiving the session again tries again, so a kept worktree goes once its
// changes are committed. A session archived with `keepWorkspace` leaves its
// workspace to the caller, as Paseo does with every archive. A session that
// worked in a local workspace on such a worktree's folder (a replacement's, or
// a resumed task's) settles the worktree too, once no other live session runs
// in it: the worktree is left to such sessions, not held by them.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ExpectedWorktree } from '../../worktree-evidence.ts';
import { hostOf } from '../runtime.ts';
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
        hostOf(other) === hostOf(workspace) &&
        (other.status !== 'archived' ||
          !!other.released ||
          sessions.activeTurn(other) !== undefined) &&
        (other.workspaceId === workspace.id ||
          // A local record's folder is not its own: only its sessions use it.
          (workspace.isolation === 'worktree' && inside(other.cwd, workspace))),
    );
}

/**
 * Who keeps a workspace from being archived: `holders`, the live sessions
 * that hold it, and `heirs`, the live sessions in a local workspace of their
 * own inside a worktree (a replacement's, or a resumed task's), which the
 * worktree is left to: the last of them to be archived settles it.
 */
export function workspaceUsers(
  sessions: SessionStore,
  workspaces: WorkspaceStore,
  workspace: WorkspaceRecord,
  except?: string,
): { holders: SessionRecord[]; heirs: SessionRecord[] } {
  const holders: SessionRecord[] = [];
  const heirs: SessionRecord[] = [];
  for (const user of sessionsIn(sessions, workspace, except)) {
    if (user.released) {
      holders.push(user);
      continue;
    }
    let local = false;
    if (user.workspaceId && user.workspaceId !== workspace.id)
      try {
        const own = workspaces.read(user.workspaceId);
        local = own.isolation === 'local' && !own.archivedAt;
      } catch {
        // An unreadable record holds the worktree.
      }
    (local ? heirs : holders).push(user);
  }
  return { holders, heirs };
}

export function settleArchivedWorkspace(
  sessions: SessionStore,
  workspaces: WorkspaceStore,
  id: string,
  expected?: ExpectedWorktree,
): void {
  const record = sessions.read(id);
  if (
    record.entry.provider === 'gemini' &&
    record.status === 'archived' &&
    sessions.activeTurn(record) === undefined
  )
    rmSync(join(sessions.folder(id), 'gemini-home'), {
      recursive: true,
      force: true,
    });
  if (
    record.status !== 'archived' ||
    sessions.activeTurn(record) !== undefined ||
    !record.workspaceId ||
    record.keepWorkspace
  )
    return;
  const workspace = workspaces.read(record.workspaceId);
  if (hostOf(record) !== hostOf(workspace)) {
    const reason = `the workspace's folder is on host ${hostOf(workspace)}, where this runtime cannot archive it`;
    sessions.update(id, (one) => ({
      ...one,
      workspaceKept: { path: workspace.cwd, reason },
    }));
    sessions.log(id, 'workspace kept: ' + reason);
    return;
  }
  if (
    !workspace.archivedAt &&
    !settle(sessions, workspaces, id, workspace, expected)
  )
    return;
  // A local workspace on a worktree this runtime made (a replacement's, or a
  // resumed task's): the worktree goes with the last session working in it,
  // as Paseo removes a worktree with its last workspace. Archiving the local
  // workspace by itself (a start that did not happen) never removes it.
  if (workspace.isolation !== 'local') return;
  const worktree = workspaces
    .list()
    .find(
      (one) =>
        hostOf(one) === hostOf(workspace) &&
        one.isolation === 'worktree' &&
        inside(workspace.cwd, one),
    );
  if (worktree) settle(sessions, workspaces, id, worktree);
}

/**
 * Settle a workspace that an archive left and no live session works in (a
 * worktree kept dirty and since committed, a hard-stopped task's that no
 * session took over, a record whose folder is gone): the workspace sweep's
 * step on this runtime (workspace-sweep-standalone.ts). Its sessions drop
 * `keepWorkspace` and the last one archived settles it as its own archive
 * would have, so their records say how it went; a record no session ever
 * used is archived by itself. Whether the workspace is archived now, and why
 * not.
 */
export function settleLeftWorkspace(
  sessions: SessionStore,
  workspaces: WorkspaceStore,
  id: string,
  expected?: ExpectedWorktree,
): { archived: boolean; reason?: string } {
  const workspace = workspaces.read(id);
  const sameHost = sessions
    .ids()
    .map((one) => sessions.read(one))
    .filter((one) => hostOf(one) === hostOf(workspace));
  const own = sameHost.filter((one) => one.workspaceId === id);
  const released = sameHost.find(
    (one) =>
      one.released &&
      (one.workspaceId === id ||
        (workspace.isolation === 'worktree' && inside(one.cwd, workspace))),
  );
  if (released)
    return {
      archived: false,
      reason: 'kept for released session ' + released.id,
    };
  const busy = own.find(
    (one) =>
      one.status !== 'archived' || sessions.activeTurn(one) !== undefined,
  );
  if (busy)
    return {
      archived: false,
      reason: `session ${busy.id} still works in it`,
    };
  // Every session drops `keepWorkspace`: the sweep settles what it kept.
  for (const one of own)
    if (one.keepWorkspace) {
      sessions.update(one.id, (current) => {
        const next = { ...current };
        delete next.keepWorkspace;
        return next;
      });
      sessions.log(
        one.id,
        'the workspace sweep settles the workspace this archive kept',
      );
    }
  const done = () => {
    // Once it is archived, no session says it was kept.
    for (const one of own) clearKept(sessions, one.id);
    return { archived: true };
  };
  // Archived already: a local record's last session settled the worktree
  // around it.
  if (workspace.archivedAt) return done();
  const last = own.sort((a, b) =>
    (a.archivedAt ?? '').localeCompare(b.archivedAt ?? ''),
  )[own.length - 1];
  if (last) {
    settleArchivedWorkspace(sessions, workspaces, last.id, expected);
    if (workspaces.read(id).archivedAt) return done();
    return {
      archived: false,
      reason:
        sessions.read(last.id).workspaceKept?.reason ??
        `the workspace ${workspace.cwd} stays`,
    };
  }
  const { holders, heirs } = workspaceUsers(sessions, workspaces, workspace);
  const user = holders[0] ?? heirs[0];
  if (user)
    return {
      archived: false,
      reason: `the workspace ${workspace.cwd} is still used by session ${user.id}`,
    };
  let outcome: { removed: boolean; reason?: string };
  try {
    outcome = workspaces.archive(id, expected);
  } catch (error) {
    return {
      archived: false,
      reason: `the worktree ${workspace.cwd} stays: ${(error as Error).message}`,
    };
  }
  if (outcome.reason) return { archived: false, reason: outcome.reason };
  if (outcome.removed) archiveUnused(sessions, workspaces, workspace);
  return done();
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
  expected?: ExpectedWorktree,
): boolean {
  const { holders, heirs } = workspaceUsers(
    sessions,
    workspaces,
    workspace,
    id,
  );
  if (!holders.length && heirs.length) {
    sessions.log(
      id,
      `worktree ${workspace.cwd} left to session ${heirs[0]!.id}, which works in it`,
    );
    clearKept(sessions, id);
    return true;
  }
  let outcome: { removed: boolean; reason?: string };
  if (holders.length)
    outcome = {
      removed: false,
      reason: `the workspace ${workspace.cwd} is still used by session ${holders[0]!.id}`,
    };
  else
    try {
      outcome = workspaces.archive(workspace.id, expected);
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
  if (outcome.removed) archiveUnused(sessions, workspaces, workspace);
  clearKept(sessions, id);
  return true;
}

/** Drop a `workspaceKept` the session's record still has. */
function clearKept(sessions: SessionStore, id: string): void {
  if (sessions.read(id).workspaceKept)
    sessions.update(id, (current) => {
      const next = { ...current };
      delete next.workspaceKept;
      return next;
    });
}

/**
 * Once a worktree is removed, archive the local records left on its folder
 * that no live session works in (a start that did not happen kept its own,
 * and a session archived with `keepWorkspace` left its own).
 */
function archiveUnused(
  sessions: SessionStore,
  workspaces: WorkspaceStore,
  worktree: WorkspaceRecord,
): void {
  for (const one of workspaces.list())
    if (
      hostOf(one) === hostOf(worktree) &&
      one.isolation === 'local' &&
      inside(one.cwd, worktree) &&
      !sessionsIn(sessions, one).length
    )
      workspaces.archive(one.id);
}
