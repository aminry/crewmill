import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';

import { installationScratch, markedSession } from './scratch-root.ts';
import { createWorkspaceStore } from './runtime/standalone/workspaces.ts';
import { hostOf, LOCAL_HOST } from './runtime/runtime.ts';
import type { Runner } from './runner.ts';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname, sep, resolve, relative } from 'node:path';
import { LockBusyError, withLock } from './lock.ts';
import { sharedRoot, type Paths } from './log.ts';
import {
  owners,
  forgetOwner,
  saveOwner,
  type Owner,
} from './session-scratch.ts';
import { defaultScratchRoot, rootFault } from './scratch.ts';
import { runtimeFor, type RuntimeSession } from './runtime/index.ts';
import { currentHandovers, retirementGuard, type SweepDeps } from './sweep.ts';

import { pullsOf } from './task-runner.ts';
import type { FactoryState } from './fold.ts';
import { readInstallationSettings } from './runtime/settings.ts';
import { sshHost, sshCall } from './runtime/standalone/ssh.ts';
import { createSessionStore } from './runtime/standalone/store.ts';

import { names } from './scratch-tree.ts';
import { checkoutHold } from './scratch-checkout.ts';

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
    !row.pending &&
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
      !markedSession(path))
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
  rmSync(path, { recursive: true });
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
  const removals: (() => void)[] = [];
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
    if (one)
      removals.push(() => {
        if (hosts.owned(path, row.sessions))
          throw Error('runner ownership changed');
        host.remove({ path, newest: one.newest, session: row.name });
      });
  }
  return removals;
}

function evidenceFor(deps: SweepDeps, row: Owner) {
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: sharedRoot(deps.paths),
  });
  const listed = runtime.list({ global: true, includeArchived: true });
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
  if (!retired(row, listed)) return 'archive not confirmed for every session';
  if (runtime.kind === 'standalone') {
    const home = sharedRoot(deps.paths);
    const store = createSessionStore({ home });
    for (const id of store.ids()) {
      const current = store.read(id);
      if (
        current.status === 'archived' &&
        store.activeTurn(current) === undefined
      )
        continue;
      if (
        row.sessions.includes(id) ||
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
  const hold = retirementGuard(deps, (path) => checkoutHold(path, deps.run));
  const localPath = join(row.root, row.name);
  const local = lstatSync(localPath, { throwIfNoEntry: false });
  if (local) {
    const reason = removeScratchEvidence(row, hold);
    if (reason) return reason;
  }
  // A prior pass may already have removed the local half. Its ledger
  // still owns the remote half and all non-path holds still apply.
  if (names(currentHandovers(deps.program, deps.paths.root), row.name))
    return 'a current handover names it';
  const actions = row.hosts?.length
    ? inspectHosts(row, hostCheck(sharedRoot(deps.paths), deps.run))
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
  for (const remove of actions) remove();
  if (!local) return null;
  if (actions.length) {
    const changed = evidenceFor(deps, row);
    if (changed) return changed;
    return removeScratch(
      row,
      retirementGuard(deps, () => null),
    );
  }
  return removeScratch(row, guard);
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
  return guard(row.name);
}

export function collectFinished(
  deps: SweepDeps,
  kind: 'builder' | 'review',
  done: (row: Owner) => boolean,
) {
  const home = deps.paths.root;
  if (existsSync(join(home, 'scratch-sweep.off'))) return;
  const lock = join(home, 'session-scratch.lock');
  for (const candidate of owners(home)) {
    if (
      !(kind === 'review' ? candidate.review : candidate.issue) ||
      !done(candidate)
    )
      continue;
    // Fence replacements durably. Only the short record transitions share
    // the launch lock. A crashed cleaner can retry under its own folder lock.
    try {
      withLock(
        join(home, candidate.name + '.retire.lock'),
        () => {
          const row = withLock(lock, () => {
            const current = owners(home).find(
              (one) => one.name === candidate.name,
            );
            if (
              !current ||
              current.pending ||
              JSON.stringify(current) !== JSON.stringify(candidate)
            )
              return;
            current.deleting = randomUUID();
            saveOwner(home, current);
            return current;
          });
          if (!row) return;
          let keep: string | null;
          try {
            keep = verifyAndRemove(deps, row, done);
          } catch {
            keep = 'could not verify or remove folder';
          }
          withLock(lock, () => {
            const current = owners(home).find((one) => one.name === row.name);
            if (!current || current.deleting !== row.deleting) return;
            if (!keep) forgetOwner(home, current);
            else {
              delete current.deleting;
              current.waiting = keep;
              saveOwner(home, current);
            }
          });
        },
        { timeoutMs: 0 },
      );
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
    }
  }
}
export function builderComplete(row: Owner, state: FactoryState) {
  const number = row.issue;
  return (
    !!number &&
    state.subjects['issue:' + number]?.state === 'closed' &&
    row.roles.every((role) =>
      row.sessions.every((id) =>
        pullsOf(state, role, number, id).every(
          (pr) => pr.state === 'landed' || pr.state === 'closed',
        ),
      ),
    )
  );
}

export async function collectReviews(deps: SweepDeps) {
  const { readAllReviews } = await import('./review-request.ts');
  const reviews = new Map(
    readAllReviews(deps.paths).map((review) => [review.id, review]),
  );
  collectFinished(deps, 'review', (row) => {
    const review = reviews.get(row.review!);
    return (
      !!review?.archivedAt &&
      ['finished', 'stale', 'failed'].includes(review.status)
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
    const root = process.env.FACTORY_SCRATCH ?? defaultScratchRoot();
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
    const rows = owners(paths.root);
    if (rows.some((row) => row.review)) {
      await collectReviews(deps);
    }
    if (!kind && rows.some((row) => row.issue)) {
      const { current } = await import('./state.ts');
      collectFinished(deps, 'builder', (row) =>
        builderComplete(row, current(paths)),
      );
    }
  } catch {
    process.stderr.write(
      'Session scratch cleanup deferred: ownership or session evidence unavailable.\n',
    );
  }
}

export function scratchStatus(home: string) {
  const configured = process.env.FACTORY_SCRATCH ?? defaultScratchRoot();
  const root = installationScratch(configured);
  const result =
    rootFault(root, { uid: process.getuid!(), home: homedir() }) === null
      ? spawnSync(
          'python3',
          ['-I', join(import.meta.dirname, 'sweep-size.py'), root],
          { input: JSON.stringify([root]), encoding: 'utf8', timeout: 3000 },
        )
      : undefined;
  const bytes = Number(result?.stdout?.trim());
  const report =
    result?.status === 0 && result.stdout.trim() && bytes >= 0
      ? (bytes / 1024 ** 2).toFixed(1) +
        (process.platform === 'darwin' ? ' MiB private' : ' MiB apparent')
      : 'size unavailable';
  try {
    const waiting = owners(home).filter((one) => one.waiting);
    return [
      'Scratch: ' + report + ', ' + waiting.length + ' waiting',
      ...waiting.map((one) => '  ' + one.name + ': ' + one.waiting),
    ];
  } catch {
    return ['Scratch: ' + report + ', ownership unreadable'];
  }
}
