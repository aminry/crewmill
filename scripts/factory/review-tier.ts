// The review tier of a pull request head (issue 4879, item D1 of #4878).
//
// Shadow mode: the tier says how deep a review the change would need under the
// owner's draft policy, and nothing in the factory acts on it yet. It is a pure
// function of the changed files, their patches, the labels and what the product
// says about the paths, so the collector, the review request and the replay all
// compute the same tier from the same facts.
//
//   3 deep      a guarded or protected path (which covers CI config and
//               migrations), a needs-g6 or risk label, a weakened assertion,
//               over 1000 changed lines or over 15 files
//   2 standard  not deep, over 100 changed lines or over 5 files
//   1 light     everything else
//
// A pull request's tier only goes up while it lives: a later head that is
// smaller than an earlier one keeps the earlier tier (`raiseTier`).
export type ReviewTier = 1 | 2 | 3;

export const TIER_NAMES: Readonly<Record<ReviewTier, string>> = {
  1: 'light',
  2: 'standard',
  3: 'deep',
};

/** More than this many changed lines, or files, makes a change deep. */
export const DEEP_LINES = 1000;
export const DEEP_FILES = 15;
/** More than this many changed lines, or files, makes a change standard. */
export const STANDARD_LINES = 100;
export const STANDARD_FILES = 5;
/** This many removed assertion lines weaken the tests on their own. */
export const REMOVED_ASSERTIONS = 5;

export interface TierFile {
  filename: string;
  previousFilename?: string;
  additions: number;
  deletions: number;
  /** The unified diff body from the first hunk; missing for binary or huge files. */
  patch?: string | null;
}

export interface TierInput {
  files: readonly TierFile[];
  /** Whether a label asks for G6: `needs-g6` or one of the `risk:` family (`labelsNeedG6`). */
  labelNeedsG6: boolean;
  /**
   * Whether the product's path rule guards a changed path: G6 paths (auth,
   * billing, sharing, the factory and so on), migrations, and the protected
   * paths CI, the deploy and the queue run from (`guardedPaths`).
   */
  guardedPath: boolean;
}

export interface TierResult {
  tier: ReviewTier;
  reasons: string[];
}

/** A tier as kept in review facts and on review rows. */
export interface StoredTier extends TierResult {
  /** The head whose files set this tier. */
  head: string;
}

const TEST_PATH =
  /(?:^|\/)(?:tests?|__tests__|e2e|specs?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.(?:test|spec)\.[a-z]+$/;
const DOC_PATH = /\.mdx?$/i;

/** A line that asserts: expect/assert calls, matchers and `should`. */
const ASSERTION =
  /\b(?:expect|assert\w*)\s*[.(]|\.to[A-Z]\w*\s*\(|\.should\b|\bt\.(?:is|true|false|deepEqual|not)\s*\(/;
/** Skipped, focused or known-broken tests, and the old `x` and `f` spellings. */
const SKIP =
  /\.(?:skip|only|fixme)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/;
/** A file that holds limits and nothing else: any line it changes is a limit changed. */
const LIMIT_FILE =
  /(?:^|\/)(?:budgets?|thresholds?|tolerances?|caps?)(?:\/|\.|-)/i;
/** A line that sets or names a limit the checks hold: tolerance, threshold, retries, budget or cap. */
const LIMIT = /\b(?:tolerance|threshold|retries|budget|cap|maxDiffPixels)\b/i;

export const isTestFile = (path: string) => TEST_PATH.test(path);

interface PatchLines {
  added: string[];
  removed: string[];
}

function patchLines(patch: string | null | undefined): PatchLines | null {
  if (typeof patch !== 'string') return null;
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  return { added, removed };
}

/** What the patches say about the checks, counted and not yet judged. */
export interface WeakeningFacts {
  /** Assertion lines added and removed in test files. */
  addedAssertions: number;
  removedAssertions: number;
  /** Test files that add a skip, only or fixme. */
  skipFiles: number;
  /** Files with a tolerance, threshold, retries, budget or cap line added or removed. */
  limitFiles: number;
}

/** What the changed files say, before any rule judges them. */
export interface ChangeFacts {
  /** Lines added plus lines removed, as GitHub counts a pull request's changes. */
  lines: number;
  files: number;
  guardedPath: boolean;
  weakening: WeakeningFacts;
}

/** Count the assertions, skips and limit lines the patches add and remove. */
export function weakeningFacts(files: readonly TierFile[]): WeakeningFacts {
  let addedAssertions = 0;
  let removedAssertions = 0;
  let skipFiles = 0;
  let limitFiles = 0;
  for (const file of files) {
    const test = isTestFile(file.filename);
    const lines = patchLines(file.patch);
    // GitHub leaves out the patch of a binary or very large file.
    if (!lines) continue;
    if (test) {
      addedAssertions += lines.added.filter((line) =>
        ASSERTION.test(line),
      ).length;
      removedAssertions += lines.removed.filter((line) =>
        ASSERTION.test(line),
      ).length;
      if (lines.added.some((line) => SKIP.test(line))) skipFiles += 1;
    }
    if (
      !DOC_PATH.test(file.filename) &&
      (LIMIT_FILE.test(file.filename)
        ? lines.added.length + lines.removed.length > 0
        : [...lines.added, ...lines.removed].some((line) => LIMIT.test(line)))
    )
      limitFiles += 1;
  }
  return { addedAssertions, removedAssertions, skipFiles, limitFiles };
}

const plural = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;

/**
 * Why the checks count as weakened, by the owner's four rules: more assertion
 * lines removed than added in test files; five or more removed; a skip, only
 * or fixme added; a tolerance, threshold, retries, budget or cap line added or
 * removed in any file but Markdown. Empty when they are not.
 */
export function weakeningReasons(facts: WeakeningFacts): string[] {
  const { addedAssertions, removedAssertions, skipFiles, limitFiles } = facts;
  const reasons: string[] = [];
  if (removedAssertions > addedAssertions)
    reasons.push(
      `assertions weakened: ${removedAssertions} assertion lines removed, ${addedAssertions} added in test files`,
    );
  else if (removedAssertions >= REMOVED_ASSERTIONS)
    reasons.push(
      `assertions weakened: ${removedAssertions} assertion lines removed (${REMOVED_ASSERTIONS} or more)`,
    );
  if (skipFiles)
    reasons.push(
      `assertions weakened: skip, only or fixme added in ${plural(skipFiles)}`,
    );
  if (limitFiles)
    reasons.push(
      `assertions weakened: a tolerance, threshold, retries, budget or cap line changed in ${plural(limitFiles)}`,
    );
  return reasons;
}

export const LABEL_REASON = 'needs-g6 or risk label';

export function changeFacts(
  fileList: readonly TierFile[],
  guardedPath: boolean,
): ChangeFacts {
  return {
    lines: fileList.reduce(
      (sum, file) => sum + file.additions + file.deletions,
      0,
    ),
    files: fileList.length,
    guardedPath,
    weakening: weakeningFacts(fileList),
  };
}

/**
 * What the facts of a change say, before the labels: the part of the tier
 * that stays the same for a head however its labels change.
 */
export function tierOfFacts(facts: ChangeFacts): TierResult {
  const { lines, files, guardedPath } = facts;
  const deep: string[] = [];
  if (guardedPath) deep.push('guarded, protected, CI or migration path');
  deep.push(...weakeningReasons(facts.weakening));
  if (lines > DEEP_LINES)
    deep.push(`${lines} changed lines (over ${DEEP_LINES})`);
  if (files > DEEP_FILES) deep.push(`${files} files (over ${DEEP_FILES})`);
  if (deep.length) return { tier: 3, reasons: deep };
  const standard: string[] = [];
  if (lines > STANDARD_LINES)
    standard.push(`${lines} changed lines (over ${STANDARD_LINES})`);
  if (files > STANDARD_FILES)
    standard.push(`${files} files (over ${STANDARD_FILES})`);
  if (standard.length) return { tier: 2, reasons: standard };
  return {
    tier: 1,
    reasons: [`${lines} changed lines in ${files} files, nothing guarded`],
  };
}

/** The tier of the changed files and the path rule, before the labels. */
export const classifyFiles = (
  files: readonly TierFile[],
  guardedPath: boolean,
): TierResult => tierOfFacts(changeFacts(files, guardedPath));

/** A label that asks for G6 makes any change deep. */
export function withLabelRule(
  result: TierResult,
  labelNeedsG6: boolean,
): TierResult {
  if (!labelNeedsG6) return result;
  return {
    tier: 3,
    reasons: [LABEL_REASON, ...(result.tier === 3 ? result.reasons : [])],
  };
}

/**
 * What a label alone says when the files could not be read: deep for a label
 * that asks for G6, and nothing known otherwise.
 */
export const tierOfLabels = (labelNeedsG6: boolean): TierResult | undefined =>
  labelNeedsG6 ? { tier: 3, reasons: [LABEL_REASON] } : undefined;

export const classifyReviewTier = (input: TierInput): TierResult =>
  withLabelRule(
    classifyFiles(input.files, input.guardedPath),
    input.labelNeedsG6,
  );

/** A stored tier that has not been damaged on its way through the ledger. */
export function readStoredTier(value: unknown): StoredTier | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { tier, reasons, head } = value as Partial<StoredTier>;
  if (
    (tier !== 1 && tier !== 2 && tier !== 3) ||
    typeof head !== 'string' ||
    !/^[0-9a-f]{40}$/.test(head) ||
    !Array.isArray(reasons) ||
    reasons.some((reason) => typeof reason !== 'string')
  )
    return undefined;
  return {
    tier,
    reasons: reasons.slice(0, 12).map((r) => r.slice(0, 300)),
    head,
  };
}

/**
 * The tier of a head, never below what an earlier head of the same pull
 * request had. A smaller later head keeps the earlier head's tier and reasons.
 */
export function raiseTier(
  previous: StoredTier | undefined,
  current: StoredTier,
): StoredTier {
  return previous && previous.tier > current.tier ? previous : current;
}
