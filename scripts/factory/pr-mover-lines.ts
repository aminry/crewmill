// The watch lines of the pull request mover (pr-mover.ts) that the watch
// routes (watch-notify.ts) parse, kept free of the mover's imports.

/**
 * `ACTION pr-stalled pr:<n> <state>:<head> <minutes> <tried>`: a state the
 * mover has no action left on, how long it has lasted on the head, and the
 * actions tried, as `<kind>:<result>` with a count past one
 * (`ask:error(2),ask:lost`). To the lead, once per head and state.
 */
export const STALLED_LINE =
  /^ACTION pr-stalled pr:([1-9]\d{0,9}) ([a-z-]{1,20}):([0-9a-f]{40}) (\d{1,7}) ([a-z-]{1,12}:[a-z-]{1,12}(?:\(\d{1,3}\))?(?:,[a-z-]{1,12}:[a-z-]{1,12}(?:\(\d{1,3}\))?){0,7})$/;
