import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  type Stats,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { missingHandover, writePrivate } from './seat-state.ts';
import { MISSING_INDEX } from './checkout-state.ts';
import { inspectionError } from './scratch-tree.ts';
import { finishedReview } from './sweep-reviews.ts';
import {
  folderForms,
  hasReviewDownloads,
  inspectFolders,
  occupies,
  pruneReviewDownloads,
  type FolderReading,
} from './runner-folders.ts';
import { REVIEW_FOLDER } from './runtime/runtime.ts';
import { reservedSession, rootFault, type RootCheck } from './scratch-root.ts';
import { CHECKOUTS_PER_TICK, CommitProof } from './sweep-checkout.ts';
import type { Runner } from './runner.ts';
import type { ReviewRequest } from './review-request.ts';
import type { AgentRuntime } from './runtime/runtime.ts';

// A newly unreadable store during pruning or removal can conceal a conflict.
// Abort this batch without advancing the cursor on stale evidence.
export class ReviewStoreChanged extends Error {}

// Local retirement runs outside the dispatch lock. Leave the shared runner
// queue and the cheap shortlist on their original eight-second slices.

interface Cleanup {
  home: string;
  check: RootCheck;
  authorize: (name: string, host?: string) => boolean;
  root: string;
  run: Runner;
  out: (line: string) => void;
  active: string[];
  reviewHost?: AgentRuntime['reviewHost'];
  cwd?: string;
  repositories: ReadonlySet<string>;
  uid?: number;
  lstat?: (path: string) => Stats;
  expiredLimit?: (name: string) => { days: number; cutoff: number } | undefined;
  busy?: (name: string) => string | undefined;
}

// Queue all tips together. A tracking ref in the reviewer's own clone
// cannot by itself prove a push. Remove confirmed removable folders before
// spending time on download pruning for kept folders.
function release(
  deps: Cleanup,
  entries: FolderReading[],
  ready: (name: string) => boolean,
  remove: (entry: FolderReading) => void,
  prune: (path: string) => void,
  deadline = Infinity,
) {
  const proof = new CommitProof(
    deps.run,
    join(deps.home, 'scratch-sweep-commits.json'),
  );
  const downloads = (path: string) => {
    try {
      if (
        Date.now() < deadline &&
        ready(basename(path)) &&
        !existsSync(join(deps.home, 'scratch-sweep.off'))
      )
        prune(path);
    } catch (error) {
      if (error instanceof ReviewStoreChanged) throw error;
      deps.out('kept downloads for ' + basename(path) + ': unavailable');
    }
  };
  const pruneQueue: string[] = [];
  const candidates = entries.filter((item) => {
    const name = basename(item.path);
    if (!REVIEW_FOLDER.test(name) || !ready(name)) return false;
    if (item.keep || item.reserved) {
      deps.out('kept ' + name + ': ' + (item.keep ?? 'reserved'));
      // Only evidence from a completed review inspection permits partial cleanup.
      if (!item.reserved && item.disposableDownloads)
        pruneQueue.push(item.path);
      return false;
    }
    if (
      item.clones?.some(
        (clone) => !deps.repositories.has(clone.repository.toLowerCase()),
      )
    ) {
      deps.out('kept ' + name + ': unknown checkout repository');
      pruneQueue.push(item.path);
      return false;
    }
    return true;
  });
  if (Date.now() >= deadline && candidates.length) return candidates[0]!.path;
  proof.resolveReviews(candidates, deadline);
  for (const item of candidates) {
    if (Date.now() >= deadline) return item.path;
    const name = basename(item.path);
    if (
      item.clones?.some((clone) =>
        clone.commits.some((oid) => !proof.check(clone.repository, oid)),
      )
    ) {
      pruneQueue.push(item.path);
      deps.out('kept ' + name + ': unconfirmed commit');
      continue;
    }
    try {
      if (!ready(name)) continue;
      remove(item);
      deps.out('removed finished ' + name);
    } catch (error) {
      if (error instanceof ReviewStoreChanged) throw error;
      if (Date.now() >= deadline) {
        deps.out('deferred ' + name + ': review time budget exhausted');
        return item.path;
      }
      const cause = inspectionError(error);
      deps.out(
        'kept ' +
          name +
          ': changed or in use' +
          (cause === 'unknown error' ? '' : ' (' + cause + ')'),
      );
    }
  }
  for (const path of pruneQueue) {
    if (Date.now() >= deadline) break;
    downloads(path);
  }
}

function pruneLocalReview(
  deps: Cleanup,
  path: string,
  hourly: boolean,
  deadline: number,
) {
  const { root, home, active, run } = deps;
  const safe = () =>
    !rootFault(root, deps.check) &&
    !existsSync(join(home, 'scratch-sweep.off'));
  const allowed = (folder: string) =>
    safe() && deps.authorize(basename(folder)) && safe();
  if (!safe()) throw Error('untrusted scratch root');
  if (!hasReviewDownloads(path, home, root, deadline)) return;
  // A partial listing cannot grant permission to prune downloads.
  if (hourly) {
    const full = inspectFolders(
      home,
      active,
      run,
      [path],
      root,
      deps.cwd,
      undefined,
      deadline,
    ).scratch[0];
    if (!full || full.reserved || (full.keep && !full.disposableDownloads))
      return;
  }
  pruneReviewDownloads(
    home,
    active,
    run,
    path,
    root,
    deps.cwd,
    () => allowed(path),
    deadline,
  );
}

function cleanLocalReviews(
  deps: Cleanup,
  paths: string[],
  ready: (name: string) => boolean,
  hourly = false,
  deadline = Infinity,
  prunable?: string[],
) {
  const { root, home, active, run } = deps;
  const safe = () =>
    !rootFault(root, deps.check) &&
    !existsSync(join(home, 'scratch-sweep.off'));
  const allowed = (path: string) =>
    safe() && deps.authorize(basename(path)) && safe();
  if (!paths.length) return;
  if (
    paths.some(
      (path) =>
        dirname(path) !== root ||
        path !== join(root, basename(path)) ||
        !REVIEW_FOLDER.test(basename(path)),
    )
  )
    throw Error('invalid review path');
  if (!safe()) throw Error('untrusted scratch root');
  const inspect = (
    paths: string[],
    listing?: 'shortlist' | { started: number },
  ) =>
    inspectFolders(
      home,
      active,
      run,
      paths,
      root,
      deps.cwd,
      listing,
      listing === 'shortlist' ? undefined : deadline,
    ).scratch;
  const started = Date.now();
  const reached = inspect(paths, hourly ? 'shortlist' : undefined);
  if (hourly) {
    const missing = reached.filter(
      (item) => item.keep === MISSING_INDEX,
    ).length;
    deps.out(`review folders kept for ${MISSING_INDEX}: ${missing}`);
  }
  if (reached.length < paths.length)
    deps.out(
      `scratch listing time exhausted: ${paths.length - reached.length} review folders not reached`,
    );
  const deferred = release(
    deps,
    reached,
    ready,
    (item) => {
      if (!safe()) throw Error('scratch root changed');
      const again = inspect([item.path], hourly ? { started } : undefined)[0];
      if (again?.keep) {
        deps.out('recheck kept ' + basename(item.path) + ': ' + again.keep);
        throw Error('scratch changed');
      }
      if ((again?.clones?.length ?? 0) > (item.clones?.length ?? 0)) {
        deps.out(
          'recheck kept ' +
            basename(item.path) +
            ': additional checkout found during full inspection',
        );
        throw Error('scratch changed');
      }
      if (!again || JSON.stringify(again) !== JSON.stringify(item))
        throw Error('scratch changed');
      if (!safe() || dirname(realpathSync(item.path)) !== realpathSync(root))
        throw Error('changed scratch path');
      if (!allowed(item.path)) throw Error('ownership changed');
      rmSync(item.path, { recursive: true });
    },
    (path) => {
      if (prunable) {
        prunable.push(path);
        return;
      }
      pruneLocalReview(deps, path, hourly, deadline);
    },
    deadline,
  );
  if (deferred)
    return reached[reached.findIndex((item) => item.path === deferred) - 1]
      ?.path;
  return reached.at(-1)?.path;
}

export function retiredFolder(
  deps: Cleanup,
  row: ReviewRequest,
  deadline = Infinity,
) {
  const name = 'review-' + row.id;
  if (!REVIEW_FOLDER.test(name) || !finishedReview(row, row.host)) return;
  let check = 'local authorization';
  try {
    const ready = (folder: string) => folder === name;
    if (row.host) {
      check = 'runner lookup';
      const host = deps.reviewHost?.(row.host);
      if (!host?.scratch) throw Error('runner unavailable');
      const path = join(host.scratch, name);
      const idle = () =>
        !existsSync(join(deps.home, 'scratch-sweep.off')) &&
        deps.authorize(name, row.host);
      if (!idle()) throw Error('runner workspace in use');
      check = 'runner listing';
      const entries = host
        .scratchEntries(deps.out, name)
        .scratch.filter((one) => one.path === path);
      release(
        deps,
        entries,
        ready,
        (item) => {
          if (!idle()) throw Error('runner folder claimed');
          host.remove(item);
        },
        (path) => {
          if (!idle()) throw Error('runner folder claimed');
          host.remove({ path, newest: 0, downloadsOnly: true });
        },
        deadline,
      );
    } else {
      const path = join(deps.root, name);
      if (existsSync(path) && deps.authorize(name)) {
        check = 'local inspection';
        cleanLocalReviews(deps, [path], ready, false, deadline);
      }
    }
  } catch (error) {
    deps.out(
      'kept ' +
        name +
        ': review inspection unavailable: ' +
        check +
        ': ' +
        (error instanceof Error && error.message === missingHandover
          ? missingHandover
          : inspectionError(error)),
    );
  }
}

function hasEmbeddedParent(rawPath: string) {
  const parts = rawPath.split('/');
  let sawNamed = isAbsolute(rawPath);
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (sawNamed) return true;
    } else {
      sawNamed = true;
    }
  }
  return false;
}

function resolveInsideFolder(
  reviewRoot: string,
  realReviewRoot: string,
  dev: number,
  uid: number | undefined,
  lstat: (path: string) => Stats,
  baseDir: string,
  rawTarget: string,
  allowMissing = false,
): { path: string; stat?: Stats } | undefined {
  if (
    !rawTarget ||
    rawTarget.includes('\0') ||
    rawTarget.includes('\n') ||
    rawTarget.includes('\r') ||
    hasEmbeddedParent(rawTarget)
  )
    return;
  const lexical = isAbsolute(rawTarget)
    ? resolve(rawTarget)
    : resolve(baseDir, rawTarget);
  try {
    const realTarget = realpathSync(lexical);
    if (!realTarget.startsWith(realReviewRoot + '/')) return;
    const rel = relative(realReviewRoot, realTarget);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
    const expectedLexical = join(reviewRoot, rel);
    const expectedReal = join(realReviewRoot, rel);
    if (lexical !== expectedLexical && lexical !== expectedReal) return;
    const segments = rel.split('/');
    let cursor = reviewRoot;
    let finalStat: Stats | undefined;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (!seg || seg === '.' || seg === '..') return;
      const parent = cursor;
      cursor = join(parent, seg);
      const info = lstat(cursor);
      if (
        info.dev !== dev ||
        (uid !== undefined && info.uid !== uid) ||
        info.isSymbolicLink()
      )
        return;
      if (i < segments.length - 1) {
        if (!info.isDirectory()) return;
      } else {
        if (!readdirSync(parent).includes(seg)) return;
        finalStat = info;
      }
    }
    if (!finalStat || realpathSync(cursor) !== realTarget) return;
    return { path: cursor, stat: finalStat };
  } catch (error) {
    if (
      !allowMissing ||
      (error as NodeJS.ErrnoException | null)?.code !== 'ENOENT'
    )
      return;
    // A pruned internal worktree leaves a stale gitdir inside this review.
    // Accept a missing target only when its lexical path stays inside the
    // folder without crossing a symlink on any existing prefix.
    const prefix = lexical.startsWith(realReviewRoot + '/')
      ? realReviewRoot
      : lexical.startsWith(reviewRoot + '/')
        ? reviewRoot
        : undefined;
    if (!prefix) return;
    const rel = relative(prefix, lexical);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
    let cursor = reviewRoot;
    for (const seg of rel.split('/')) {
      if (!seg || seg === '.' || seg === '..') return;
      cursor = join(cursor, seg);
      try {
        const info = lstat(cursor);
        if (
          info.dev !== dev ||
          (uid !== undefined && info.uid !== uid) ||
          info.isSymbolicLink()
        )
          return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT')
          return { path: cursor };
        return;
      }
    }
    return;
  }
}

function readGitPointer(
  file: string,
  stat: Stats,
  dev: number,
  uid: number | undefined,
  requirePrefix: boolean,
): { target?: string; error?: string } {
  if (
    !stat.isFile() ||
    stat.dev !== dev ||
    (uid !== undefined && stat.uid !== uid)
  )
    return { error: 'worktree registration unreadable' };
  if (stat.size > 4096) {
    if (!requirePrefix) return { error: 'worktree registration unreadable' };
    try {
      const fd = openSync(file, 'r');
      try {
        const head = Buffer.alloc(16);
        const count = readSync(fd, head, 0, head.length, 0);
        if (head.toString('utf8', 0, count).startsWith('gitdir:'))
          return { error: 'worktree registration unreadable' };
        return {};
      } finally {
        closeSync(fd);
      }
    } catch {
      return { error: 'worktree registration unreadable' };
    }
  }
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return { error: 'worktree registration unreadable' };
  }
  if (requirePrefix) {
    if (!raw.startsWith('gitdir:')) return {};
    const text = raw
      .slice('gitdir:'.length)
      .replace(/\r?\n$/, '')
      .trim();
    if (
      !text ||
      text.includes('\0') ||
      text.includes('\n') ||
      text.includes('\r')
    )
      return { error: 'worktree registration unreadable' };
    return { target: text };
  }
  if (raw.includes('\0') || raw.includes('\r'))
    return { error: 'worktree registration unreadable' };
  const text = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  if (!text || text.includes('\n'))
    return { error: 'worktree registration unreadable' };
  return { target: text };
}

function checkWorktreesDir(
  worktreesDir: string,
  reviewRoot: string,
  realReviewRoot: string,
  dev: number,
  uid: number | undefined,
  lstat: (path: string) => Stats,
  deadline: number,
): string | undefined {
  let wtRootStat: Stats;
  try {
    wtRootStat = lstat(worktreesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return;
    return 'worktree registration unreadable';
  }
  if (
    !wtRootStat.isDirectory() ||
    wtRootStat.dev !== dev ||
    (uid !== undefined && wtRootStat.uid !== uid)
  )
    return 'worktree registration unreadable';
  let entries: string[];
  try {
    entries = readdirSync(worktreesDir);
  } catch {
    return 'worktree registration unreadable';
  }
  for (const name of entries) {
    if (Date.now() >= deadline) return 'folder exceeds time limit';
    const wtAdmin = join(worktreesDir, name);
    let wtStat: Stats;
    try {
      wtStat = lstat(wtAdmin);
    } catch {
      return 'worktree registration unreadable';
    }
    if (
      wtStat.dev !== dev ||
      (uid !== undefined && wtStat.uid !== uid) ||
      wtStat.isSymbolicLink()
    )
      return 'worktree registration unreadable';
    if (!wtStat.isDirectory()) continue;
    const gitdirFile = join(wtAdmin, 'gitdir');
    let gitdirStat: Stats;
    try {
      gitdirStat = lstat(gitdirFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') continue;
      return 'worktree registration unreadable';
    }
    const pointer = readGitPointer(gitdirFile, gitdirStat, dev, uid, false);
    if (pointer.error) return pointer.error;
    if (
      pointer.target &&
      !resolveInsideFolder(
        reviewRoot,
        realReviewRoot,
        dev,
        uid,
        lstat,
        wtAdmin,
        pointer.target,
        true,
      )
    ) {
      if (hasEmbeddedParent(pointer.target))
        return 'worktree registration unreadable';
      try {
        lstat(join(wtAdmin, 'locked'));
        return 'worktree registered outside folder';
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT')
          return 'worktree registered outside folder';
      }
      let external: string;
      try {
        external = isAbsolute(pointer.target)
          ? resolve(pointer.target)
          : resolve(realpathSync(wtAdmin), pointer.target);
      } catch {
        return 'worktree registration unreadable';
      }
      try {
        lstat(external);
        return 'worktree registered outside folder';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR')
          return 'worktree registered outside folder';
      }
    }
  }
}

type ExpiredCheck =
  { newest: number } | { keep: string; recent?: true; vanished?: true };

// Lightweight guard walk for finished review folders past the retention limit.
// Skips content checks (commits, dirty files, stash, unknown origins, bare
// repos, lock files, unreadable checkouts) while keeping every non-content
// guard: valid direct child (not a link), owner, single filesystem, age, no
// session reservation, and no worktree registered from an external repository.
function inspectExpiredReview(
  path: string,
  root: string,
  uid: number | undefined,
  lstat: (path: string) => Stats,
  cutoff: number,
  deadline: number,
): ExpiredCheck {
  const name = basename(path);
  if (
    dirname(path) !== root ||
    path !== join(root, name) ||
    !REVIEW_FOLDER.test(name)
  )
    return { keep: 'unsafe scratch path' };
  let rootDev: number;
  let realRoot: string;
  let realTop: string;
  try {
    rootDev = lstat(root).dev;
    realRoot = realpathSync(root);
    const top = lstat(path);
    if (!top.isDirectory()) return { keep: 'unsafe scratch path' };
    if (uid !== undefined && top.uid !== uid)
      return { keep: 'another user owns it' };
    if (top.dev !== rootDev) return { keep: 'holds a mounted volume' };
    realTop = realpathSync(path);
    if (dirname(realTop) !== realRoot) return { keep: 'unsafe scratch path' };
    if (reservedSession(path)) return { keep: 'reserved for a session' };
  } catch (error) {
    const code = inspectionError(error);
    return {
      keep: 'folder stat failed: ' + code,
      ...(code === 'ENOENT' ? { vanished: true as const } : {}),
    };
  }

  let newest = 0;
  const stack = [path];
  try {
    while (stack.length) {
      if (Date.now() >= deadline) return { keep: 'folder exceeds time limit' };
      const current = stack.pop()!;
      const stat = lstat(current);
      if (uid !== undefined && stat.uid !== uid)
        return {
          keep:
            current === path
              ? 'another user owns it'
              : 'another user owns review content',
        };
      if (stat.dev !== rootDev) return { keep: 'holds a mounted volume' };
      const changed = Math.max(stat.mtimeMs, stat.ctimeMs);
      if (changed >= cutoff)
        return { keep: 'changed within retention limit', recent: true };
      newest = Math.max(newest, changed);

      if (current !== path && basename(current).toLowerCase() === '.git') {
        if (stat.isFile()) {
          const pointer = readGitPointer(current, stat, rootDev, uid, true);
          if (pointer.error) return { keep: pointer.error };
          if (pointer.target) {
            const target = resolveInsideFolder(
              path,
              realTop,
              rootDev,
              uid,
              lstat,
              dirname(current),
              pointer.target,
              true,
            );
            if (!target)
              return { keep: 'worktree registered from external repository' };
            if (target.stat) {
              if (!target.stat.isDirectory())
                return { keep: 'worktree registered from external repository' };
              const commonFile = join(target.path, 'commondir');
              let commonStat: Stats | undefined;
              try {
                commonStat = lstat(commonFile);
              } catch (error) {
                if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT')
                  return { keep: 'worktree registration unreadable' };
              }
              if (commonStat) {
                const common = readGitPointer(
                  commonFile,
                  commonStat,
                  rootDev,
                  uid,
                  false,
                );
                if (common.error) return { keep: common.error };
                const commonTarget = common.target
                  ? resolveInsideFolder(
                      path,
                      realTop,
                      rootDev,
                      uid,
                      lstat,
                      target.path,
                      common.target,
                      true,
                    )
                  : undefined;
                if (
                  !commonTarget ||
                  (commonTarget.stat && !commonTarget.stat.isDirectory())
                )
                  return {
                    keep: 'worktree registered from external repository',
                  };
              }
            }
          }
        } else if (stat.isDirectory()) {
          const commonFile = join(current, 'commondir');
          let commonStat: Stats | undefined;
          try {
            commonStat = lstat(commonFile);
          } catch (error) {
            if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT')
              return { keep: 'worktree registration unreadable' };
          }
          if (commonStat) {
            const common = readGitPointer(
              commonFile,
              commonStat,
              rootDev,
              uid,
              false,
            );
            if (common.error) return { keep: common.error };
            if (
              !common.target ||
              !resolveInsideFolder(
                path,
                realTop,
                rootDev,
                uid,
                lstat,
                current,
                common.target,
              )?.stat?.isDirectory()
            )
              return { keep: 'worktree registered from external repository' };
          }
          const wtProblem = checkWorktreesDir(
            join(current, 'worktrees'),
            path,
            realTop,
            rootDev,
            uid,
            lstat,
            deadline,
          );
          if (wtProblem) return { keep: wtProblem };
        }
      }

      if (stat.isDirectory()) {
        const entries = readdirSync(current);
        if (
          basename(current).toLowerCase() !== '.git' &&
          entries.includes('HEAD') &&
          entries.includes('objects') &&
          entries.includes('worktrees')
        ) {
          const wtProblem = checkWorktreesDir(
            join(current, 'worktrees'),
            path,
            realTop,
            rootDev,
            uid,
            lstat,
            deadline,
          );
          if (wtProblem) return { keep: wtProblem };
        }
        for (const entry of entries) stack.push(join(current, entry));
      }
    }
  } catch (error) {
    const code = inspectionError(error);
    return {
      keep: 'entry inspection failed: ' + code,
      ...(code === 'ENOENT' ? { vanished: true as const } : {}),
    };
  }
  return { newest };
}

function occupiedByActive(home: string, active: string[], path: string) {
  if (!active.length) return false;
  const roots = folderForms(path);
  return active.some(
    (one) =>
      one === home ||
      roots.some((root) => occupies(one, root)) ||
      folderForms(one).some((form) =>
        roots.some((root) => occupies(form, root)),
      ),
  );
}

// Cap download pruning to a bounded share of the hourly pass budget so kept
// folders cannot starve rotation progress across removable reviews.
const PRUNE_BUDGET_SHARE = 6;

// An independent hourly slice keeps going even between daily scratch listings.
// Rotate past expensive or permanently dirty checkouts.
export function drainReviews(
  deps: Cleanup,
  ready: (name: string) => boolean,
  budgetMs: number,
) {
  const paths = readdirSync(deps.root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => REVIEW_FOLDER.test(name) && ready(name))
    .sort();
  if (!paths.length) {
    deps.out(`review folders kept for ${MISSING_INDEX}: 0`);
    return;
  }
  const deadline = Date.now() + budgetMs;
  const safe = () =>
    !rootFault(deps.root, deps.check) &&
    !existsSync(join(deps.home, 'scratch-sweep.off'));
  const uid = deps.uid ?? process.getuid?.();
  const lstat = deps.lstat ?? lstatSync;

  const expired: { name: string; days: number; cutoff: number }[] = [];
  const ordinary: string[] = [];
  for (const name of paths) {
    const limit = deps.expiredLimit?.(name);
    if (limit) expired.push({ name, ...limit });
    else ordinary.push(name);
  }

  try {
    // Judge finished review folders past their retention limit before the
    // slower content checks so they cost little of the pass.
    for (const { name, days, cutoff } of expired) {
      if (Date.now() >= deadline || !safe()) break;
      const path = join(deps.root, name);
      if (occupiedByActive(deps.home, deps.active, path)) {
        deps.out('kept ' + name + ': active session directory');
        continue;
      }
      const busyReason = deps.busy?.(name);
      if (busyReason) {
        deps.out('kept ' + name + ': ' + busyReason);
        continue;
      }
      let first = inspectExpiredReview(
        path,
        deps.root,
        uid,
        lstat,
        cutoff,
        deadline,
      );
      if ('vanished' in first && first.vanished && Date.now() < deadline)
        first = inspectExpiredReview(
          path,
          deps.root,
          uid,
          lstat,
          cutoff,
          deadline,
        );
      if ('keep' in first) {
        if (first.recent) ordinary.push(name);
        else deps.out('kept ' + name + ': ' + first.keep);
        continue;
      }
      if (!safe()) break;
      if (!ready(name)) continue;
      const again = inspectExpiredReview(
        path,
        deps.root,
        uid,
        lstat,
        cutoff,
        deadline,
      );
      if ('keep' in again) {
        if (again.recent) ordinary.push(name);
        else deps.out('kept ' + name + ': ' + again.keep);
        continue;
      }
      if (again.newest !== first.newest) {
        deps.out('kept ' + name + ': changed during inspection');
        continue;
      }
      try {
        if (
          !safe() ||
          dirname(realpathSync(path)) !== realpathSync(deps.root)
        ) {
          deps.out('kept ' + name + ': changed scratch path');
          continue;
        }
      } catch (error) {
        const cause = inspectionError(error);
        deps.out(
          'kept ' +
            name +
            ': changed scratch path' +
            (cause === 'unknown error' ? '' : ' (' + cause + ')'),
        );
        continue;
      }
      if (!(safe() && deps.authorize(name) && safe())) continue;
      try {
        const finalRootDev = lstat(deps.root).dev;
        const finalStat = lstat(path);
        if (
          !safe() ||
          !finalStat.isDirectory() ||
          (uid !== undefined && finalStat.uid !== uid) ||
          finalStat.dev !== finalRootDev ||
          dirname(realpathSync(path)) !== realpathSync(deps.root)
        ) {
          deps.out('kept ' + name + ': changed scratch path');
          continue;
        }
        rmSync(path, { recursive: true });
        deps.out(`removed finished ${name}: past the ${days}-day limit`);
      } catch (error) {
        const cause = inspectionError(error);
        deps.out(
          'kept ' +
            name +
            ': changed or in use' +
            (cause === 'unknown error' ? '' : ' (' + cause + ')'),
        );
      }
    }
  } catch (error) {
    if (!(error instanceof ReviewStoreChanged)) throw error;
    deps.out(
      'review store unavailable: stopping before the next removal, cursor retained',
    );
    return;
  }

  if (!ordinary.length) {
    deps.out(`review folders kept for ${MISSING_INDEX}: 0`);
    return;
  }
  ordinary.sort();
  const pruneBudget = Math.floor(budgetMs / PRUNE_BUDGET_SHARE);
  const file = join(deps.home, 'scratch-review-cursor');
  let cursor = '';
  try {
    cursor = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const start = Math.max(
    0,
    ordinary.findIndex((name) => name > cursor),
  );
  const rotation = ordinary.slice(start).concat(ordinary.slice(0, start));
  const prunable: string[] = [];
  let offset = 0;
  try {
    // Once at least one kept folder is prunable, reserve the prune share at
    // the end of the pass so a large backlog cannot starve download pruning.
    const rotationDeadline = () =>
      prunable.length ? deadline - pruneBudget : deadline;
    while (offset < rotation.length && Date.now() < rotationDeadline()) {
      if (existsSync(join(deps.home, 'scratch-sweep.off'))) break;
      const batch = rotation.slice(offset, offset + 4 * CHECKOUTS_PER_TICK);
      const last = cleanLocalReviews(
        deps,
        batch.map((name) => join(deps.root, name)),
        ready,
        true,
        rotationDeadline(),
        prunable,
      );
      if (!last) break;
      const name = basename(last);
      writePrivate(file, name);
      offset += batch.indexOf(name) + 1;
    }
    if (
      prunable.length &&
      Date.now() < deadline &&
      !existsSync(join(deps.home, 'scratch-sweep.off'))
    ) {
      const pruneDeadline = Math.min(deadline, Date.now() + pruneBudget);
      const pruneFile = join(deps.home, 'scratch-review-prune-cursor');
      let pruneCursor = '';
      try {
        pruneCursor = readFileSync(pruneFile, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const unique = [...new Set(prunable)].sort((a, b) =>
        basename(a) < basename(b) ? -1 : basename(a) > basename(b) ? 1 : 0,
      );
      const pruneStart = Math.max(
        0,
        unique.findIndex((path) => basename(path) > pruneCursor),
      );
      const queue = unique
        .slice(pruneStart)
        .concat(unique.slice(0, pruneStart));
      for (const [index, path] of queue.entries()) {
        if (
          Date.now() >= pruneDeadline ||
          existsSync(join(deps.home, 'scratch-sweep.off'))
        )
          break;
        const name = basename(path);
        try {
          if (!ready(name)) continue;
          pruneLocalReview(deps, path, true, pruneDeadline);
        } catch (error) {
          if (error instanceof ReviewStoreChanged) throw error;
          deps.out('kept downloads for ' + name + ': unavailable');
        }
        if (Date.now() < pruneDeadline || index === 0)
          writePrivate(pruneFile, name);
      }
    }
  } catch (error) {
    if (!(error instanceof ReviewStoreChanged)) throw error;
    deps.out(
      'review store unavailable: stopping before the next removal, cursor retained',
    );
    return;
  }
  deps.out(
    `hourly review rotation: ${offset} of ${ordinary.length} folders advanced`,
  );
}
