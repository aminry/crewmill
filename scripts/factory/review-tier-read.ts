// Reading what a pull request changed, for its review tier (review-tier.ts).
// A whole pull request's tier is computed from GitHub's file list of the
// head, so the collector, the review request and the replay all see the same
// patches. A delta review's tier is computed from the delta's own diff, read
// with git (review-delta.ts), so it judges only the change since the approval.
import { provenSettings } from './review-settings.ts';
import { guardedConfig, guardedPaths } from './project-input.ts';
import { FACTORY, PRODUCT, PRODUCT_REPO, REVIEW_POLICY } from './project.ts';
import {
  productPolicyGates,
  REVIEW_GATE_FILE_LIMIT,
  type CompiledReviewPolicy,
} from './review-policy.ts';
import type { OwnChange } from './review-delta.ts';
import { labelsNeedG6 } from './review-facts.ts';
import {
  classifyFiles,
  parseGitDiff,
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
 * `guardedPaths` command or the factory's non-exempt files. Without a head,
 * the product's single-file project-file shortcut cannot lower the answer.
 */
export function guardedPathOf(
  repo: string,
  files: readonly TierFile[],
  head: string | undefined,
  policy: CompiledReviewPolicy = REVIEW_POLICY,
  checkGuarded: (files: string[], head?: string) => boolean = guardedPaths,
  checkGuardedConfig: (head?: string) => boolean = guardedConfig,
  defaultBase = false,
  run?: Runner,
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
    return (
      policy.gatesForPaths(names).includes('g6') &&
      !(
        run &&
        head &&
        provenSettings(run, FACTORY, repo, defaultBase, policy, names, head)
      )
    );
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
  onFiles?: (files: readonly TierFile[]) => void,
): TierResult {
  const files = readTierFiles(run, repo, number);
  const pull = json<{ head?: { sha?: string }; base?: { ref?: string } }>(
    run,
    'gh',
    ['api', `repos/${repo}/pulls/${number}`],
  );
  if (pull.head?.sha !== head) throw new HeadMoved(repo, number);
  onFiles?.(files);
  const repository =
    repo.toLowerCase() === FACTORY.repo.toLowerCase() ? FACTORY : PRODUCT;
  const defaultBase = pull.base?.ref === repository.base;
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
      run,
    ),
    policy.isDeclarationPath,
  );
}

/**
 * A delta review's tier: the tier of the change since the approved head
 * `from` (review-delta.ts), judged on its own files and lines and the labels,
 * and never raised by the whole pull request's. Undefined when the delta's
 * diff could not be read, or names a file the delta's paths do not, so the
 * caller keeps the whole pull request's tier. No head reaches the path rule,
 * as in the delta scope's own check (review-scope.ts): the single-file
 * project-file shortcut never lowers it, and a hook error guards.
 */
export function tierOfDelta(
  repo: string,
  change: OwnChange,
  from: string,
  head: string,
  labels: readonly string[],
  policy: CompiledReviewPolicy = REVIEW_POLICY,
  checkGuarded: (files: string[], head?: string) => boolean = guardedPaths,
): StoredTier | undefined {
  if (change.diff === undefined) return undefined;
  const files = parseGitDiff(change.diff);
  const paths = new Set(change.paths);
  if (
    files.some(
      ({ filename, previousFilename }) =>
        !paths.has(filename) ||
        (previousFilename !== undefined && !paths.has(previousFilename)),
    )
  )
    return undefined;
  // A hook error guards, so it fails closed and never fails the request or
  // the session start that asks.
  let guarded: boolean;
  try {
    guarded = guardedPathOf(repo, files, undefined, policy, checkGuarded);
  } catch {
    guarded = true;
  }
  return {
    ...withLabelRule(
      classifyFiles(files, guarded, policy.isDeclarationPath),
      labelsNeedG6(labels),
    ),
    head,
    from,
  };
}

/**
 * The tier of a head, never below an earlier tier of the same pull request.
 * When the head cannot be read, or `readFiles` is false, the earlier tier
 * stands, or there is none; a label that asks for G6 is deep either way. An
 * earlier delta review's tier judged only its delta, so it is left out.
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
    if (one && one.from === undefined && (!highest || one.tier > highest.tier))
      highest = one;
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
