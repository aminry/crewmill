// Reading what a pull request changed, for its review tier (review-tier.ts).
// The tier is computed from GitHub's file list of the head, so the collector,
// the review request and the replay all see the same patches.
import { guardedPaths } from './project-input.ts';
import { needsG6Review, PRODUCT_REPO } from './project.ts';
import { labelsNeedG6 } from './review-facts.ts';
import {
  classifyFiles,
  raiseTier,
  tierOfLabels,
  withLabelRule,
  type StoredTier,
  type TierFile,
  type TierResult,
} from './review-tier.ts';
import { json, type Runner } from './runner.ts';

/** GitHub lists at most 3,000 files of a pull request, 100 to a page. */
const MAX_FILE_PAGES = 30;

interface PullFile {
  filename: string;
  previous_filename?: string;
  additions?: number;
  deletions?: number;
  patch?: string;
}

/**
 * The files of a pull request with their patches. A short or failed read
 * throws: a tier computed from part of the files could be too low. A pull
 * request over the 3,000 files GitHub lists is deep by its file count whatever
 * the rest says.
 */
export function readTierFiles(
  run: Runner,
  repo: string,
  number: number,
): TierFile[] {
  const files: TierFile[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page += 1) {
    const listed = json<PullFile[]>(run, 'gh', [
      'api',
      `repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
    ]);
    for (const file of listed) {
      if (
        typeof file.filename !== 'string' ||
        !Number.isSafeInteger(file.additions) ||
        !Number.isSafeInteger(file.deletions)
      )
        throw new Error(`unreadable file list of ${repo}#${number}`);
      files.push({
        filename: file.filename,
        ...(file.previous_filename
          ? { previousFilename: file.previous_filename }
          : {}),
        additions: file.additions!,
        deletions: file.deletions!,
        ...(typeof file.patch === 'string' ? { patch: file.patch } : {}),
      });
    }
    if (listed.length < 100) return files;
  }
  return files;
}

/**
 * Whether the repository's own path rule guards one of the paths: the
 * product's G6 and protected paths, or the factory's non-exempt files.
 */
export function guardedPathOf(
  repo: string,
  files: readonly TierFile[],
  head: string,
): boolean {
  const names = files.flatMap(({ filename, previousFilename }) =>
    previousFilename ? [filename, previousFilename] : [filename],
  );
  if (repo.toLowerCase() === PRODUCT_REPO.toLowerCase())
    return guardedPaths(names, head);
  return names.some(needsG6Review);
}

/**
 * The pull request's head moved while its files were being read, so what was
 * read may belong to the newer head. It is not a failure to read: the next
 * pass sees the new head.
 */
export class HeadMoved extends Error {
  constructor(repo: string, number: number) {
    super(`${repo}#${number}: the head moved while its files were read`);
  }
}

/**
 * The tier of a head from its files, before the labels (`withLabelRule`). The
 * files endpoint answers for the pull request's current head, so the head is
 * read again after the files and must still be `head`.
 */
export function readFilesTier(
  run: Runner,
  repo: string,
  number: number,
  head: string,
): TierResult {
  const files = readTierFiles(run, repo, number);
  const now = json<{ head?: { sha?: string } }>(run, 'gh', [
    'api',
    `repos/${repo}/pulls/${number}`,
  ]).head?.sha;
  if (now !== head) throw new HeadMoved(repo, number);
  return classifyFiles(files, guardedPathOf(repo, files, head));
}

/**
 * The tier of a head, never below an earlier tier of the same pull request.
 * When the head cannot be read, or `readFiles` is false, the earlier tier
 * stands, or there is none; a label that asks for G6 is deep either way.
 */
export function tierForHead(
  run: Runner,
  repo: string,
  number: number,
  head: string,
  labels: readonly string[],
  earlier: readonly (StoredTier | undefined)[],
  readFiles = true,
): StoredTier | undefined {
  let highest: StoredTier | undefined;
  for (const one of earlier)
    if (one && (!highest || one.tier > highest.tier)) highest = one;
  if (readFiles)
    try {
      return raiseTier(highest, {
        ...withLabelRule(
          readFilesTier(run, repo, number, head),
          labelsNeedG6(labels),
        ),
        head,
      });
    } catch {
      // Unreadable files say nothing; the label rule below still applies.
    }
  const byLabel = tierOfLabels(labelsNeedG6(labels));
  return byLabel ? raiseTier(highest, { ...byLabel, head }) : highest;
}
