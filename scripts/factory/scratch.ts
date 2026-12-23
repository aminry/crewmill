// The factory scratch root (the owner, 2026-12-06, option 2 for the scratch
// sweep): one folder that our team sessions are told to put scratch in
// (`FACTORY_SCRATCH`, set by the recycle launcher), and the only place the sweep
// deletes in. What is in it is ours by construction, so the sweep needs no
// name patterns; the marker file proves the folder was made as a scratch root
// and not just named like one.
import { FACTORY_SCRATCH } from './project-bootstrap.ts';
import { legacyScratches } from './legacy-installation.ts';
import { FACTORY_PATHS } from './project.ts';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';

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

/** Where the root is by default: the user's own cache, never a shared temp folder. */
export function scratchRoots(home: string) {
  return [
    defaultScratchRoot(home),
    join(home, FACTORY_SCRATCH),
    ...legacyScratches().map(({ root }) => join(home, root)),
  ];
}

export const defaultScratchRoot = (home = homedir()) =>
  join(home, FACTORY_PATHS.scratch);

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

/**
 * Make the root when it is not there, with its marker (mode 0700). An existing
 * folder gets a marker only when it is empty: a folder that already holds
 * things is never turned into a place the sweep deletes in.
 * The root's path, or why it is not usable.
 */
export function ensureScratchRoot(
  root: string,
  check: RootCheck,
): { root: string } | { refused: string } {
  const fault = rootFault(root, check);
  if (fault === null) return { root };
  if (fault !== 'missing' && fault !== 'the scratch root has no marker file')
    return { refused: fault };
  try {
    if (fault === 'missing') {
      mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
      mkdirSync(root, { mode: 0o700 });
    } else if (readdirSync(root).length)
      return { refused: 'the folder is not empty and has no marker file' };
    writeFileSync(join(root, MARKER), MARKER_TEXT, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    return {
      refused: `the scratch root could not be made (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
    };
  }
  const again = rootFault(root, check);
  return again === null ? { root } : { refused: again };
}

/**
 * The watcher's line while `ensureScratchRoot` would refuse the root, so that
 * recycle's new sessions would start without FACTORY_SCRATCH. It makes and changes
 * nothing. The state word is the reason, so a new reason is a new message.
 */
export function scratchRootLines(root: string, check: RootCheck): string[] {
  let fault = rootFault(root, check);
  if (fault === null || fault === 'missing') return [];
  // An empty folder without a marker is one recycle marks and uses.
  if (fault === 'the scratch root has no marker file') {
    try {
      if (!readdirSync(root).length) return [];
      fault = 'the folder is not empty and has no marker file';
    } catch {
      fault = 'the scratch root could not be read';
    }
  }
  const word = fault
    .replace(/^the (scratch root )?/, '')
    .replace(/[^a-z0-9]+/gi, '-');
  return [`ACTION scratch-root-refused factory:scratch ${word} 0`];
}
