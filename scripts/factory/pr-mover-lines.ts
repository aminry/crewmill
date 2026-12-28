// The watch lines of the pull request mover (pr-mover.ts) that the watch
// routes (watch-notify.ts) parse, kept free of the mover's imports: the
// routing of a fix (build step 3) and the stalled report.

/**
 * What a fix is routed for: a gate's CHANGES verdict on the head, or a
 * Self-check that names another head (rule 1's stale head).
 */
export type FixCause = 'g5' | 'g6' | 'self-check' | 'draft-red' | 'dequeue';
export const FIX_CAUSES: readonly FixCause[] = [
  'g5',
  'g6',
  'self-check',
  'draft-red',
  'dequeue',
];

/**
 * Why a fix went to the lead rather than a seat. `no-room` is the one that
 * does not end the routing: a free seat the task runner could not start yet
 * (a session cap, a hold on fresh starts), so later passes hand the fix over
 * once one can start.
 */
export const LEAD_REASONS = [
  'no-seat',
  'no-room',
  'not-taken',
  'missed',
  'refused',
  'round-limit',
  'no-issue',
] as const;
export type LeadReason = (typeof LEAD_REASONS)[number];

/** A fix's deadline, to its owner: `<cause>:<head>` and when it ends. */
export const DEADLINE_LINE =
  /^ACTION pr-deadline pr:([1-9]\d{0,9}) (g5|g6|self-check|draft-red|dequeue):([0-9a-f]{40}) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z)$/;
/** A fix no seat could take, to the lead: `<cause>:<head>` and why. */
export const UNROUTED_LINE = new RegExp(
  `^ACTION pr-unrouted pr:([1-9]\\d{0,9}) (g5|g6|self-check|draft-red|dequeue):([0-9a-f]{40}) (${LEAD_REASONS.join('|')})$`,
);

/**
 * `ACTION pr-stalled pr:<n> <state>:<head> <minutes> <tried>`: a state the
 * mover has no action left on, how long it has lasted on the head, and the
 * actions tried, as `<kind>:<result>` with a count past one
 * (`ask:error(2),ask:lost`). To the lead, once per head and state.
 */
export const STALLED_LINE =
  /^ACTION pr-stalled pr:([1-9]\d{0,9}) ([a-z-]{1,20}):([0-9a-f]{40}) (\d{1,7}) ([a-z-]{1,12}:[a-z-]{1,12}(?:\(\d{1,3}\))?(?:,[a-z-]{1,12}:[a-z-]{1,12}(?:\(\d{1,3}\))?){0,7})$/;
