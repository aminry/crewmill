// Scratch trust checks are also used before Vitest stages its example
// checkout. Keep the configured project and its settings out of this import.
import { createHash } from 'node:crypto';
import { legacyScratches } from './legacy-installation.ts';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';

// An 80-bit name fits under the macOS socket budget. Check the full
// identity on reuse, since a digest alone cannot establish ownership.
export const scratchKey = (project: string, kind: string, task: string) =>
  createHash('sha256')
    .update(JSON.stringify([project, kind, task]))
    .digest('base64url')
    .slice(0, 14);
export const reviewName = (id: string) =>
  'review-' + scratchKey('review', 'id', id);
export const SESSION_MARKER = '.factory-session';
export const sessionName = (name: string) =>
  /^(session|review|s)-[a-zA-Z0-9_-]+$/.test(name);
// A marker of the wrong kind still reserves the path. The more restrictive
// markedSession check is required before giving a session access.
export function reservedSession(path: string) {
  return (
    /^(session-|s-[0-9A-Za-z_-]{14}$)/.test(basename(path)) ||
    !!lstatSync(join(path, SESSION_MARKER), { throwIfNoEntry: false })
  );
}
export function markedSession(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (
    !stat?.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    !sessionName(basename(path))
  )
    return false;
  const file = join(path, SESSION_MARKER);
  const marker = lstatSync(file, { throwIfNoEntry: false });
  return (
    !!marker?.isFile() &&
    marker.uid === stat.uid &&
    marker.nlink === 1 &&
    marker.size <= 2048 &&
    validMarker(path, readFileSync(file, 'utf8'))
  );
}

export function validMarker(path: string, content: string) {
  const name = basename(path);
  if (content === name) return true;
  try {
    const row = JSON.parse(content);
    return (
      row?.name === name &&
      typeof row.project === 'string' &&
      !!row.project &&
      typeof row.task === 'string' &&
      !!row.task &&
      (row.kind === 'review'
        ? reviewName(row.task) === name
        : ['issue', 'seat'].includes(row.kind) &&
          name === 's-' + scratchKey(row.project, row.kind, row.task))
    );
  } catch {
    return false;
  }
}

export function installationScratch(path: string) {
  try {
    if (
      isAbsolute(path) &&
      normalize(path) === path &&
      !path.endsWith('/') &&
      markedSession(path)
    )
      return dirname(path);
  } catch {
    // An unreadable child cannot grant access to its parent.
  }
  return path;
}

/** The marker's name; a file of this name and text is what makes a folder a scratch root. */
export const MARKER = '.factory-scratch-root';
const MARKER_NOTICE =
  'The scratch sweep deletes unused folders directly inside this one, and nothing outside it. Remove this file and the sweep refuses to look here.\n';
export const MARKER_TEXT = `Crewmill scratch root.\n${MARKER_NOTICE}`;
const LEGACY_MARKER_SUFFIX = ` factory scratch root.\n${MARKER_NOTICE}`;

function isScratchMarker(text: string): boolean {
  if (text === MARKER_TEXT) return true;
  if (!text.endsWith(LEGACY_MARKER_SUFFIX)) return false;
  // Earlier releases used a project's name. Permit a single printable name
  // and require the rest of the historical marker verbatim.
  const name = text.slice(0, -LEGACY_MARKER_SUFFIX.length);
  return name.trim().length > 0 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(name);
}

/** Folders that are never a scratch root, however they were named. */
export const SHARED = [
  '/',
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
];

export interface RootCheck {
  uid: number;
  home: string;
  /** The factory's own checkout: a root holding it, or inside it, is refused. */
  repo?: string;
  /** Additional checkouts to protect by their paths and real paths. */
  protectedRepos?: readonly string[];
  /** Folders that are never a root; tests name more, the default is `SHARED`. */
  shared?: readonly string[];
}

/**
 * Why a folder cannot be trusted as the scratch root, or null when it can.
 * A folder that does not exist is `missing` (nothing to do yet), not a fault.
 */
export function rootFault(
  root: string,
  { uid, home, repo, protectedRepos, shared = SHARED }: RootCheck,
): 'missing' | string | null {
  if (!isAbsolute(root) || normalize(root) !== root || root.endsWith('/'))
    return 'the scratch root is not a normal absolute path';
  // Judged by its name first: a forbidden folder that does not exist (such as
  // /private/var/tmp on Linux) is refused, never `missing` and so never made.
  const lexical = forbidden(root, { home, repo, protectedRepos, shared });
  if (lexical) return lexical;
  let found;
  try {
    found = lstatSync(root);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'missing'
      : 'the scratch root could not be read';
  }
  if (found.isSymbolicLink()) return 'the scratch root is a link';
  if (!found.isDirectory()) return 'the scratch root is not a folder';
  try {
    if (lstatSync(join(root, SESSION_MARKER), { throwIfNoEntry: false }))
      return 'a session folder cannot be the scratch root';
  } catch {
    return 'cannot check session ownership';
  }
  if (found.uid !== uid) return 'the scratch root is not this user’s';
  if ((found.mode & 0o022) !== 0)
    return 'the scratch root can be written by others';
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    return 'the scratch root could not be read';
  }
  // The same again by real path: a link or a moved folder may lead there.
  for (const path of [real]) {
    const fault = forbidden(path, { home, repo, protectedRepos, shared });
    if (fault) return fault;
  }
  try {
    lstatSync(join(root, '.git'));
    return 'the scratch root holds a git checkout';
  } catch {
    // no .git (a link of that name counts too, so it is looked at with lstat)
  }
  let markerPath = join(root, MARKER);
  try {
    let marker;
    try {
      marker = lstatSync(markerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const legacy = legacyScratches().find(
        (one) => root === join(home, one.root),
      );
      if (!legacy) throw error;
      markerPath = join(root, legacy.marker);
      marker = lstatSync(markerPath);
    }
    if (!marker.isFile() || marker.uid !== uid)
      return 'the scratch root has no marker file of its own';
    if (!isScratchMarker(readFileSync(markerPath, 'utf8')))
      return 'the scratch root’s marker is not the factory’s';
  } catch {
    return 'the scratch root has no marker file';
  }
  return null;
}

/** Whether `path` is `folder` or above it: `folder` lies at or under `path`. */
function within(folder: string, path: string) {
  return folder === path || folder.startsWith(path === '/' ? '/' : `${path}/`);
}

/**
 * A marker never makes these a root: a shared folder, the home folder or any
 * folder above it, or a folder holding or inside this repo. `path` is the name
 * as given, or its real path.
 */
function forbidden(
  path: string,
  {
    home,
    repo,
    protectedRepos = [],
    shared = SHARED,
  }: Pick<RootCheck, 'home' | 'repo' | 'protectedRepos' | 'shared'>,
): string | null {
  const homes = [home, realpathOr(home)];
  const repos = [...(repo ? [repo] : []), ...protectedRepos].flatMap(
    (folder) => [folder, realpathOr(folder)],
  );
  if (shared.includes(path) || homes.some((one) => within(one, path)))
    return 'the scratch root is a shared or home folder';
  if (repos.some((one) => within(one, path) || within(path, one)))
    return 'the scratch root holds or is inside the factory’s checkout';
  return null;
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// A replacement or resumed turn can share the same child. A quiet process
// list alone cannot release it. Index one global history per sweep reading.
export function sessionReservations(
  records: readonly {
    labels?: Record<string, string>;
    archivedAt?: string | null;
  }[],
  now: number,
) {
  const owners = new Map<string, { latest: number; standing: boolean }>();
  for (const one of records) {
    const label = one.labels?.scratch;
    if (!label) continue;
    if (typeof label !== 'string') throw Error('invalid session label');
    const name = label.replace(/^seat:/, '');
    const owner = owners.get(name) ?? { latest: 0, standing: false };
    const at = Date.parse(one.archivedAt ?? '');
    owner.latest = Math.max(owner.latest, Number.isFinite(at) ? at : Infinity);
    owner.standing ||= label.startsWith('seat:');
    owners.set(name, owner);
  }
  return (folder: string, newest: number, archivedReview?: number) => {
    const record = owners.get(folder);
    if (record?.latest === Infinity) return 'reserved for a live session';
    const unknown = !record && !archivedReview;
    const latest = Math.max(newest, record?.latest ?? 0, archivedReview ?? 0);
    const days = unknown || record?.standing ? 7 : 1;
    if (!Number.isFinite(latest) || now - latest < days * 86400000)
      return unknown
        ? 'session history missing, keeping seven quiet days'
        : days === 7
          ? 'standing session used in the last seven days'
          : 'session archived or used in the last 24 h';
  };
}
