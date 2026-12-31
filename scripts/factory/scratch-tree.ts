import { markedSession, SESSION_MARKER } from './scratch-root.ts';
import { indexProblem, MISSING_INDEX } from './checkout-state.ts';
import { lstatSync, readdirSync, type Stats } from 'node:fs';
import { basename, join } from 'node:path';

// Only return diagnostic labels we control. Messages can contain private
// filesystem paths, Git output or parts of the live review table.
export function inspectionError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9_]{1,32}$/.test(code)) return code;
  if (error instanceof Error) {
    if (
      /^review git [a-z-]+ (signal|exit [0-9]+|stderr|encoding)$/.test(
        error.message,
      )
    )
      return error.message;
    if (
      [
        'checkout time exhausted',
        'metadata exceeds copy limit',
        'unsafe git metadata',
        'untrusted scratch root',
        'runner unavailable',
        'runner workspace in use',
        'invalid review store',
      ].includes(error.message)
    )
      return error.message;
    if (error instanceof SyntaxError) return 'invalid JSON';
    if (error instanceof TypeError) return 'type error';
  }
  return 'unknown error';
}

export interface Size {
  own: number;
  linked: Map<string, { blocks: number; links: number; seen: number }>;
}

export const emptySize = (): Size => ({ own: 0, linked: new Map() });

/** The bytes that deleting what was counted gives back. */
export const freed = (size: Size) =>
  [...size.linked.values()].reduce(
    (sum, file) => sum + (file.seen >= file.links ? file.blocks * 512 : 0),
    size.own,
  );

export function merge(into: Size, from: Size) {
  into.own += from.own;
  for (const [key, file] of from.linked) {
    const had = into.linked.get(key);
    if (had) had.seen += file.seen;
    else into.linked.set(key, { ...file });
  }
}

export type Tree =
  | {
      keep: string;
      newest?: number;
      disposableDownloads?: true;
      vanished?: true;
    }
  | { newest: number; size: Size; needsCompletion?: true; loose?: true };

/** Walks a folder without following links; stops at the first reason to keep it. */
export const reviewDownloads = ['tools', '.tools', 'node_modules'];

export function walk(
  deps: { lstat: (path: string) => Stats },
  root: string,
  top: string,
  changedSince: number,
  inspect?: (directory: string) => string | undefined,
  disposableNotes = false,
  until = Infinity,
  projectAge = false,
  review: boolean | 'downloads' | 'dependencies' = false,
  listing?: 'shortlist' | { started: number },
): Tree {
  const size = emptySize();
  let newest = 0;
  // Check the entire declared tree's age before spending checkout or remote quota.
  const deferred: string[] = [];
  const refuseWork = (keep: string) => ({
    keep,
    ...(review === true ? { disposableDownloads: true as const } : {}),
  });
  let checkout = false;
  let loose = false;
  let needsCompletion = false;
  let check = 'root stat';
  const stack = [{ path: top, inside: false, deferredPackage: false }];
  try {
    // The root's, so a volume mounted on the folder itself is seen too.
    const device = deps.lstat(root).dev;
    while (stack.length) {
      if (Date.now() >= until) return { keep: 'folder exceeds time limit' };
      const { path, inside, deferredPackage } = stack.pop()!;
      check = 'entry stat';
      const found = deps.lstat(path);
      if (review && found.uid !== process.getuid?.())
        return { keep: 'another user owns review content' };
      if (found.dev !== device) return { keep: 'holds a mounted volume' };
      if (
        review &&
        !found.isDirectory() &&
        !found.isFile() &&
        // Never descend through a link. Git metadata must itself be readable
        // without following one when we inspect the deferred checkouts.
        !(
          found.isSymbolicLink() &&
          (review === true || review === 'dependencies') &&
          !path.toLowerCase().split('/').includes('.git')
        )
      )
        return refuseWork('link or special file in review');
      if (review === true && found.isSymbolicLink()) needsCompletion = true;
      const changed = Math.max(found.mtimeMs, found.ctimeMs);
      if (!projectAge && changed >= changedSince)
        return { keep: 'changed in the last 24 h' };
      // A finished review's shortlist records directory changes. The
      // removal check must see every file, including ignored packages, and
      // reject any write since the shortlist started.
      if (typeof listing === 'object' && changed >= listing.started)
        return { keep: 'changed during inspection' };
      // Compare only the directories seen in both passes. A package's
      // descendants still pass every check above and below on the final walk.
      // Compare checkout roots in both readings. Only the final walk visits
      // their working trees, checking every timestamp against the start.
      if (!listing || (found.isDirectory() && !deferredPackage && !inside))
        newest = Math.max(newest, changed);
      if (found.isDirectory()) {
        size.own += found.blocks * 512;
        const work = listing && !path.toLowerCase().split('/').includes('.git');
        const shortlist = work && listing === 'shortlist';
        const packages =
          !!work && path !== top && basename(path) === 'node_modules';
        if (packages) {
          // Treat a package directory outside a checkout as loose content
          // in both readings, even if empty. Both require completion.
          if (!inside) loose = true;
          if (shortlist) continue;
        }
        check = 'directory listing';
        const children = shortlist
          ? readdirSync(path, { withFileTypes: true })
          : undefined;
        const entries = children
          ? children.map((entry) => entry.name)
          : readdirSync(path);
        const download =
          review === 'downloads' ||
          review === 'dependencies' ||
          (review &&
            reviewDownloads.some(
              (name) =>
                path === join(top, name) ||
                path.startsWith(join(top, name) + '/'),
            ));

        // Older two-pass listings may discard only the original known notes.
        const tracked = inside || entries.includes('.git');
        if (review === true && !tracked && path !== top && !download)
          needsCompletion = true;
        for (const [index, name] of entries.entries()) {
          if (Date.now() >= until) return { keep: 'folder exceeds time limit' };
          if (name.toLowerCase() === '.git') {
            checkout = true;
            if (download) return refuseWork('unexpected checkout location');
            if (!inspect) return { keep: 'holds a git checkout' };
            // Reject an invalid index before walking the objects. Only
            // probe through a real directory, never through a .git link.
            if (
              review === true &&
              listing === 'shortlist' &&
              children?.[index]?.isDirectory()
            ) {
              check = 'checkout index stat';
              const metadata = join(path, name);
              if (
                lstatSync(join(metadata, 'objects'), {
                  throwIfNoEntry: false,
                })?.isDirectory()
              ) {
                const problem = indexProblem(metadata);
                if (problem && problem !== MISSING_INDEX)
                  return { keep: problem };
              }
            }
            if (projectAge) {
              if (deferred.length >= 32)
                return { keep: 'folder exceeds checkout budget' };
              deferred.push(path);
            } else {
              const keep = inspect(path);
              if (keep) return { keep };
            }
          }
          // Defer the checkout contents, including hidden checkouts. A
          // nested clone found on the full walk makes the evidence differ.
          if (shortlist && tracked && name.toLowerCase() !== '.git') continue;
          // A bare store has no checkout whose files and refs we can prove.
          if (
            name === 'HEAD' &&
            basename(path) !== '.git' &&
            lstatSync(join(path, 'objects'), {
              throwIfNoEntry: false,
            })?.isDirectory()
          )
            return { keep: 'possible bare repository' };
          // Retain loose-note evidence in the listing even when deferring
          // file metadata until the final inspection.
          if (children?.[index]?.isFile() && name.toLowerCase() !== '.git') {
            if (!tracked) loose = true;
            continue;
          }
          if (
            review === true &&
            !tracked &&
            path === top &&
            !/^(?:review|notes?|verdict)(?:\.(?:md|txt|json))?$/.test(name) &&
            !deps.lstat(join(path, name)).isDirectory()
          )
            needsCompletion = true;
          stack.push({
            path: join(path, name),
            inside: tracked,
            deferredPackage: deferredPackage || packages,
          });
        }
      } else {
        // The ownership marker counts toward size and age, but is not user work.
        if (
          !inside &&
          !(
            path === join(top, SESSION_MARKER) &&
            found.isFile() &&
            markedSession(top)
          )
        )
          loose = true;
        if (found.nlink < 2) size.own += found.blocks * 512;
        else {
          const key = `${found.dev}:${found.ino}`;
          const file = size.linked.get(key);
          if (file) file.seen += 1;
          else
            size.linked.set(key, {
              blocks: found.blocks,
              links: found.nlink,
              seen: 1,
            });
        }
      }
    }
    // A longer age can disqualify an unchanged listing without indicating reuse.
    // Only a completed traversal can prove its newest timestamp still matches.
    if (projectAge && newest >= changedSince)
      return { keep: 'changed within project minimum age', newest };
    if (inspect)
      for (const dir of deferred) {
        if (Date.now() >= until) return { keep: 'folder exceeds time limit' };
        check = 'checkout';
        const keep = inspect(dir);
        if (keep)
          return Date.now() >= until
            ? { keep: 'folder exceeds time limit' }
            : refuseWork(keep);
      }
  } catch (error) {
    if (!review) return { keep: 'something in it could not be read' };
    const code = inspectionError(error);
    return {
      keep: check + ' failed: ' + code,
      ...(listing && code === 'ENOENT' ? { vanished: true as const } : {}),
    };
  }
  if (
    review &&
    [...size.linked.values()].some((file) => file.seen !== file.links)
  )
    return refuseWork('review file linked outside its folder');
  if (checkout && loose && !disposableNotes)
    return { keep: 'files outside a checkout' };
  return {
    newest,
    size,
    ...(needsCompletion ? { needsCompletion: true as const } : {}),
    ...(checkout && loose ? { loose: true } : {}),
  };
}

/** Whether `text` names the folder, not a longer name that starts like it. */
export const names = (text: string, name: string) =>
  new RegExp(
    `(?<![A-Za-z0-9_.-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
  ).test(text);
