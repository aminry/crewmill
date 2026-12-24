/** GitHub lists at most this many files of a comparison. */
const FILE_LIMIT = 300;

/** A path's git mode and blob id at one commit. */
export interface Entry {
  mode: string;
  sha: string;
}

/**
 * What a file without a patch is at the merge base with main and at the head;
 * null where the path does not exist. A renamed file's base side is read at
 * its previous name.
 */
export interface Blobs {
  base: Entry | null;
  head: Entry | null;
}

/** One file of a comparison, as GitHub's compare API lists it. */
export interface ChangedFile {
  filename: string;
  /** The old name of a renamed file. */
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  /** Missing for a binary file and for one whose diff is too large. */
  patch?: string;
  /**
   * Read for a file without a patch, so that two heads can be compared by
   * their git objects instead. Missing where it could not be read.
   */
  blobs?: Blobs;
}

/** What a commit changes against its merge base with main, file by file. */
export type Change = ChangedFile[];

/** False when GitHub may have cut the list of files short. */
function complete(change: Change): boolean {
  return change.length < FILE_LIMIT;
}

/** A file's names: the old one first for a rename. */
function nameOf(file: ChangedFile): string {
  return file.previous_filename
    ? `${file.previous_filename} -> ${file.filename}`
    : file.filename;
}

const HUNK = /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/;

/**
 * The patch's lines with each hunk's line numbers left out, or why it cannot be
 * compared. Split on newlines only, so that a carriage return inside a line
 * cannot make text of that line read as a hunk header.
 */
function patchLines(file: ChangedFile): string[] | string {
  const name = nameOf(file);
  if (typeof file.patch !== 'string' || file.patch === '')
    return `GitHub gives no patch of ${name}`;
  const lines = file.patch.split('\n');
  if (!HUNK.test(lines[0]!)) return `the patch of ${name} has no hunk header`;
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith('@@')) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  // A patch cut short would not add up to the counts GitHub gives beside it.
  if (additions !== file.additions || deletions !== file.deletions)
    return `the patch of ${name} does not add up to its counts`;
  return lines.map((line) => line.replace(HUNK, '@@ -$1 +$2 @@'));
}

/** Whether GitHub gave a patch to compare. */
function hasPatch(file: ChangedFile): boolean {
  return typeof file.patch === 'string' && file.patch !== '';
}

const same = (one: Entry | null, other: Entry | null) =>
  one === null || other === null
    ? one === other
    : one.mode === other.mode && one.sha === other.sha;

/**
 * Why two files without a patch (a binary file, or a diff too large to give)
 * are not the same change, or undefined when they are: the same status (the
 * caller checked it), mode, blob id at the head and blob id at the merge base.
 * A side whose objects could not be read is a difference.
 */
function blobDifference(
  old: ChangedFile,
  now: ChangedFile,
  [a, h]: [string, string],
): string | undefined {
  const name = nameOf(old);
  if (old.blobs === undefined)
    return `could not read the objects of ${name} at ${a}`;
  if (now.blobs === undefined)
    return `could not read the objects of ${name} at ${h}`;
  if (old.blobs.head?.mode !== now.blobs.head?.mode)
    return `${name} has mode ${now.blobs.head?.mode ?? 'none'} at ${h} but ${old.blobs.head?.mode ?? 'none'} at ${a}`;
  if (!same(old.blobs.head, now.blobs.head))
    return `${name} is a different file at ${h} than at ${a}`;
  if (!same(old.blobs.base, now.blobs.base))
    return `${name} was a different file at the merge base of ${h} than at that of ${a}`;
  return undefined;
}

/**
 * Why the change at `head` is not the change at `approved`, which G5 reviewed;
 * undefined when it is the same. Anything that cannot be read counts as a
 * difference.
 */
export function changeDifference(
  approved: { head: string; change: Change },
  head: { head: string; change: Change },
): string | undefined {
  const [a, h] = [approved.head.slice(0, 8), head.head.slice(0, 8)];
  const sides = [
    { sha: a, change: approved.change },
    { sha: h, change: head.change },
  ];
  const keyed: Map<string, ChangedFile>[] = [];
  for (const { sha, change } of sides) {
    if (change.length === 0) return `GitHub lists no file of ${sha}`;
    if (!complete(change))
      return `GitHub may have cut the files of ${sha} short`;
    const byName = new Map<string, ChangedFile>();
    for (const file of change) {
      const key = JSON.stringify([
        file.previous_filename ?? null,
        file.filename,
      ]);
      if (byName.has(key)) return `${nameOf(file)} is listed twice at ${sha}`;
      byName.set(key, file);
    }
    keyed.push(byName);
  }
  const [before, after] = keyed as [
    Map<string, ChangedFile>,
    Map<string, ChangedFile>,
  ];
  for (const [key, file] of before)
    if (!after.has(key))
      return `${nameOf(file)} changes at ${a} but not at ${h}`;
  for (const [key, file] of after)
    if (!before.has(key))
      return `${nameOf(file)} changes at ${h} but not at ${a}`;
  for (const [key, old] of before) {
    const now = after.get(key)!;
    const name = nameOf(old);
    if (old.status !== now.status)
      return `${name} is ${now.status} at ${h} but ${old.status} at ${a}`;
    if (!hasPatch(old) && !hasPatch(now)) {
      const why = blobDifference(old, now, [a, h]);
      if (why !== undefined) return why;
      continue;
    }
    const [was, is] = [patchLines(old), patchLines(now)];
    if (typeof was === 'string') return `${was} at ${a}`;
    if (typeof is === 'string') return `${is} at ${h}`;
    if (was.length !== is.length || was.some((line, i) => line !== is[i]))
      return `${name} changes differently at ${h}`;
  }
  return undefined;
}

/**
 * The files whose own change at `head` is not the change at `approved`, each
 * against its merge base, by the rule `changeDifference` uses: listed at one
 * side only, a different status, or a different patch with the hunks' line
 * numbers left out. A file without a patch at either side counts as
 * different, since only its objects could tell. Each file gives its name and,
 * for a rename, its old name. Undefined when either list may be cut short or
 * lists a file twice, so nothing can be ruled out.
 */
export function differingPaths(
  approved: Change,
  head: Change,
): string[] | undefined {
  const keyed: Map<string, ChangedFile>[] = [];
  for (const change of [approved, head]) {
    if (!complete(change)) return undefined;
    const byName = new Map<string, ChangedFile>();
    for (const file of change) {
      const key = JSON.stringify([
        file.previous_filename ?? null,
        file.filename,
      ]);
      if (byName.has(key)) return undefined;
      byName.set(key, file);
    }
    keyed.push(byName);
  }
  const [before, after] = keyed as [
    Map<string, ChangedFile>,
    Map<string, ChangedFile>,
  ];
  const paths = new Set<string>();
  const add = (file: ChangedFile) => {
    paths.add(file.filename);
    if (file.previous_filename) paths.add(file.previous_filename);
  };
  for (const [key, file] of before) if (!after.has(key)) add(file);
  for (const [key, now] of after) {
    const old = before.get(key);
    if (!old) {
      add(now);
      continue;
    }
    if (old.status !== now.status || !hasPatch(old) || !hasPatch(now)) {
      add(now);
      continue;
    }
    const [was, is] = [patchLines(old), patchLines(now)];
    if (
      typeof was === 'string' ||
      typeof is === 'string' ||
      was.length !== is.length ||
      was.some((line, i) => line !== is[i])
    )
      add(now);
  }
  return [...paths].sort();
}
