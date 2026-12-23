// Fold-in hold (issue 505): an approval whose findings include `[fold-in]`
// items is still an approval, but those items belong in the pull request
// before it lands. Neither auto-queue nor the factory merge job queues the
// exact head such an approval names. A newer head ends the hold (its approval
// carries or is given again, and a newer verdict can list fold-ins of its
// own), and so does a release from the lead on that exact head: a
// `land-as-is <sha>: fold-ins deferred` comment that `crewmill land-as-is`
// posts, which only the lead's session or the owner's shell may run. A
// release defers only the fold-ins of the verdicts posted before it: a later
// verdict's items are ones the lead has not seen.
//
// Every session posts as the same GitHub account, so a release is read only
// from that account's comments and only in the command's exact form; like
// `--extra-round`, this keeps a builder's request to the lead's decision and
// is no security boundary.

const SHA = /^[0-9a-f]{40}$/;

/**
 * A finding line with the `[fold-in]` disposition after its `[new]`,
 * `[repeat]` or `[miss]` tag, as the reviewer prompt asks for.
 */
const FOLD_IN =
  /^[ \t]*(?:[-*]|\d{1,3}[.)])[ \t]+(?:\*\*)?\[(?:new|repeat|miss)\](?:\*\*)?[ \t]+(?:\*\*)?\[fold-in\]/gim;

/** How many findings of a verdict are `[fold-in]` items. */
export const foldInCount = (body: string) => [...body.matchAll(FOLD_IN)].length;

export const RELEASE_TEXT = (head: string) =>
  `land-as-is ${head}: fold-ins deferred`;

const releaseMarker = (head: string) => `<!-- factory-land-as-is: ${head} -->`;

/** The comment `crewmill land-as-is` posts on the pull request. */
export function releaseComment(head: string, reason?: string): string {
  if (!SHA.test(head)) throw new Error(`not a full commit id: ${head}`);
  const why = reason?.trim();
  return `${RELEASE_TEXT(head)}${why ? `\n\n${why}` : ''}\n\n${releaseMarker(head)}`;
}

/**
 * Whether one comment releases `head`: it starts with the release text for
 * that head and carries the factory's marker for it, so a verdict that quotes
 * a release, or a release of another head, releases nothing.
 */
export function releases(body: string, head: string): boolean {
  if (!SHA.test(head)) return false;
  const text = body.replace(/\r\n/g, '\n');
  return (
    text.split('\n', 1)[0]!.trimEnd() === RELEASE_TEXT(head) &&
    text.split('\n').some((line) => line.trimEnd() === releaseMarker(head))
  );
}

export interface FoldInReview {
  head: string;
  reviewer: string;
  word: string;
  /** The verdict's `[fold-in]` findings, when it lists any. */
  foldIns?: number;
  /** Set when the lead released this head after this verdict, deferring its fold-ins. */
  foldInsDeferred?: true;
}

/**
 * The latest approvals on `head` that list fold-in items still to push, unless
 * the lead released that head. Empty means nothing holds the head.
 */
export function pendingFoldIns<T extends FoldInReview>(
  reviews: readonly T[],
  head: string,
): T[] {
  return reviews.filter(
    (review) =>
      review.head === head &&
      review.word === 'APPROVE' &&
      Number.isSafeInteger(review.foldIns) &&
      review.foldIns! > 0 &&
      review.foldInsDeferred !== true,
  );
}

/** What a held head waits for, as the owner and `crewmill status` read it. */
export const foldInReason = (reviews: readonly FoldInReview[]) =>
  `approved, fold-ins pending: ${reviews.map(({ reviewer, foldIns }) => `${foldIns} from ${reviewer}`).join(', ')}`;

export const foldInNotice = (
  number: number,
  head: string,
  reviews: readonly FoldInReview[],
) =>
  `#${number} at ${head} is ${foldInReason(reviews)}, so it is not queued. Push the fold-in items; the new head is queued once its approval carries or is given again. If the lead defers them, the lead runs crewmill land-as-is on this exact head.`;
