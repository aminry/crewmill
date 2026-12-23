import { issueComments, type IssueComment } from './mergify-landed.ts';
import { PRODUCT } from './project.ts';
import { reviewFacts } from './review-facts.ts';
import { json, type Runner } from './runner.ts';

/**
 * Why a pull request may not be queued because its base changed after the
 * evidence a queue entry relies on, or null when it did not.
 *
 * Approvals, Pre-queue checks and the Review gates check are keyed by head,
 * not by base, and a retarget does not re-run them, so a pull request
 * approved and checked against one base and then retargeted would land a
 * diff nobody checked against the new one (issue 505, release flow).
 * The evidence is the earlier of the head commit's committer date (a lower
 * bound on when its checks ran) and the first G5 or G6 verdict on the pull
 * request at any head (a carried approval reaches back to it).
 * A base change at or after that refuses the queue entry; open a new pull
 * request on the new base instead.
 * One events read per call; the commit and comments are read only when the
 * base changed at all.
 * A failed read throws, so callers refuse.
 */
export function baseChangedAfterEvidence(
  run: Runner,
  number: number,
  head: string,
  comments?: readonly IssueComment[],
): string | null {
  const pages = json<{ event?: unknown; created_at?: unknown }[][]>(run, 'gh', [
    'api',
    `repos/${PRODUCT.repo}/issues/${number}/events?per_page=100`,
    '--paginate',
    '--slurp',
  ]);
  if (!Array.isArray(pages)) throw new Error('unreadable issue events');
  let changed = 0;
  for (const event of pages.flat()) {
    if (event?.event !== 'base_ref_changed') continue;
    const at =
      typeof event.created_at === 'string' ? Date.parse(event.created_at) : NaN;
    if (!Number.isFinite(at)) throw new Error('unreadable base change time');
    changed = Math.max(changed, at);
  }
  if (!changed) return null;
  const commit = json<{ committer?: { date?: unknown } }>(run, 'gh', [
    'api',
    `repos/${PRODUCT.repo}/git/commits/${head}`,
  ]);
  const committed =
    typeof commit.committer?.date === 'string'
      ? Date.parse(commit.committer.date)
      : NaN;
  if (!Number.isFinite(committed)) throw new Error('unreadable head commit');
  const read = comments ?? issueComments(run, number);
  if (!read) throw new Error('could not read comments');
  const verdicts = read
    .filter(({ author }) => author === PRODUCT.owner)
    .filter((comment) => {
      const review = reviewFacts(number, [comment]);
      return review.g5Head !== undefined || review.g6Head !== undefined;
    })
    .map(({ at }) => Date.parse(at))
    .filter(Number.isFinite);
  const evidence = Math.min(committed, ...verdicts);
  return changed >= evidence
    ? `its base changed at ${new Date(changed).toISOString()}, after the head or a review verdict it would land on; open a new pull request on that base`
    : null;
}
