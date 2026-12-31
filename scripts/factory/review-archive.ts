/**
 * The review archive's files: where retired review rows go when they leave
 * the live queue (`review-sessions.json`), and which of those files a
 * lock-free reader opens for what it asks.
 *
 * Rows are appended to one file per month of their `archivedAt`
 * (`review-sessions-archive-YYYY-MM.jsonl`), and every time a row records is
 * at or before its `archivedAt`, so a reader of rows from some time on skips
 * the earlier months. A small index (`review-sessions-archive-index.json`)
 * holds, per file, the highest pull request number of each repository in it,
 * so a reader of some pull requests skips the files from before they were
 * opened. The single file earlier versions appended to
 * (`review-sessions-archive.jsonl`) is never written again and is still read.
 *
 * The index is only ever a superset of what a file holds: the writer folds new
 * rows into it before appending them, and a reader trusts a file's entry only
 * while the file is no larger than the entry says. A lost, damaged or stale
 * index, or a file an earlier version appended to, costs a full read of that
 * file and never hides a row. This module reads and writes raw lines and
 * loads no project: the caller parses the rows, says when two repository
 * names are one, and guards what it writes.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';

/** The single archive file earlier versions appended to: read, never written. */
export const REVIEW_ARCHIVE = 'review-sessions-archive.jsonl';
export const REVIEW_ARCHIVE_INDEX = 'review-sessions-archive-index.json';

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const MONTH_FILE = /^review-sessions-archive-(\d{4}-(?:0[1-9]|1[0-2]))\.jsonl$/;

/** The archive file of one UTC month (`YYYY-MM`). */
export const reviewArchiveMonthFile = (month: string) =>
  `review-sessions-archive-${month}.jsonl`;

/** Which archived rows a reader needs: every row in scope is read, and others may be. */
export interface ReviewHistoryScope {
  /** Rows retired (`archivedAt`) at or after this time. */
  since?: Date;
  /** Rows of this repository's pull requests numbered `from` or above. */
  pulls?: { repo: string; from: number };
}

/** What the index records of one archive file. */
interface FileEntry {
  /** Every row of the file lies within its first `bytes` bytes. */
  bytes: number;
  /** The highest pull request number per repository, as the rows name it. */
  pulls: Record<string, number>;
  /** The latest `archivedAt`, or null when a row has none that reads. */
  latest: string | null;
}

type Index = Record<string, FileEntry>;

const monthOf = (at: Date) => at.toISOString().slice(0, 7);

/**
 * The file a retired row goes to: its `archivedAt` month, or the month of
 * `now` when that does not read (a compacted row's `archivedAt` is never later
 * than `now`, so either keeps the row's times at or before its file's month).
 */
function fileFor(row: { archivedAt?: unknown }, now: Date): string {
  const at =
    typeof row.archivedAt === 'string' ? Date.parse(row.archivedAt) : NaN;
  const month = Number.isFinite(at) ? monthOf(new Date(at)) : '';
  return reviewArchiveMonthFile(MONTH.test(month) ? month : monthOf(now));
}

function validEntry(value: unknown): value is FileEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { bytes, pulls, latest } = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(bytes) &&
    (bytes as number) >= 0 &&
    !!pulls &&
    typeof pulls === 'object' &&
    !Array.isArray(pulls) &&
    Object.values(pulls).every((n) => Number.isSafeInteger(n)) &&
    (latest === null ||
      (typeof latest === 'string' && Number.isFinite(Date.parse(latest))))
  );
}

/** The index, or an empty one when it is missing, damaged or not a regular file. */
function readIndex(root: string): Index {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(root, REVIEW_ARCHIVE_INDEX),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile()) return {};
    const buf = Buffer.alloc(stat.size);
    let total = 0;
    while (total < buf.length) {
      const read = readSync(fd, buf, total, buf.length - total, total);
      if (read === 0) break;
      total += read;
    }
    const parsed: unknown = JSON.parse(buf.subarray(0, total).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {};
    const index: Index = {};
    for (const [name, entry] of Object.entries(parsed))
      if (
        (name === REVIEW_ARCHIVE || MONTH_FILE.test(name)) &&
        validEntry(entry)
      )
        index[name] = entry;
    return index;
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The archive files present, oldest first: the earlier single file, then the months. */
function presentFiles(root: string): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const months = names.filter((name) => MONTH_FILE.test(name)).sort();
  return names.includes(REVIEW_ARCHIVE) ? [REVIEW_ARCHIVE, ...months] : months;
}

/**
 * The entry for a file when it still covers the file: the file is a regular
 * file no larger than the entry says. A symlink or other kind is never
 * trusted, so a reader opens it and refuses it.
 */
function trustedEntry(
  root: string,
  index: Index,
  name: string,
): FileEntry | undefined {
  const entry = index[name];
  if (!entry) return undefined;
  try {
    const stat = lstatSync(join(root, name));
    return stat.isFile() && stat.size <= entry.bytes ? entry : undefined;
  } catch {
    return undefined;
  }
}

/** Whether two repository names are one: GitHub's are case-insensitive. */
export type SameRepo = (a: string, b: string) => boolean;

const caseInsensitive: SameRepo = (a, b) => a.toLowerCase() === b.toLowerCase();

function mayHold(
  name: string,
  entry: FileEntry | undefined,
  scope: ReviewHistoryScope,
  sameRepo: SameRepo,
): boolean {
  // A time that does not read scopes nothing.
  if (scope.since && Number.isFinite(scope.since.getTime())) {
    const month = MONTH_FILE.exec(name)?.[1];
    if (month !== undefined && month < monthOf(scope.since)) return false;
    if (
      month === undefined &&
      entry?.latest != null &&
      Date.parse(entry.latest) < scope.since.getTime()
    )
      return false;
  }
  if (scope.pulls && entry) {
    const { repo, from } = scope.pulls;
    const highest = Math.max(
      -Infinity,
      ...Object.entries(entry.pulls)
        .filter(([named]) => sameRepo(named, repo))
        .map(([, number]) => number),
    );
    if (highest < from) return false;
  }
  return true;
}

/**
 * The paths of the archive files that may hold a row in scope, oldest first.
 * With no scope, every archive file.
 */
export function reviewArchiveFiles(
  root: string,
  scope: ReviewHistoryScope = {},
  sameRepo: SameRepo = caseInsensitive,
): string[] {
  const files = presentFiles(root);
  const index = scope.since || scope.pulls ? readIndex(root) : {};
  return files
    .filter((name) =>
      mayHold(name, trustedEntry(root, index, name), scope, sameRepo),
    )
    .map((name) => join(root, name));
}

export interface ArchiveSlice {
  /** The JSON value of each complete line read, in file order; a malformed line is left out. */
  values: unknown[];
  /** Byte offset just past the last complete newline-terminated line read. */
  bytes: number;
  /** Byte offset just past the last byte read. */
  size: number;
}

/**
 * Read an archive file from `offset`, taking only complete lines so a
 * concurrent append caught mid-line is never read as a row. A missing file
 * reads as empty; anything but a regular file is refused.
 */
export function readArchiveSlice(
  file: string,
  offset = 0,
  onDamage?: (line: number) => void,
): ArchiveSlice {
  let fd: number | undefined;
  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Unreadable review session archive');
    const start = offset >= 0 && offset <= stat.size ? offset : 0;
    const length = stat.size - start;
    if (length <= 0) return { values: [], bytes: start, size: start };
    const buf = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const read = readSync(fd, buf, total, length - total, start + total);
      if (read === 0) break;
      total += read;
    }
    const slice = buf.subarray(0, total);
    const lastNewline = slice.lastIndexOf(0x0a);
    if (lastNewline < 0)
      return { values: [], bytes: start, size: start + total };
    const values: unknown[] = [];
    let lineNumber = 0;
    for (const line of slice
      .subarray(0, lastNewline)
      .toString('utf8')
      .split('\n')) {
      lineNumber++;
      if (!line) continue;
      try {
        values.push(JSON.parse(line));
      } catch {
        onDamage?.(lineNumber);
        // A writer stopped mid-line leaves one malformed line; skip it.
      }
    }
    return { values, bytes: start + lastNewline + 1, size: start + total };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { values: [], bytes: 0, size: 0 };
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Fold rows into an entry's pull request numbers and latest retirement. */
function fold(entry: FileEntry, values: readonly unknown[]): FileEntry {
  const pulls = { ...entry.pulls };
  let latest = entry.latest;
  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const { repo, number, archivedAt } = value as Record<string, unknown>;
    if (typeof repo === 'string' && Number.isSafeInteger(number))
      pulls[repo] = Math.max(pulls[repo] ?? -Infinity, number as number);
    const at = typeof archivedAt === 'string' ? Date.parse(archivedAt) : NaN;
    if (!Number.isFinite(at)) latest = null;
    else if (latest !== null && at > Date.parse(latest))
      latest = new Date(at).toISOString();
  }
  return { bytes: entry.bytes, pulls, latest };
}

const EMPTY: FileEntry = {
  bytes: 0,
  pulls: {},
  latest: new Date(0).toISOString(),
};

/** An entry for what a file holds now, read in full. */
function summarize(file: string): FileEntry {
  const read = readArchiveSlice(file);
  return { ...fold(EMPTY, read.values), bytes: read.size };
}

/**
 * Write the index durably: fsynced before it replaces the old one, and the
 * folder fsynced after, so an append that follows is never covered by an
 * older index a crash brings back.
 */
function writeIndex(root: string, index: Index, guard: (path: string) => void) {
  const path = join(root, REVIEW_ARCHIVE_INDEX);
  guard(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${JSON.stringify(index)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  const dir = openSync(root, constants.O_RDONLY);
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

/**
 * Append retired rows to their month files with each file opened
 * `O_NOFOLLOW`, kept `0o600` and fsynced before returning. Call it under
 * `review-sessions.lock`, before rewriting the live file, so a crash between
 * them loses no row. The index is written before each append and covers the
 * appended bytes; files the index does not cover yet (the earlier single file,
 * or all of them after the index was lost) are summarized first so readers
 * can skip them again. `guard` is called with each path before it is written.
 */
export function appendReviewArchive(
  root: string,
  rows: readonly { archivedAt?: unknown }[],
  now: Date,
  guard: (path: string) => void,
): void {
  if (!rows.length) return;
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const line = JSON.stringify(row);
    if (line.includes('\n'))
      throw new Error('A review archive line holds a newline');
    const name = fileFor(row, now);
    const group = groups.get(name);
    if (group) group.push(line);
    else groups.set(name, [line]);
  }
  const index = readIndex(root);
  for (const name of presentFiles(root))
    if (!trustedEntry(root, index, name))
      index[name] = summarize(join(root, name));
  for (const name of [...groups.keys()].sort()) {
    const lines = groups.get(name)!;
    const file = join(root, name);
    guard(file);
    const fd = openSync(
      file,
      constants.O_APPEND |
        constants.O_CREAT |
        constants.O_RDWR |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile())
        throw new Error('Review session archive must be a regular file');
      fchmodSync(fd, 0o600);
      let prefix = '';
      if (stat.size > 0) {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, stat.size - 1);
        if (last[0] !== 0x0a) prefix = '\n';
      }
      const data = Buffer.from(`${prefix}${lines.join('\n')}\n`, 'utf8');
      // Under the lock only this writer appends to a month file, so the file
      // is the empty one just made or one the index already covers.
      const covered =
        trustedEntry(root, index, name) ??
        (stat.size === 0 ? EMPTY : summarize(file));
      index[name] = {
        ...fold(
          covered,
          lines.map((line) => JSON.parse(line) as unknown),
        ),
        bytes: stat.size + data.length,
      };
      writeIndex(root, index, guard);
      let written = 0;
      while (written < data.length)
        written += writeSync(fd, data, written, data.length - written);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

/**
 * Backfill missing `cost` fields onto archived review rows in place, rewriting
 * only files that hold a matching row without a `cost`. Each changed file is
 * written to a `0o600` temp file, fsynced and atomically renamed over the old
 * one, then the archive index is updated to cover the new size. Call under
 * `review-sessions.lock`.
 */
export function backfillReviewArchive(
  root: string,
  updates: ReadonlyMap<
    string,
    {
      amount: number;
      model: string;
      at: string;
      created: string;
      estimated?: true;
    }
  >,
  scope: ReviewHistoryScope,
  guard: (path: string) => void,
): Set<string> {
  const updated = new Set<string>();
  if (!updates.size) return updated;
  const files = reviewArchiveFiles(root, scope);
  if (!files.length) return updated;
  let index: Index | undefined;
  for (const file of files) {
    let raw: string;
    try {
      const fd = openSync(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile())
          throw new Error('Unreadable review session archive');
        const buf = Buffer.alloc(stat.size);
        let total = 0;
        while (total < buf.length) {
          const read = readSync(fd, buf, total, buf.length - total, total);
          if (read === 0) break;
          total += read;
        }
        raw = buf.subarray(0, total).toString('utf8');
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const trailing = raw.endsWith('\n');
    const lines = (trailing ? raw.slice(0, -1) : raw).split('\n');
    let changed = false;
    const nextLines = lines.map((line) => {
      if (!line) return line;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return line;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return line;
      const row = parsed as Record<string, unknown>;
      if (typeof row.id !== 'string' || row.cost !== undefined) return line;
      const cost = updates.get(row.id);
      if (!cost) return line;
      const next: Record<string, unknown> = { ...row, cost };
      delete next.costMissing;
      delete next.costRetrySince;
      const serialized = JSON.stringify(next);
      if (serialized.includes('\n'))
        throw new Error('A review archive line holds a newline');
      changed = true;
      updated.add(row.id);
      return serialized;
    });
    if (!changed) continue;
    guard(file);
    const temporary = `${file}.${randomUUID()}.tmp`;
    const data = `${nextLines.join('\n')}${trailing ? '\n' : ''}`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    const dir = openSync(root, constants.O_RDONLY);
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
    index ??= readIndex(root);
    index[basename(file)] = summarize(file);
  }
  if (index) {
    for (const name of presentFiles(root))
      if (!trustedEntry(root, index, name))
        index[name] = summarize(join(root, name));
    writeIndex(root, index, guard);
  }
  return updated;
}
