// Reading what a pull request changed, for its review tier (review-tier.ts).
// The tier is computed from GitHub's file list of the head, so the collector,
// the review request and the replay all see the same patches.
import { guardedConfig, guardedPaths } from './project-input.ts';
import { FACTORY, PRODUCT, PRODUCT_REPO, REVIEW_POLICY } from './project.ts';
import {
  productPolicyGates,
  REVIEW_GATE_FILE_LIMIT,
  type CompiledReviewPolicy,
} from './review-policy.ts';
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
 * Whether the repository's own path rule guards one of the paths: the active
 * `review.policy` when explicitly configured, otherwise the product's
 * `guardedPaths` command or the factory's non-exempt files.
 */
export function guardedPathOf(
  repo: string,
  files: readonly TierFile[],
  head: string,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
  checkGuarded: (files: string[], head?: string) => boolean = guardedPaths,
  checkGuardedConfig: (head?: string) => boolean = guardedConfig,
  defaultBase = false,
): boolean {
  const names = files.flatMap(({ filename, previousFilename }) =>
    previousFilename ? [filename, previousFilename] : [filename],
  );
  if (!names.length) return false;
  const isProduct =
    repo.toLowerCase() === PRODUCT_REPO.toLowerCase() &&
    repo.toLowerCase() !== FACTORY.repo.toLowerCase();
  if (policy.hasExplicitPolicy) {
    if (isProduct)
      return productPolicyGates(
        policy,
        names,
        policy.guardedPathsFloor && files.length >= REVIEW_GATE_FILE_LIMIT,
        head,
        checkGuarded,
        { checkGuardedConfig, defaultBase },
      ).includes('g6');
    return policy.gatesForPaths(names).includes('g6');
  }
  if (repo.toLowerCase() === PRODUCT_REPO.toLowerCase())
    return checkGuarded(names, head);
  return policy.gatesForPaths(names).includes('g6');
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
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): TierResult {
  const files = readTierFiles(run, repo, number);
  const pull = json<{ head?: { sha?: string }; base?: { ref?: string } }>(
    run,
    'gh',
    ['api', `repos/${repo}/pulls/${number}`],
  );
  if (pull.head?.sha !== head) throw new HeadMoved(repo, number);
  const defaultBase = pull.base?.ref === PRODUCT.base;
  return classifyFiles(
    files,
    guardedPathOf(
      repo,
      files,
      head,
      policy,
      guardedPaths,
      guardedConfig,
      defaultBase,
    ),
  );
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
  policy: CompiledReviewPolicy = REVIEW_POLICY,
): StoredTier | undefined {
  let highest: StoredTier | undefined;
  for (const one of earlier)
    if (one && (!highest || one.tier > highest.tier)) highest = one;
  if (readFiles)
    try {
      return raiseTier(highest, {
        ...withLabelRule(
          readFilesTier(run, repo, number, head, policy),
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
