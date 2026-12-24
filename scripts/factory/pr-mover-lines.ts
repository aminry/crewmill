// The watch lines of the pull request mover's routing of a fix (pr-mover.ts,
// build step 3), kept free of the mover's imports so the watch routes
// (watch-notify.ts) can parse them.

/**
 * What a fix is routed for: a gate's CHANGES verdict on the head, or a
 * Self-check that names another head (rule 1's stale head).
 */
export type FixCause = 'g5' | 'g6' | 'self-check';
export const FIX_CAUSES: readonly FixCause[] = ['g5', 'g6', 'self-check'];

/** Why a fix went to the lead rather than a seat. */
export const LEAD_REASONS = [
  'no-seat',
  'not-taken',
  'missed',
  'refused',
  'round-limit',
  'no-issue',
] as const;
export type LeadReason = (typeof LEAD_REASONS)[number];

/** A fix's deadline, to its owner: `<cause>:<head>` and when it ends. */
export const DEADLINE_LINE =
  /^ACTION pr-deadline pr:([1-9]\d{0,9}) (g5|g6|self-check):([0-9a-f]{40}) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z)$/;
/** A fix no seat could take, to the lead: `<cause>:<head>` and why. */
export const UNROUTED_LINE = new RegExp(
  `^ACTION pr-unrouted pr:([1-9]\\d{0,9}) (g5|g6|self-check):([0-9a-f]{40}) (${LEAD_REASONS.join('|')})$`,
);
