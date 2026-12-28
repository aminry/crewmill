import { writePrivate } from './seat-state.ts';
import { scratchSignature } from './scratch-signature.ts';
import { TASK_PROJECT } from './project.ts';
import { TASK_LABEL } from './task-runner.ts';
import { REVIEW_LABEL } from './review-request.ts';
import { commitRemoval, finishRemoval } from './session-removal.ts';
import { createHash } from 'node:crypto';

import { markedSession, SESSION_MARKER } from './scratch-root.ts';
import { createWorkspaceStore } from './runtime/standalone/workspaces.ts';
import { hostOf, LOCAL_HOST } from './runtime/runtime.ts';
import type { Runner } from './runner.ts';

import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join, dirname, sep, resolve, relative } from 'node:path';
import { LockBusyError, withLock } from './lock.ts';
import { sharedRoot, type Paths } from './log.ts';
import {
  fromMarker,
  readOwner,
  recoverOwners,
  owners,
  forgetOwner,
  saveOwner,
  type Owner,
} from './scratch-owners.ts';
import { sharedScratchRoot, rootFault } from './scratch.ts';
import { runtimeFor, type RuntimeSession } from './runtime/index.ts';
import {
  checkoutProjects,
  currentHandovers,
  retirementGuard,
  type SweepDeps,
} from './sweep.ts';

import { pullsOf } from './task-runner.ts';
import type { FactoryState } from './fold.ts';
import { readInstallationSettings } from './runtime/settings.ts';
import { sshHost, sshCall } from './runtime/standalone/ssh.ts';
import { createSessionStore } from './runtime/standalone/store.ts';

import { names } from './scratch-tree.ts';

import { checkoutHold, historyProof } from './sweep-checkout.ts';

function inside(cwd: string | undefined, path: string) {
  if (!cwd) return false;
  const below = (actual: string, folder: string) =>
    actual === folder || actual.startsWith(folder + sep);
  if (below(resolve(cwd), resolve(path))) return true;
  // Either directory can be gone on a retry after the removal committed.
  const folder = resolveExisting(path);
  return below(resolveExisting(cwd), folder);
}

function resolveExisting(path: string) {
  const original = resolve(path);
  // A stale cwd may already be gone. Resolve its nearest existing ancestor
  // so an alias into a session child cannot conceal the missing suffix.
  let ancestor = original;
  for (;;) {
    try {
      return join(realpathSync(ancestor), relative(ancestor, original));
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        dirname(ancestor) === ancestor
      )
        throw error;
      ancestor = dirname(ancestor);
    }
  }
}

export function retired(row: Owner, listed: RuntimeSession[]) {
  const path = join(row.root, row.name);
  return (
    row.sessions.length > 0 &&
    row.sessions.every((id) =>
      listed.some((one) => one.id === id && one.archivedAt),
    ) &&
    !listed.some(
      (one) =>
        !one.archivedAt &&
        (row.sessions.includes(one.id) ||
          (hostOf(one) === LOCAL_HOST && inside(one.cwd, path))),
    )
  );
}

export function removeScratch(
  row: Owner,
  guard: (name: string) => string | null,
  remote: () => string | null = () => null,
) {
  const path = join(row.root, row.name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (
    stat &&
    (stat.uid !== process.getuid!() ||
      row.inode !== stat.dev + ':' + stat.ino ||
      !markedSession(path) ||
      row.generation !== fromMarker(path).generation)
  )
    return 'ownership changed';
  if (stat) {
    const keep = guard(row.name);
    if (keep) return keep;
  }
  const hold = remote();
  if (hold || !stat) return hold;
  const final = lstatSync(path);
  if (stat.dev !== final.dev || stat.ino !== final.ino || !markedSession(path))
    return 'folder changed';
  // Rename is the commit point. The original path is never reused when
  // finishing a recursive removal interrupted after its marker disappeared.
  withLock(
    join(row.root, '.' + row.name + '.retire.lock'),
    () => {
      if (guard(row.name) || fromMarker(path).generation !== row.generation)
        throw Error('folder in use');
      commitRemoval(row.root, row.name, row.inode);
    },
    { timeoutMs: 0 },
  );
  return null;
}

// A runner alias can change. Check workspaces and active sessions across
// every configured host, even for a turn whose archive is still stopping.
export function hostEvidence(home: string, run: Runner) {
  const store = createSessionStore({ home });
  const spaces = createWorkspaceStore({ home, run });
  return {
    owned(path: string, ids: string[]) {
      if (
        spaces
          .list()
          .some(
            (one) => hostOf(one) !== LOCAL_HOST && insideRunner(one.cwd, path),
          )
      )
        return 'a runner workspace uses it';
      for (const id of store.ids()) {
        const record = store.read(id);
        if (
          record.status === 'archived' &&
          store.activeTurn(record) === undefined
        )
          continue;
        if (
          ids.includes(id) ||
          (hostOf(record) !== LOCAL_HOST && insideRunner(record.cwd, path))
        )
          return 'a runner session uses it';
      }
      return null;
    },
    connect(name: string) {
      const config = readInstallationSettings(home).hosts.find(
        (one) => one.name === name,
      );
      if (!config) throw Error('missing runner');
      return sshHost(name, store, sshCall(home, config));
    },
  };
}
export function insideRunner(cwd: string, path: string) {
  return cwd === path || cwd.startsWith(path + '/');
}

type SessionHost = Pick<
  ReturnType<typeof sshHost>,
  'scratch' | 'scratchEntries' | 'remove'
>;
type HostEvidence = {
  owned: (path: string, ids: string[]) => string | null;
  connect: (name: string) => SessionHost;
};
export function inspectHosts(row: Owner, hosts: HostEvidence) {
  const removals: Array<(() => void) & { reading: unknown }> = [];
  for (const name of new Set(row.hosts)) {
    const host = hosts.connect(name);
    if (!host.scratch) return 'missing scratch root';
    const path = join(host.scratch, row.name);
    const hold = hosts.owned(path, row.sessions);
    if (hold) return hold;
    let refused = false;
    const one = host
      .scratchEntries(() => {
        refused = true;
      }, row.name)
      .scratch.find((entry) => entry.path === path);
    if (refused) return 'runner evidence unavailable';
    if (one?.keep !== undefined) return one.keep || 'runner guard refused';
    if (one && !one.signature) return 'runner identity unavailable';
    if (one)
      removals.push(
        Object.assign(
          () => {
            if (hosts.owned(path, row.sessions))
              throw Error('runner ownership changed');
            host.remove({
              path,
              newest: one.newest,
              signature: one.signature,
              session: row.name,
            });
          },
          { reading: [name, one] },
        ),
      );
  }
  return removals;
}

function evidenceFor(deps: SweepDeps, row: Owner) {
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: sharedRoot(deps.paths),
  });
  const listed = runtime
    .list({ global: true, includeArchived: true })
    .map((entry) => ({ ...entry }));
  if (
    !Array.isArray(listed) ||
    listed.some((one) => !one?.id || typeof one.status !== 'string')
  )
    return 'incomplete session evidence';
  for (const id of row.sessions) {
    const one = listed.find((item) => item.id === id);
    if (one && !one.archivedAt && ['closed', 'archived'].includes(one.status)) {
      try {
        if (runtime.inspect(id).archived === true)
          one.archivedAt = deps.now().toISOString();
      } catch {
        return 'session inspection unavailable';
      }
    }
  }
  // A retry, takeover or unacknowledged start may use a different ID.
  for (const one of listed) {
    if (row.sessions.includes(one.id) && one.backgroundWork?.count)
      return 'a turn is still running';
    if (one.archivedAt) continue;
    if (
      row.sessions.includes(one.id) ||
      inside(one.cwd, join(row.root, row.name)) ||
      one.cwd?.split(sep).includes(row.name)
    )
      return 'a session still owns it';
    if (one.labels?.team && one.labels.team !== TASK_PROJECT.team) continue;
    if (
      (row.issue && one.labels?.[TASK_LABEL] === row.issue) ||
      (row.review && one.labels?.[REVIEW_LABEL] === row.review) ||
      (!row.issue && !row.review && row.roles.includes(one.labels?.role ?? ''))
    )
      return 'a live session can use the folder';
  }
  if (!retired(row, listed)) {
    // Stale history can age out only after a successful global listing.
    // A visible unarchived session never qualifies for the age policy.
    if (
      !row.sessions.length ||
      row.sessions.some((id) => !listed.some((one) => one.id === id))
    )
      row.fallback = true;
    if (!row.fallback) return 'archive not confirmed for every session';
  }
  if (runtime.kind === 'standalone') {
    const home = sharedRoot(deps.paths);
    const store = createSessionStore({ home });
    if (
      createWorkspaceStore({ home, run: deps.run })
        .list()
        .some(
          (workspace) =>
            hostOf(workspace) === LOCAL_HOST &&
            inside(workspace.cwd, join(row.root, row.name)),
        )
    )
      return 'a workspace still uses it';
    for (const id of store.ids()) {
      const current = store.read(id);
      if (
        current.status === 'archived' &&
        store.activeTurn(current) === undefined
      )
        continue;
      if (
        row.sessions.includes(id) ||
        current.env.FACTORY_SCRATCH?.split('/').includes(row.name) ||
        (hostOf(current) === LOCAL_HOST &&
          inside(current.cwd, join(row.root, row.name)))
      )
        return 'a session still owns it';
    }
  }
  return null;
}

export function verifyAndRemove(
  deps: SweepDeps,
  row: Owner,
  done: (row: Owner) => boolean,
  hostCheck = hostEvidence,
  list?: (fingerprint: string) => string | null,
) {
  if (row.root !== deps.root) return 'scratch root changed';
  if (
    rootFault(deps.root, {
      uid: deps.uid,
      home: deps.home,
      repo: deps.repo,
      protectedRepos: deps.protectedRepos,
    })
  )
    return 'untrusted scratch root';
  if (!done(row)) return 'work reopened';
  const live = evidenceFor(deps, row);
  if (live) return live;
  const projects = checkoutProjects(deps);
  const until = Date.now() + 60_000;
  const history = historyProof(deps.run, until);
  const hold = retirementGuard(deps, (path) =>
    checkoutHold(path, deps.run, projects, history, until),
  );
  const localPath = join(row.root, row.name);
  // A crash after dispatch may leave a remote-only row. No local file
  // may claim that path unless a later launch saved its real identity.
  const local = lstatSync(localPath, { throwIfNoEntry: false });
  const before = local ? scratchSignature(localPath, until) : undefined;
  if (local) {
    const reason = removeScratchEvidence(row, hold);
    if (reason) return reason;
  }
  // A prior pass may already have removed the local half. Its ledger
  // still owns the remote half and all non-path holds still apply.
  if (names(currentHandovers(deps.program, deps.paths.root), row.name))
    return 'a current handover names it';
  const hostNames = new Set(row.hosts);
  if (row.fallback && !row.hosts.length && hostCheck === hostEvidence)
    for (const host of readInstallationSettings(sharedRoot(deps.paths)).hosts)
      hostNames.add(host.name);
  const actions = hostNames.size
    ? inspectHosts(
        { ...row, hosts: [...hostNames] },
        hostCheck(sharedRoot(deps.paths), deps.run),
      )
    : [];
  if (typeof actions === 'string') return actions;
  // Git and SSH can take seconds. Gather fresh liveness, file, worktree,
  // command and handover evidence for this folder after those calls.
  const active = evidenceFor(deps, row);
  if (active) return active;
  const guard = retirementGuard(deps, () => null);
  if (actions.length && local) {
    const reasonNow = guard(row.name);
    if (reasonNow) return reasonNow;
  }
  if (!done(row)) return 'work reopened';
  if (names(currentHandovers(deps.program, deps.paths.root), row.name))
    return 'a current handover names it';
  if (!local && lstatSync(localPath, { throwIfNoEntry: false }))
    return 'folder changed';
  const snapshot = () => {
    const stamp = createHash('sha256');
    if (local) stamp.update(scratchSignature(localPath, until));
    for (const action of actions) stamp.update(JSON.stringify(action.reading));
    return stamp.digest('hex');
  };
  if (local && before !== scratchSignature(localPath, until))
    return 'folder changed during checks';
  const signature = snapshot();
  const deferred = list?.(signature);
  if (deferred) return deferred;
  if (local) {
    const changed = removeScratchEvidence(row, hold);
    if (changed) return changed;
    if (signature !== snapshot()) return 'folder changed after listing';
  }
  if (evidenceFor(deps, row) || !done(row))
    return 'session or task changed after inspection';
  if (existsSync(join(deps.paths.root, 'scratch-sweep.off')))
    return 'cleanup disabled';
  if (local && signature !== snapshot())
    return 'folder changed after inspection';
  for (const remove of actions) {
    if (
      !done(row) ||
      evidenceFor(deps, row) ||
      names(currentHandovers(deps.program, deps.paths.root), row.name) ||
      existsSync(join(deps.paths.root, 'scratch-sweep.off'))
    )
      return 'activity changed before runner removal';
    if (local && (guard(row.name) || signature !== snapshot()))
      return 'local folder changed before runner removal';
    remove();
  }
  if (!local) {
    if (lstatSync(localPath, { throwIfNoEntry: false }))
      return 'folder recreated';
    finishRemoval(row.root, row.name, row.inode);
    return null;
  }
  if (actions.length) {
    if (!done(row)) return 'work reopened';
    const changed = evidenceFor(deps, row);
    if (changed) return changed;
    return removeScratch(
      row,
      (name) =>
        retirementGuard(deps, () => null)(name) ??
        (signature !== snapshot() ? 'folder changed before removal' : null),
    );
  }
  return removeScratch(
    row,
    (name) =>
      guard(name) ??
      (signature !== snapshot() ? 'folder changed before removal' : null),
  );
}

function removeScratchEvidence(
  row: Owner,
  guard: (name: string) => string | null,
) {
  const path = join(row.root, row.name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 'session folder missing';
  if (
    stat.uid !== process.getuid!() ||
    row.inode !== stat.dev + ':' + stat.ino ||
    !markedSession(path)
  )
    return 'ownership changed';
  const marker = fromMarker(path);
  if (marker.generation !== row.generation) return 'ownership changed';
  if (
    marker.project !== row.project ||
    marker.issue !== row.issue ||
    marker.review !== row.review
  )
    return 'different marker identity';
  return guard(row.name);
}

export function collectFinished(
  deps: SweepDeps,
  kind: 'builder' | 'review' | 'standing',
  done: (row: Owner) => boolean,
) {
  const home = deps.paths.root;
  if (existsSync(join(home, 'scratch-sweep.off'))) return;
  const lock = join(home, 'session-scratch.lock');
  const candidates = owners(home, deps.out);
  // Give each invocation a bounded share of the archive tick. Start
  // with the least recently checked row so blocked work cannot starve a retry.
  const expires = Date.now() + 30_000;
  for (const candidate of candidates.sort(
    (a, b) => (a.inspected ?? 0) - (b.inspected ?? 0),
  )) {
    if (Date.now() >= expires) break;
    if (candidate.root !== deps.root) continue;
    if (
      !(kind === 'review'
        ? candidate.review
        : kind === 'builder'
          ? candidate.issue
          : !candidate.issue && !candidate.review)
    )
      continue;
    // Only retirements contend for this lock. Launches never wait for a sweep.
    try {
      withLock(
        join(home, candidate.name + '.retire.lock'),
        () => {
          const row = { ...candidate };
          const unchanged = () =>
            JSON.stringify(readOwner(home, candidate.name)) ===
            JSON.stringify(candidate);
          const complete = (item: Owner) =>
            !existsSync(join(home, 'scratch-sweep.off')) &&
            unchanged() &&
            done(item);
          let keep: string | null;
          try {
            const folder = join(row.root, row.name);
            if (row.root !== deps.root) throw Error('root changed');
            if (
              lstatSync(folder, { throwIfNoEntry: false }) &&
              fromMarker(folder).inode === row.inode
            ) {
              const at = lstatSync(join(folder, SESSION_MARKER)).mtimeMs;
              if (!row.sessions.length || row.refreshed !== at)
                row.fallback = true;
            }
            if (!complete(row))
              keep = 'work is still open or its completion is unknown';
            else if (
              !row.issue &&
              !row.review &&
              deps.now().getTime() -
                lstatSync(join(row.root, row.name, SESSION_MARKER)).mtimeMs <
                7 * 86400000
            )
              keep = 'standing role retained for seven days';
            else
              keep = verifyAndRemove(
                deps,
                row,
                complete,
                hostEvidence,
                (signature) => {
                  const now = deps.now().getTime();
                  if (
                    !row.listed ||
                    row.listed.signature !== signature ||
                    now < row.listed.at
                  ) {
                    row.listed = { signature, at: now };
                    return 'listed for recheck';
                  }
                  if (row.fallback && now - row.listed.at < 24 * 60 * 60_000)
                    return 'awaiting a quiet day';
                  return null;
                },
              );
          } catch (error) {
            keep =
              error instanceof LockBusyError
                ? 'busy launch path'
                : 'could not verify or remove folder';
          }
          withLock(lock, () => {
            const current = readOwner(home, row.name);
            if (!current || !unchanged()) return;
            if (!keep) {
              forgetOwner(home, current);
              deps.out('session ' + row.name + ' removed after recheck');
            } else {
              if (
                row.listed &&
                (keep === 'listed for recheck' ||
                  keep === 'awaiting a quiet day')
              )
                current.listed = row.listed;
              else delete current.listed;
              if (row.fallback) current.fallback = true;
              current.inspected = deps.now().getTime();
              current.waiting = keep;
              deps.out('session ' + current.name + ' kept: ' + keep);
              saveOwner(home, current);
            }
          });
        },
        { timeoutMs: 0 },
      );
    } catch (error) {
      if (!(error instanceof LockBusyError)) {
        deps.out(
          'session ' +
            candidate.name +
            ' kept: history changed during retirement',
        );
        continue;
      }
      deps.out(
        'session ' + candidate.name + ' kept: another cleanup holds its lock',
      );
    }
  }
}
export function builderComplete(row: Owner, state: FactoryState) {
  const number = row.issue;
  if (number && !state.subjects['issue:' + number]) {
    // The daily retry can see a marker after the issue history aged out.
    // Open PRs still veto removal independently of the issue row.
    row.fallback = true;
  }
  return (
    !!number &&
    (state.subjects['issue:' + number]?.state === 'closed' ||
      !state.subjects['issue:' + number]) &&
    row.roles.every((role) =>
      (row.sessions.length ? row.sessions : [undefined]).every((id) =>
        pullsOf(state, role, number, id).every(
          (pr) => pr.state === 'landed' || pr.state === 'closed',
        ),
      ),
    )
  );
}

export async function collectReviews(deps: SweepDeps) {
  const { readAllReviews } = await import('./review-request.ts');

  collectFinished(deps, 'review', (row) => {
    const review = readAllReviews(deps.paths).find(
      (one) => one.id === row.review,
    );
    if (!review || (review.archivedAt && !review.verdict)) {
      row.fallback = true;
      return true;
    }
    return (
      !!review?.archivedAt &&
      !!review.verdict &&
      ['APPROVE', 'CHANGES', 'WITHDRAWN'].includes(review.verdict.word)
    );
  });
}

export async function retireScratch(
  paths: Paths,
  program: string,
  kind?: 'review',
) {
  try {
    const { sweepInputs } = await import('./commands/sweep.ts');
    const root = sharedScratchRoot();
    if (process.env.VITEST) {
      const { realHomes, sameFolder } = await import('./log.ts');
      const { scratchRoots } = await import('./scratch.ts');
      if (
        realHomes()
          .flatMap(scratchRoots)
          .some((one) => sameFolder(root, one))
      )
        return;
    }
    const deps = await sweepInputs(paths, root, 'on', program);
    // Archive commands have a line-oriented protocol for seat events.
    // Keep the last maintenance pass separate and bounded, including refusals.
    const messages: string[] = [];
    deps.out = (line) => messages.push(new Date().toISOString() + ' ' + line);
    if (
      rootFault(root, {
        uid: deps.uid,
        home: deps.home,
        repo: deps.repo,
        protectedRepos: deps.protectedRepos,
      })
    )
      return;
    if (existsSync(join(paths.root, 'scratch-sweep.off'))) return;
    try {
      recoverOwners(
        paths.root,
        root,
        process.env.FACTORY_PROJECT_ID || TASK_PROJECT.team,
        deps.out,
      );
      const rows = owners(paths.root, deps.out);
      if (rows.some((row) => row.review)) {
        await collectReviews(deps);
      }
      if (!kind) collectFinished(deps, 'standing', () => true);
      if (!kind && rows.some((row) => row.issue)) {
        const { current } = await import('./state.ts');
        collectFinished(deps, 'builder', (row) =>
          builderComplete(row, current(paths)),
        );
      }
    } finally {
      if (messages.length)
        writePrivate(
          join(paths.root, 'scratch-' + (kind ?? 'archive') + '.log'),
          messages.join('\n') + '\n',
        );
    }
  } catch {
    process.stderr.write(
      'Session scratch cleanup deferred: ownership or session evidence unavailable.\n',
    );
  }
}
