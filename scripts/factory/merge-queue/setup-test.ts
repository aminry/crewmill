// The merge-queue setup step's test pull request (setup/steps/merge-queue.ts),
// as both the step and the merge job recognize it: a pull request from the
// repository's own `factory/merge-queue-test-<12 hex>` branch whose only change
// is the marker file, added or edited in place. The step admits it to GitHub's
// merge queue to test the queue; the merge job leaves it there and does not
// audit its landing, since its only change is a file nothing reads.

/** The branch prefix of the step's test pull requests. */
export const SETUP_TEST_BRANCH_PREFIX = 'factory/merge-queue-test-';

/** The one file a test pull request changes. */
export const SETUP_TEST_MARKER_PATH = '.github/merge-queue-test.md';

const BRANCH = /^factory\/merge-queue-test-[0-9a-f]{12}$/;

/** Whether a branch name is one of the step's test branches. */
export function isSetupTestBranch(ref: unknown): boolean {
  return typeof ref === 'string' && BRANCH.test(ref);
}

/**
 * Whether a pull request's changed files (GitHub's `pulls/<n>/files` rows) are
 * the marker alone, added or edited in place: a rename onto its path would
 * land the deletion of the file it came from.
 */
export function onlySetupMarker(files: unknown): boolean {
  if (!Array.isArray(files) || files.length !== 1) return false;
  const [file] = files as unknown[];
  if (file === null || typeof file !== 'object') return false;
  const row = file as Record<string, unknown>;
  return (
    row.filename === SETUP_TEST_MARKER_PATH &&
    (row.status === 'added' || row.status === 'modified') &&
    row.previous_filename === undefined
  );
}
