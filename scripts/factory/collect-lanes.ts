import { actions } from './collectors/actions.ts';
import { backlog } from './collectors/backlog.ts';
import { deploys } from './collectors/deploys.ts';
import { escapes } from './collectors/escapes.ts';
import { reviewTier } from './collectors/review-tier.ts';
import { queueRuns } from './queue-runs.ts';

// These observers use the starting fold and keep separate caches. Hooks stay
// in one lane: they may need to advance their reviewed product checkout.
// GitHub (owner repairs), desk issues (label/answer writes), and the local
// plan/history reads run on the parent, with the latter after the hooks.
// The backlog reads the checkout too: `git log origin/<base>` (proof.ts
// readMain), when a landing names an open prerequisite. It is read-only and a
// ref read is atomic, so a hook advancing the checkout at once costs at most
// one pass of lag against the plan collector.
export const COLLECT_LANES = [
  [actions, deploys],
  [reviewTier, queueRuns, backlog, escapes],
];
