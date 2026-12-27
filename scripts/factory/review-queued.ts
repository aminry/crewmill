// The `review-queued` watch line: a final review request that stays queued
// past the project's `notices.reviewQueuedMin` goes to the lead with why it
// waits and how long it has waited (issue 56). The lines are made from the
// review queue and the last dispatch pass (review-dispatch.ts); this module
// only writes and reads them, with no runtime imports, so the watch's sender
// (watch-notify.ts) can read a line without loading the review queue.

export const REVIEW_QUEUED_KIND = 'review-queued';

/**
 * Why a queued review has not started: every slot of its gate is in use, the
 * installation's session cap is reached, no suitable host has a free turn,
 * no provider account has room for its
 * gate, the runtime's supervisor is not running, its session start failed and
 * waits to be retried, no dispatch pass ran recently, or the last pass
 * recorded no reason.
 */
export type ReviewQueuedReason =
  | 'slots'
  | 'cap'
  | 'hosts'
  | 'accounts'
  | 'supervisor'
  | 'retry'
  | 'dispatch'
  | 'unknown';

export interface ReviewQueuedLine {
  id: string;
  reason: ReviewQueuedReason;
  minutes: number;
  reviewer: 'g5' | 'g6';
  repo: string;
  number: number;
  head: string;
  /** The slot limit for `slots`, `<running>/<limit>` for `cap`. */
  detail?: string;
}

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const REASON = 'slots|cap|accounts|hosts|supervisor|retry|dispatch|unknown';
const REPO = '[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}';
const DETAIL = '\\d{1,4}(?:/\\d{1,4})?';
const LINE = new RegExp(
  `^ACTION ${REVIEW_QUEUED_KIND} review:(${UUID}) (${REASON}) (\\d{1,9}) (g5|g6) (${REPO})#([1-9]\\d{0,9}) ([0-9a-f]{40})(?: (${DETAIL}))?$`,
);

/**
 * `ACTION review-queued review:<id> <reason> <minutes> <gate> <repo>#<n> <head> [<detail>]`.
 * The watch keys a line by its subject and reason (watch-notify.ts `lineKey`),
 * so the lead is told once per request and again when the reason changes.
 */
export function reviewQueuedLine(line: ReviewQueuedLine): string {
  return `ACTION ${REVIEW_QUEUED_KIND} review:${line.id} ${line.reason} ${line.minutes} ${line.reviewer} ${line.repo}#${line.number} ${line.head}${line.detail ? ` ${line.detail}` : ''}`;
}

export function parseReviewQueuedLine(
  line: string,
): ReviewQueuedLine | undefined {
  const match = LINE.exec(line);
  if (!match) return undefined;
  const [, id, reason, minutes, reviewer, repo, number, head, detail] = match;
  return {
    id: id!,
    reason: reason as ReviewQueuedReason,
    minutes: Number(minutes),
    reviewer: reviewer as 'g5' | 'g6',
    repo: repo!,
    number: Number(number),
    head: head!,
    ...(detail ? { detail } : {}),
  };
}

function why(line: ReviewQueuedLine): string {
  const gate = line.reviewer.toUpperCase();
  switch (line.reason) {
    case 'slots':
      return `all ${line.detail ?? 'its'} ${gate} review slots are in use (reviewSessions in crewmill config sets the limit)`;
    case 'cap':
      return `the installation session cap is reached${line.detail ? ` (${line.detail} sessions)` : ''}`;
    case 'hosts':
      return `no reachable review host has a free slot for a ${gate} provider (crewmill status shows the free slots)`;
    case 'accounts':
      return `no provider account has room for ${gate} (crewmill status shows the capacity)`;
    case 'supervisor':
      return 'the standalone supervisor is not running, so no review session starts (agents/install.sh on; its log is agents.log)';
    case 'retry':
      return 'its session start failed and waits to be retried';
    case 'dispatch':
      return 'no review dispatch pass ran recently: the review job and the recycle pass look down';
    case 'unknown':
      return 'the last dispatch pass recorded no reason';
  }
}

/** What the lead reads after the line: the request, its wait and why. */
export function reviewQueuedHint(text: string): string | undefined {
  const line = parseReviewQueuedLine(text);
  if (!line) return undefined;
  const target = `${line.repo.slice(line.repo.indexOf('/') + 1)}#${line.number}`;
  return `the ${line.reviewer.toUpperCase()} review of ${target} at ${line.head.slice(0, 9)} has waited ${line.minutes} min in the review queue: ${why(line)}. The builder is not told; crewmill status shows the queue`;
}
