// crewmill backup (the lead, 2026-12-07): once a day, a dated snapshot of the
// program folder (.superpowers/program: handovers, the rules page, the roster,
// the ledger, task folders), which is in no git repository anywhere (.superpowers/
// is ignored; only six files of it are tracked). A snapshot is a full copy in
// `<backup>/program/<UTC date>`, where a file that did not change since the
// previous snapshot (same size and modification time) is a hard link to it, so a
// day costs the files that changed. Nothing is ever deleted from a snapshot or
// from the source; only whole snapshots older than KEEP_DAYS are removed, and
// only folders named like a date directly in that folder.
//
// Left out are every `node_modules` and every folder below the program folder
// that holds a `.git` entry (a worktree or a clone: code, whose work belongs in
// git; the line names them).
//
// Done in Node and not with rsync: the CI image has no rsync, and the copy has
// to be testable there. A folder that does not look like the program folder (no
// handover folder) is refused, so a wrong path never takes a
// snapshot of nothing. `backup.off` in the factory home stops it.
import {
  type Stats,
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { HANDOVER_DIR, ROSTER_FILE, SEAT_STATE } from './seat-files.ts';

export const KEEP_DAYS = 14;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Files that say a folder is the program folder. */
const PROGRAM_MARKER = 'handover';
/** Factory home files snapshotted daily into `backup/factory/<day>` (incident 2026-12-10). */
export const FACTORY_FILES = [
  'events.jsonl',
  'state.json',
  ROSTER_FILE,
  SEAT_STATE,
  'legacy-team-brief.md',
] as const;
const SKIP = new Set(['.DS_Store', 'node_modules']);
/** Two modification times this close are the same: a file system keeps nanoseconds and a double does not. */
const SAME_MS = 1;

export interface BackupDeps {
  /** The program folder. */
  source: string;
  /** The factory home's backup folder; snapshots go in `program/` (and `factory/`) below it. */
  backupDir: string;
  /** Optional factory home holding `events.jsonl` and `state.json` to snapshot daily. */
  factoryHome?: string;
  /** The UTC date of the snapshot, `2026-12-07`. */
  day: string;
  keep?: number;
  out: (line: string) => void;
}

export interface Counts {
  files: number;
  linked: number;
  copied: number;
  links: number;
  /** Git checkouts left out, as paths below the program folder. */
  checkouts: string[];
}

export interface FactoryBackupCounts {
  /** Regular files from FACTORY_FILES copied into `backup/factory/<day>`. */
  copied: string[];
  /** Dated `backup/factory/<day>` folders pruned past `keep`. */
  pruned: string[];
}

export type BackupResult =
  | { kind: 'refused'; why: string }
  | { kind: 'exists'; day: string }
  | {
      kind: 'done';
      day: string;
      counts: Counts;
      pruned: string[];
      factory?: FactoryBackupCounts;
    };

/** Snapshot names, oldest first. */
export const snapshots = (root: string) =>
  (existsSync(root) ? readdirSync(root) : [])
    .filter((name) => DAY.test(name))
    .sort();

function copyTree(
  from: string,
  to: string,
  before: string | undefined,
  counts: Counts,
  within = '',
) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from).sort()) {
    if (SKIP.has(name)) continue;
    const source = join(from, name);
    const target = join(to, name);
    const previous = before && join(before, name);
    const found = lstatSync(source);
    if (found.isSymbolicLink()) {
      // A link is recreated as it is: never followed, so a link out of the folder
      // copies nothing of what it points at.
      symlinkSync(readlinkSync(source), target);
      counts.links += 1;
    } else if (found.isDirectory()) {
      if (safeStat(join(source, '.git'))) {
        counts.checkouts.push(join(within, name));
        continue;
      }
      copyTree(
        source,
        target,
        previous && safeStat(previous)?.isDirectory() ? previous : undefined,
        counts,
        join(within, name),
      );
    } else if (found.isFile()) {
      counts.files += 1;
      const then = previous ? safeStat(previous) : undefined;
      if (
        previous &&
        then?.isFile() &&
        then.size === found.size &&
        Math.abs(then.mtimeMs - found.mtimeMs) < SAME_MS
      ) {
        linkSync(previous, target);
        counts.linked += 1;
      } else {
        copyFileSync(source, target);
        // Seconds, with the fraction: a Date would round to the millisecond.
        utimesSync(target, found.atimeMs / 1000, found.mtimeMs / 1000);
        counts.copied += 1;
      }
    }
    // Sockets, pipes and devices are not data; they are left out.
  }
}

function safeStat(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function copyFactoryFile(source: string, dest: string, found: Stats) {
  copyFileSync(source, dest);
  chmodSync(dest, 0o600);
  utimesSync(dest, found.atimeMs / 1000, found.mtimeMs / 1000);
}

function copyFactoryHandovers(source: string, dest: string) {
  mkdirSync(dest, { mode: 0o700 });
  for (const name of readdirSync(source).sort()) {
    if (SKIP.has(name) || name === '.git') continue;
    const from = join(source, name);
    const to = join(dest, name);
    const found = lstatSync(from);
    if (found.isFile()) copyFactoryFile(from, to, found);
    else if (found.isDirectory()) copyFactoryHandovers(from, to);
  }
}

function backupFactoryFiles(
  factoryHome: string,
  backupDir: string,
  day: string,
  keep: number,
): FactoryBackupCounts {
  const root = join(backupDir, 'factory');
  const target = join(root, day);
  if (existsSync(target)) return { copied: [], pruned: [] };
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const partial = `${target}.partial`;
  rmSync(partial, { recursive: true, force: true });
  const copied: string[] = [];
  try {
    mkdirSync(partial, { recursive: true, mode: 0o700 });
    for (const name of FACTORY_FILES) {
      const src = join(factoryHome, name);
      const st = safeStat(src);
      // Regular files only: never follow a symlink out of the factory home,
      // and always copy (never hard-link) so live edits cannot alter a backup.
      if (!st?.isFile()) continue;
      const dest = join(partial, name);
      copyFactoryFile(src, dest, st);
      copied.push(name);
    }
    const handovers = join(factoryHome, HANDOVER_DIR);
    if (safeStat(handovers)?.isDirectory()) {
      copyFactoryHandovers(handovers, join(partial, HANDOVER_DIR));
      copied.push(HANDOVER_DIR);
    }
    chmodSync(partial, 0o700);
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  const pruned = snapshots(root).slice(0, -keep);
  for (const name of pruned) rmSync(join(root, name), { recursive: true });
  return { copied, pruned };
}

export function backup(deps: BackupDeps): BackupResult {
  const { source, backupDir, factoryHome, day, out } = deps;
  const keep = deps.keep ?? KEEP_DAYS;
  const refuse = (why: string): BackupResult => {
    out(`backup: refused: ${why}`);
    return { kind: 'refused', why };
  };
  if (!DAY.test(day)) return refuse(`${day} is not a date`);
  if (!safeStat(join(source, PROGRAM_MARKER))?.isDirectory())
    return refuse(
      `${source} does not look like the program folder (no ${PROGRAM_MARKER} directory)`,
    );
  const root = join(backupDir, 'program');
  const target = join(root, day);
  const programExists = existsSync(target);
  const factoryRoot = join(backupDir, 'factory');
  const factoryNeeded =
    Boolean(factoryHome) && !existsSync(join(factoryRoot, day));
  if (programExists && !factoryNeeded) return { kind: 'exists', day };
  const counts: Counts = {
    files: 0,
    linked: 0,
    copied: 0,
    links: 0,
    checkouts: [],
  };
  let old: string[] = [];
  if (!programExists) {
    mkdirSync(root, { recursive: true });
    // A partial snapshot from a pass that was stopped is not a snapshot.
    const partial = `${target}.partial`;
    rmSync(partial, { recursive: true, force: true });
    const latest = snapshots(root).at(-1);
    try {
      copyTree(source, partial, latest && join(root, latest), counts);
      renameSync(partial, target);
    } catch (error) {
      rmSync(partial, { recursive: true, force: true });
      return refuse(`the copy failed: ${(error as Error).message}`);
    }
    // Only after the new snapshot is complete, and never the newest `keep`.
    old = snapshots(root).slice(0, -keep);
    for (const name of old) rmSync(join(root, name), { recursive: true });
  }
  let factory: FactoryBackupCounts | undefined;
  if (factoryHome && factoryNeeded) {
    try {
      factory = backupFactoryFiles(factoryHome, backupDir, day, keep);
    } catch (error) {
      return refuse(`factory state backup failed: ${(error as Error).message}`);
    }
  }
  if (!programExists) {
    const { checkouts } = counts;
    const lastFile = join(backupDir, 'last');
    const lastTmp = `${lastFile}.${process.pid}.tmp`;
    writeFileSync(
      lastTmp,
      `${day} files=${counts.files} copied=${counts.copied} linked=${counts.linked} links=${counts.links}${checkouts.length ? ` checkouts=${checkouts.length}` : ''}\n`,
      { mode: 0o600 },
    );
    chmodSync(lastTmp, 0o600);
    renameSync(lastTmp, lastFile);
    const left = checkouts.length
      ? `; left out ${checkouts.length} git checkout${checkouts.length > 1 ? 's' : ''}: ${checkouts.join(', ')}`
      : '';
    const factoryNote = factory
      ? `; factory: ${factory.copied.length ? factory.copied.join(', ') : 'none'}${factory.pruned.length ? ` (removed ${factory.pruned.join(', ')})` : ''}`
      : '';
    out(
      `backup: ${day}: ${counts.files} files (${counts.copied} copied, ${counts.linked} linked to the previous snapshot), ${counts.links} links; kept ${snapshots(root).length} snapshots${old.length ? `, removed ${old.join(', ')}` : ''}${left}${factoryNote}`,
    );
  } else if (factory) {
    out(
      `backup: ${day}: factory: ${factory.copied.length ? factory.copied.join(', ') : 'none'}; kept ${snapshots(factoryRoot).length} snapshots${factory.pruned.length ? `, removed ${factory.pruned.join(', ')}` : ''}`,
    );
  }
  return {
    kind: 'done',
    day,
    counts,
    pruned: old,
    ...(factory ? { factory } : {}),
  };
}

const LAST_CHECKOUTS = /^(\d{4}-\d{2}-\d{2})\b.*\bcheckouts=([1-9]\d*)(?:\s|$)/;

/**
 * Watch line while the latest program-folder backup left one or more git
 * checkouts out. Emits fixed words, the snapshot date, and
 * the integer count only (folder names stay in backup.log, never in a watch
 * line).
 */
export function backupCheckoutLines(backupDir: string): string[] {
  let text: string;
  try {
    text = readFileSync(join(backupDir, 'last'), 'utf8');
  } catch {
    return [];
  }
  const first = text.split('\n')[0]?.trim() ?? '';
  const match = LAST_CHECKOUTS.exec(first);
  if (!match) return [];
  const [, day, count] = match;
  return [`ACTION backup-checkout-skipped backup:${day} skipped ${count}`];
}
