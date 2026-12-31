import {
  readFileSync,
  existsSync,
  rmSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { missingHandover, writePrivate } from './seat-state.ts';
import { MISSING_INDEX } from './checkout-state.ts';
import { inspectionError } from './scratch-tree.ts';
import { finishedReview } from './sweep-reviews.ts';
import {
  hasReviewDownloads,
  inspectFolders,
  pruneReviewDownloads,
  type FolderReading,
} from './runner-folders.ts';
import { REVIEW_FOLDER } from './runtime/runtime.ts';
import { rootFault, type RootCheck } from './scratch-root.ts';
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
}

// Queue all tips together. A tracking ref in the reviewer's own clone
// cannot by itself prove a push.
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
  const candidates = entries.filter((item) => {
    const name = basename(item.path);
    if (!REVIEW_FOLDER.test(name) || !ready(name)) return false;
    if (item.keep || item.reserved) {
      deps.out('kept ' + name + ': ' + (item.keep ?? 'reserved'));
      // Only evidence from a completed review inspection permits partial cleanup.
      if (!item.reserved && item.disposableDownloads) downloads(item.path);
      return false;
    }
    if (
      item.clones?.some(
        (clone) => !deps.repositories.has(clone.repository.toLowerCase()),
      )
    ) {
      deps.out('kept ' + name + ': unknown checkout repository');
      downloads(item.path);
      return false;
    }
    return true;
  });
  if (Date.now() >= deadline && candidates.length) return candidates[0]!.path;
  proof.resolveReviews(candidates);
  for (const item of candidates) {
    if (Date.now() >= deadline) return item.path;
    const name = basename(item.path);
    if (
      item.clones?.some((clone) =>
        clone.commits.some((oid) => !proof.check(clone.repository, oid)),
      )
    ) {
      downloads(item.path);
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
}

function cleanLocalReviews(
  deps: Cleanup,
  paths: string[],
  ready: (name: string) => boolean,
  hourly = false,
  deadline = Infinity,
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
      // A partial listing cannot grant permission to prune downloads.
      if (hourly) {
        if (!hasReviewDownloads(path)) return;
        const full = inspect([path])[0];
        if (!full || full.reserved || (full.keep && !full.disposableDownloads))
          return;
      }
      if (allowed(path))
        pruneReviewDownloads(home, active, run, path, root, deps.cwd, () =>
          allowed(path),
        );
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
  const file = join(deps.home, 'scratch-review-cursor');
  let cursor = '';
  try {
    cursor = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const start = Math.max(
    0,
    paths.findIndex((name) => name > cursor),
  );
  const rotation = paths.slice(start).concat(paths.slice(0, start));
  let offset = 0;
  try {
    while (offset < rotation.length && Date.now() < deadline) {
      if (existsSync(join(deps.home, 'scratch-sweep.off'))) break;
      const batch = rotation.slice(offset, offset + 4 * CHECKOUTS_PER_TICK);
      const last = cleanLocalReviews(
        deps,
        batch.map((name) => join(deps.root, name)),
        ready,
        true,
        deadline,
      );
      if (!last) break;
      const name = basename(last);
      writePrivate(file, name);
      offset += batch.indexOf(name) + 1;
    }
  } catch (error) {
    if (!(error instanceof ReviewStoreChanged)) throw error;
    deps.out(
      'review store unavailable: stopping before the next removal, cursor retained',
    );
    return;
  }
  deps.out(
    `hourly review rotation: ${offset} of ${paths.length} folders advanced`,
  );
}
