// What the lead decides for each cause fresh dispatch names for skipping an
// issue (claims.ts `claimProblem`, task-runner.ts `startProblem`). Fixed words
// only, so the watch can send them (watch-notify.ts) and an escalation can
// name them (priority-skips.ts). Free of imports, so either can read it.

/** A cause code `startProblem` returns. */
export const START_CAUSE = /^[a-z][a-z-]{0,15}$/;

export const START_DECIDE: Readonly<Record<string, string>> = {
  role: 'relabel it with a builder role or close it',
  'no-role': 'add a builder role label or close it',
  backlog: 'put it back on the backlog or close it',
  done: 'close it, or file what is still to do as a new issue',
  bundle: 'fix or free its bundle members, or split the bundle',
  depends: 'finish or drop its plan dependencies',
  waits: 'land or drop what it waits for, or remove the wait',
  waves: 'set task.startWaves to allow starts again',
  'no-wave': 'add a wave label task.startWaves lists, or close it',
  paused: 'wait for main to go green or clear the main health pause',
  slot: 'check its role, area and needs labels against the builder seats',
};

/** What the lead decides for a cause, in fixed words. */
export const startDecision = (cause: string): string =>
  (Object.hasOwn(START_DECIDE, cause) ? START_DECIDE[cause] : undefined) ??
  'unblock it or close it';
