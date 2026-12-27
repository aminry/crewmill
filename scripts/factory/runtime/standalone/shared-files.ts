// Shared files (docs/plans/remote-runtime.md, "Shared files"): the files
// outside its worktree that a session and the factory both read, such as its
// slot's handover, declared in its spec (SessionSpec.files) by their paths on
// the installation.
//
// A session on the installation's own host opens them where they are. A
// session on a remote host opens a copy under its runner home's `shared/`,
// at the file's installation path below it:
//
// - every start carries the installation's copy of each declared file (or
//   none, so a stale copy goes), so between turns the installation's copy
//   wins;
// - each poll of a running turn carries, for each `both` file, the hash of
//   the copy the host and the installation last agreed on (kept in the
//   installation's turn folder, `shared.json`), and the host answers with
//   the file when its copy differs, so while a turn runs the session's copy
//   wins;
// - the installation takes an answer only for a path it asked about, as a
//   regular file under SHARED_FILE_LIMIT, and writes it whole (by rename) to
//   its own path for it. A factory write to the installation's copy while a
//   turn runs is held until the next start, unless the session changes the
//   file too, when the session's copy replaces it and the session's log
//   says so.
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import type { HostPaths } from '../runtime.ts';
import { writeWhole } from './store.ts';

/** The largest shared file copied either way, in bytes. */
export const SHARED_FILE_LIMIT = 1024 * 1024;

/** The longest base64 text of a file under the limit. */
const ENCODED_LIMIT = Math.ceil(SHARED_FILE_LIMIT / 3) * 4;

/**
 * The app release this code runs from. A host's runner runs the same
 * version, so a document in it needs no copy, only its path there.
 */
export const RELEASE_ROOT = resolve(import.meta.dirname, '../../../..');

/** Where a shared file's copy is under a runner home: its installation path, below `shared/`. */
export const hostSharedPath = (home: string, path: string): string =>
  join(home, 'shared', path);

/** The paths a session on a host with this runner home and release opens. */
export function hostPaths(home: string, release: string): HostPaths {
  return {
    scratch: join(home, 'scratch'),
    file(path) {
      const inRelease = relative(RELEASE_ROOT, path);
      return inRelease === '' ||
        (inRelease !== '..' &&
          !inRelease.startsWith(`..${sep}`) &&
          !isAbsolute(inRelease))
        ? join(release, inRelease)
        : hostSharedPath(home, path);
    },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A spec's or a record's shared files, or why they cannot be shared. */
export function sharedFilesRefusal(files: unknown): string | null {
  if (files === undefined) return null;
  if (!Array.isArray(files)) return 'files must be a list';
  const seen = new Set<string>();
  for (const file of files) {
    if (
      !isObject(file) ||
      Object.keys(file).some((key) => !['path', 'direction'].includes(key))
    )
      return 'a shared file is a path and a direction';
    const { path, direction } = file;
    if (
      typeof path !== 'string' ||
      !isAbsolute(path) ||
      normalize(path) !== path ||
      path.endsWith(sep)
    )
      return `a shared file needs an absolute, normal path: ${JSON.stringify(path)}`;
    if (direction !== 'in' && direction !== 'both')
      return `shared file ${path}: direction is in or both`;
    if (seen.has(path)) return `shared file ${path} is declared twice`;
    seen.add(path);
  }
  return null;
}

/** A file as this machine holds it, read only when it is a regular file under the limit. */
export type Copy =
  | { kind: 'file'; data: Buffer; hash: string }
  | { kind: 'absent' }
  | { kind: 'link' }
  | { kind: 'other' }
  | { kind: 'large'; size: number };

export const contentHash = (data: Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

/** Read a file, never through a link at its own name, and never a device or a pipe. */
export function readCopy(path: string): Copy {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' };
    if (code === 'ELOOP') return { kind: 'link' };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { kind: 'other' };
    if (stat.size > SHARED_FILE_LIMIT)
      return { kind: 'large', size: stat.size };
    const data = readFileSync(fd);
    if (data.length > SHARED_FILE_LIMIT)
      return { kind: 'large', size: data.length };
    return { kind: 'file', data, hash: contentHash(data) };
  } finally {
    closeSync(fd);
  }
}

/** Why a copy is not a file the other side takes, for a log line. */
export function copyRefusal(
  copy: Exclude<Copy, { kind: 'file' | 'absent' }>,
): string {
  switch (copy.kind) {
    case 'link':
      return 'it is a link';
    case 'other':
      return 'it is not a regular file';
    case 'large':
      return `it is over the ${SHARED_FILE_LIMIT}-byte limit (${copy.size} bytes)`;
  }
}

/** What a start carries: each shared file's copy at its host path, or null to remove the host's. */
export interface SharedCopy {
  path: string;
  data: string | null;
}

/** What a poll asks about one `both` file: its host path and the hash last agreed on (null: none). */
export interface SharedCursor {
  path: string;
  hash: string | null;
}

/** One file a host answers a poll with: its copy, or what it found there instead. */
export type SharedAnswer = { path: string } & (
  | { kind: 'file'; data: string }
  | { kind: 'link' | 'other' }
  | { kind: 'large'; size: number }
);

/** A base64 text of a file under the limit, decoded; throws on anything else. */
export function decodeCopy(value: unknown, what: string): Buffer {
  if (typeof value !== 'string' || value.length > ENCODED_LIMIT)
    throw new Error(`invalid ${what}`);
  const data = Buffer.from(value, 'base64');
  if (data.length > SHARED_FILE_LIMIT || data.toString('base64') !== value)
    throw new Error(`invalid ${what}`);
  return data;
}

/** A checked answer item: a file's bytes, or why the host's copy cannot come back. */
export type SharedChange = { path: string } & (
  | { kind: 'file'; data: Buffer }
  | { kind: 'link' | 'other' }
  | { kind: 'large'; size: number }
);

/**
 * A host's answer for one turn's shared files, checked against the paths the
 * poll asked about: each at most once, as a file's copy under the limit or
 * the kind of thing the host found there. Anything else throws, and the
 * caller refuses the whole answer.
 */
export function checkSharedAnswer(
  value: unknown,
  asked: ReadonlySet<string>,
): SharedChange[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > asked.size)
    throw new Error('invalid shared files');
  const seen = new Set<string>();
  return value.map((item): SharedChange => {
    if (
      !isObject(item) ||
      typeof item.path !== 'string' ||
      !asked.has(item.path) ||
      seen.has(item.path)
    )
      throw new Error('invalid shared file path');
    seen.add(item.path);
    const { path } = item;
    switch (item.kind) {
      case 'file':
        return {
          path,
          kind: 'file',
          data: decodeCopy(item.data, 'shared file'),
        };
      case 'link':
      case 'other':
        return { path, kind: item.kind };
      case 'large':
        if (
          !Number.isSafeInteger(item.size) ||
          (item.size as number) <= SHARED_FILE_LIMIT
        )
          throw new Error('invalid shared file size');
        return { path, kind: 'large', size: item.size as number };
      default:
        throw new Error('invalid shared file kind');
    }
  });
}

/** What the installation keeps of a remote turn's shared files, in its turn folder. */
export interface SyncedFiles {
  /** Each shared file's hash as the host and the installation last agreed on it (null: no file). */
  hashes: Record<string, string | null>;
  /** The refusals already logged this turn, so each is logged once. */
  told: string[];
}

const syncedPath = (folder: string) => join(folder, 'shared.json');

export function readSynced(folder: string): SyncedFiles {
  const copy = readCopy(syncedPath(folder));
  if (copy.kind !== 'file') return { hashes: {}, told: [] };
  try {
    const raw = JSON.parse(copy.data.toString('utf8')) as unknown;
    if (isObject(raw) && isObject(raw.hashes) && Array.isArray(raw.told))
      return {
        hashes: Object.fromEntries(
          Object.entries(raw.hashes).filter(
            (entry): entry is [string, string | null] =>
              entry[1] === null || typeof entry[1] === 'string',
          ),
        ),
        told: raw.told.filter((one): one is string => typeof one === 'string'),
      };
  } catch {
    // Unreadable: nothing agreed on, so a host's copy comes back once more.
  }
  return { hashes: {}, told: [] };
}

export function writeSynced(folder: string, synced: SyncedFiles): void {
  writeWhole(syncedPath(folder), JSON.stringify(synced));
}
