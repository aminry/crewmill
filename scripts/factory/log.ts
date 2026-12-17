import { legacyInstallationIfValid } from './legacy-installation.ts';
// The append-only event log, events.jsonl (step1-design.md sections 1 and 10).
// Writers append one line under the lock; readers never lock, and take only
// complete lines, so a writer caught mid-write is never read as an event.
import { FACTORY_HOME, hasInstalledFactory } from './project-bootstrap.ts';
import { FACTORY_PATHS } from './project.ts';
import { createHash } from 'node:crypto';
import type { OwnerLogPrefix } from './passkey.ts';
import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { type LockOptions, withLock } from './lock.ts';

export interface Paths {
  /** The project's home: its log, state, roster and job files. */
  root: string;
  log: string;
  lock: string;
  state: string;
}

/** The user's own folder as the system says it, whatever HOME holds. */
export function passwdHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

/** The folders a test must never act in: under the passwd home and under the home this process was given. */
export const realHomes = () => [...new Set([passwdHome(), homedir()])];

export function factoryHomeDirectories(home: string) {
  const legacy = legacyInstallationIfValid();
  return [
    ...new Set([
      FACTORY_PATHS.home,
      FACTORY_HOME,
      ...(legacy ? [legacy.home] : []),
    ]),
  ].map((path) => join(home, path));
}

/** A path with every link followed, also a link or missing leaf under a symlinked ancestor. */
function followed(path: string, depth = 0): string {
  if (depth > 16) return resolve(path);
  let current = resolve(path);
  for (let hops = 0; hops < 16; hops += 1) {
    try {
      return realpathSync.native(current);
    } catch {
      // Missing: follow it by hand when it is a link, else resolve its ancestor.
    }
    try {
      current = resolve(dirname(current), readlinkSync(current));
    } catch {
      const parent = dirname(current);
      if (parent === current) return current;
      return join(followed(parent, depth + 1), basename(current));
    }
  }
  return current;
}

export const sameFolder = (a: string, b: string) => followed(a) === followed(b);

/**
 * Refuse any path equal to or inside the real factory home while running under
 * Vitest (whether `VITEST` is on the passed `env` OR on `process.env`).
 *
 * Incident 2026-12-10: a test passed `factoryPaths({ FACTORY_DATA: dir })`
 * (wrong env var, no `VITEST` key on the passed object), bypassing an
 * `env.VITEST`-only check even though `process.env.VITEST` was set. Checking
 * `process.env.VITEST` and guarding `ensureRoot`, `writeLocked`, and
 * `writeSnapshot` closes both the `factoryPaths` bypass and hand-built `Paths`.
 */
export function refuseRealFactoryHome(
  target: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!env.VITEST && !process.env.VITEST) return;
  const resolved = followed(target);
  const real = realHomes().flatMap(factoryHomeDirectories);
  const hit = real.find((one) => {
    const base = followed(one);
    return resolved === base || resolved.startsWith(`${base}${sep}`);
  });
  // A named installation's home (`crewmill-<name>`) is as real as the default's.
  const installed = realHomes()
    .map((home) => followed(join(home, dirname(FACTORY_HOME))))
    .find((base) => {
      if (!resolved.startsWith(`${base}${sep}`)) return false;
      const first = resolved.slice(base.length + 1).split(sep)[0]!;
      return (
        first.startsWith(`${basename(FACTORY_HOME)}-`) ||
        hasInstalledFactory(join(base, first))
      );
    });
  if (hit || installed)
    throw new Error(
      `factory: refusing the real factory home (${hit ?? installed}) because VITEST is set; a test sets FACTORY_HOME and HOME to a throwaway folder`,
    );
}

/**
 * Where the factory keeps its files: never inside a worktree, so nothing here
 * can show in `git status` or be committed by accident. FACTORY_HOME moves
 * it, for tests.
 *
 * Under a test (VITEST is set) the real factory home is refused, however it is
 * named, so a test, a mutant of the code under test or a child it spawns with a
 * thin environment can never act on the real one. A child with no HOME falls
 * back to the passwd home, which is the real home: on 2026-12-06 that let a
 * mutated CLI test run the one-time legacy pass for real (40 folders deleted).
 */
export function factoryPaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const root =
    env.FACTORY_HOME || join(env.HOME || passwdHome(), FACTORY_PATHS.home);
  refuseRealFactoryHome(root, env);
  return {
    root,
    log: join(root, 'events.jsonl'),
    lock: join(root, 'events.lock'),
    state: join(root, 'state.json'),
  };
}

/**
 * Where what the whole installation shares is kept: the provider accounts'
 * limits and the subscription usage. In an installation with several projects
 * that is the installation's folder (FACTORY_INSTALLATION_HOME, set for each
 * project's run); otherwise the home itself.
 */
export function sharedRoot(
  paths: Paths,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.FACTORY_INSTALLATION_HOME
    ? resolve(env.FACTORY_INSTALLATION_HOME)
    : paths.root;
}

export function ensureRoot(paths: Paths) {
  refuseRealFactoryHome(paths.root);
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  // mkdir's mode only applies to a new directory; an older one is tightened
  // too (G6, #1412).
  chmodSync(paths.root, 0o700);
}

/**
 * Append lines under the lock. Before writing, a log that does not end in a
 * newline gets one (G5 change 4): a writer killed mid-line leaves exactly one
 * malformed line, counted by the fold, and the next event stays whole.
 */
export function appendLines(
  paths: Paths,
  lines: string[],
  options: LockOptions = {},
) {
  if (!lines.length) return;
  for (const line of lines)
    if (line.includes('\n')) throw new Error('an event line holds a newline');
  refuseRealFactoryHome(paths.lock);
  ensureRoot(paths);
  withLock(paths.lock, () => writeLocked(paths, lines), options);
}

/** The write itself, for callers already holding the lock. */
export function writeLocked(paths: Paths, lines: string[]) {
  refuseRealFactoryHome(paths.root);
  refuseRealFactoryHome(paths.log);
  const fd = openSync(paths.log, 'a+', 0o600);
  try {
    const size = fstatSync(fd).size;
    let prefix = '';
    if (size > 0) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) prefix = '\n';
    }
    const data = Buffer.from(`${prefix}${lines.join('\n')}\n`, 'utf8');
    let written = 0;
    while (written < data.length)
      written += writeSync(fd, data, written, data.length - written);
  } finally {
    closeSync(fd);
  }
}

function readOwnerLog(paths: Paths): Buffer {
  try {
    return readFileSync(paths.log);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return Buffer.alloc(0);
    throw error;
  }
}

/** Capture only complete, already-written events in the revocation challenge. */
export function ownerLogPrefix(paths: Paths): OwnerLogPrefix {
  const log = readOwnerLog(paths);
  const bytes = log.lastIndexOf(0x0a) + 1;
  return {
    bytes,
    sha256: createHash('sha256').update(log.subarray(0, bytes)).digest('hex'),
  };
}

/** Count the lines in each authenticated byte prefix of the exact bytes being folded. */
function verifyOwnerLogPrefixes(
  log: Buffer,
  prefixes: readonly OwnerLogPrefix[],
): number[] {
  const ends = new Map<number, number>();
  let start = 0;
  let lines = 0;
  const hash = createHash('sha256');
  for (const prefix of [...prefixes].sort((a, b) => a.bytes - b.bytes)) {
    const end = prefix.bytes;
    if (end > log.length || (end > 0 && log[end - 1] !== 0x0a))
      throw new Error(
        'Owner key revocation log checkpoint does not match events.jsonl.',
      );
    hash.update(log.subarray(start, end));
    if (hash.copy().digest('hex') !== prefix.sha256)
      throw new Error(
        'Owner key revocation log checkpoint does not match events.jsonl.',
      );
    for (let i = start; i < end; i += 1) if (log[i] === 0x0a) lines += 1;
    ends.set(end, lines);
    start = end;
  }
  return prefixes.map((prefix) => ends.get(prefix.bytes)!);
}

export function assertOwnerLogPrefix(paths: Paths, prefix: OwnerLogPrefix) {
  verifyOwnerLogPrefixes(readOwnerLog(paths), [prefix]);
}

export interface Tail {
  /** Complete lines after the offset, each with the byte offset it starts at. */
  lines: { text: string; at: number }[];
  /** Where the next read starts: just after the last complete line. */
  offset: number;
  /** The log file's identity, to tell a replaced file from a grown one. */
  id: string;
  size: number;
  /** Number of complete lines in each requested signed log prefix, in the same order. */
  checkpointLines?: number[];
}

/**
 * The log's identity, `inode:<n>` (section 11): the factory folder never
 * moves between disks, and the prefix leaves room for another scheme.
 */
export function logId(paths: Paths): string | undefined {
  try {
    const stat = statSync(paths.log);
    return `inode:${stat.ino}`;
  } catch {
    return undefined;
  }
}

/** Read the complete lines from `offset` on. A missing log reads as empty. */
export function readTail(
  paths: Paths,
  offset: number,
  prefixes: readonly OwnerLogPrefix[] = [],
): Tail {
  let fd: number;
  try {
    fd = openSync(paths.log, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const checkpointLines = prefixes.length
        ? verifyOwnerLogPrefixes(Buffer.alloc(0), prefixes)
        : undefined;
      return {
        lines: [],
        offset: 0,
        id: '',
        size: 0,
        ...(checkpointLines ? { checkpointLines } : {}),
      };
    }
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    const id = `inode:${stat.ino}`;
    const readFrom = prefixes.length ? 0 : offset;
    const length = stat.size - readFrom;
    if (length <= 0) {
      const checkpointLines = prefixes.length
        ? verifyOwnerLogPrefixes(Buffer.alloc(0), prefixes)
        : undefined;
      return {
        lines: [],
        offset,
        id,
        size: stat.size,
        ...(checkpointLines ? { checkpointLines } : {}),
      };
    }
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const got = readSync(fd, buffer, read, length - read, readFrom + read);
      if (!got) break;
      read += got;
    }
    const checkpointLines = prefixes.length
      ? verifyOwnerLogPrefixes(buffer.subarray(0, read), prefixes)
      : undefined;
    const lines: Tail['lines'] = [];
    let start = offset - readFrom;
    for (let index = start; index < read; index += 1)
      if (buffer[index] === 0x0a) {
        lines.push({
          text: buffer.toString('utf8', start, index),
          at: readFrom + start,
        });
        start = index + 1;
      }
    return {
      lines,
      offset: readFrom + start,
      id,
      size: stat.size,
      ...(checkpointLines ? { checkpointLines } : {}),
    };
  } finally {
    closeSync(fd);
  }
}
