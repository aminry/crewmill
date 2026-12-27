import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { withLock } from './lock.ts';
import { sharedRoot, type Paths } from './log.ts';
import {
  owners,
  forgetOwner,
  saveOwner,
  type Owner,
} from './session-scratch.ts';
import { defaultScratchRoot, MARKER, MARKER_TEXT } from './scratch.ts';
import { runtimeFor, type RuntimeSession } from './runtime/index.ts';
import { currentHandovers, retirementGuard, type SweepDeps } from './sweep.ts';

import { names } from './scratch-tree.ts';
import { readInstallationSettings } from './runtime/settings.ts';
import { sshHost, sshCall } from './runtime/standalone/ssh.ts';
import { createSessionStore } from './runtime/standalone/store.ts';

import { checkoutHold } from './scratch-checkout.ts';
export function retired(row: Owner, listed: RuntimeSession[]) {
  return (
    !row.pending &&
    row.sessions.length > 0 &&
    row.sessions.every((id) =>
      listed.some((one) => one.id === id && one.archivedAt),
    ) &&
    !listed.some(
      (one) =>
        !one.archivedAt &&
        (row.sessions.includes(one.id) || one.cwd === join(row.root, row.name)),
    )
  );
}

export function removeScratch(
  row: Owner,
  guard: (name: string) => string | null,
) {
  const path = join(row.root, row.name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (
    !stat.isDirectory() ||
    row.inode !== stat.dev + ':' + stat.ino ||
    !lstatSync(join(path, '.factory-session')).isFile() ||
    readFileSync(join(path, '.factory-session'), 'utf8') !== row.name ||
    !lstatSync(join(path, MARKER)).isFile() ||
    readFileSync(join(path, MARKER), 'utf8') !== MARKER_TEXT
  )
    return 'ownership changed';
  const reason = guard(row.name);
  if (reason) return reason;
  const final = lstatSync(path);
  if (stat.dev !== final.dev || stat.ino !== final.ino) return 'folder changed';
  rmSync(path, { recursive: true });
  return null;
}

function guardForHosts(row: Owner, deps: SweepDeps) {
  if (!row.hosts?.length) return null;
  if (row.hosts.some((name) => !name)) return 'unknown runner';
  return remoteHold(deps, row);
}

function remoteHold(deps: SweepDeps, row: Owner) {
  const home = sharedRoot(deps.paths);
  const notes = currentHandovers(deps.program, deps.paths.root);
  if (names(notes, row.name)) return 'a current handover names it';
  for (const name of new Set(row.hosts)) {
    const config = readInstallationSettings(home).hosts.find(
      (host) => host.name === name,
    );
    if (!config) return 'runner missing';
    const host = sshHost(
      name,
      createSessionStore({ home }),
      sshCall(home, config),
    );
    const path = join(host.scratch!, row.name);
    let refused = false;
    const item = host
      .scratchEntries(() => {
        refused = true;
      }, row.name)
      .scratch.find((entry) => entry.path === path);
    if (refused) return 'runner evidence unavailable';
    if (item?.keep) return item.keep;
    if (item) host.remove({ path, newest: item.newest, session: row.name });
  }
  return null;
}

export function collectFinished(
  deps: SweepDeps,
  kind: 'builder' | 'review',
  done: (row: Owner) => boolean,
) {
  const home = deps.paths.root;
  const candidates = owners(home).filter(
    (row) => (kind === 'review' ? row.review : row.issue) && done(row),
  );
  if (!candidates.length || existsSync(join(home, 'scratch-sweep.off'))) return;
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: sharedRoot(deps.paths),
  });
  const listed = runtime.list({ global: true, includeArchived: true });
  for (const candidate of candidates) {
    if (!candidate.sessions.length || candidate.pending) continue;
    for (const id of candidate.sessions) {
      const one = listed.find((item) => item.id === id);
      if (
        one &&
        !one.archivedAt &&
        one.status === 'archived' &&
        runtime.inspect(id).archived === true
      )
        one.archivedAt = deps.now().toISOString();
    }
  }
  let guard: ReturnType<typeof retirementGuard> | undefined;
  for (const candidate of candidates) {
    withLock(join(home, 'session-scratch.lock'), () => {
      const row = owners(home).find((item) => item.name === candidate.name);
      if (!row) return;
      if (
        row.sessions.length !== candidate.sessions.length ||
        row.pending !== candidate.pending
      )
        return;
      if (!retired(row, listed) || row.root !== deps.root) {
        row.waiting =
          row.root !== deps.root
            ? 'scratch root changed'
            : 'archive not confirmed for every session';
        saveOwner(home, row);
        return;
      }
      try {
        guard ??= retirementGuard(deps, (path) => checkoutHold(path, deps.run));
        const keep = guardForHosts(row, deps) || removeScratch(row, guard);
        if (!keep) {
          forgetOwner(home, row);
          return;
        }
        row.waiting = keep;
      } catch {
        row.waiting = 'could not verify or remove folder';
      }
      saveOwner(home, row);
    });
  }
}

export async function collectReviews(deps: SweepDeps) {
  const { readAllReviews } = await import('./review-request.ts');
  const reviews = new Map(
    readAllReviews(deps.paths).map((review) => [review.id, review]),
  );
  collectFinished(deps, 'review', (row) => {
    const review = reviews.get(row.review!);
    return review?.status === 'finished' && !!review.archivedAt;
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
      const { pullsOf } = await import('./task-runner.ts');
      const state = current(paths);
      collectFinished(
        deps,
        'builder',
        (row) =>
          state.subjects['issue:' + row.issue]?.state === 'closed' &&
          row.sessions.every((id) =>
            pullsOf(state, row.role, row.issue!, id).every(
              (pr) => pr.state === 'landed' || pr.state === 'closed',
            ),
          ),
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
  const root = existsSync(join(configured, '.factory-session'))
    ? dirname(configured)
    : configured;
  const result = spawnSync(
    'python3',
    ['-I', join(import.meta.dirname, 'sweep-size.py'), root],
    { input: JSON.stringify([root]), encoding: 'utf8', timeout: 3000 },
  );
  const bytes = Number(result.stdout?.trim());
  const report =
    result.status === 0 && result.stdout.trim() && bytes >= 0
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
