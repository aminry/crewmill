/**
 * A reason as `crewmill status` counts it: the same for every workspace kept
 * for the same cause, so a PR number stays in the log line only.
 */
export function waitingReason(reason: string): string {
  return reason
    .replace(/\b(open|merged|closed) PR #\d+/g, 'an $1 PR')
    .replace(/\ban (merged|closed) PR/g, 'a $1 PR');
}
