// The pull request mover's stalled report (issue 3, build step 6): whether
// the mover has any action of its own left on a pull request's state, and
// the `pr-stalled` line for the lead once it has none. Pure: pr-mover.ts
// reads the facts, records the report before it gives the line to the
// routes, and holds it for a pull request a lead decision holds.
import type { MoverAction, MoverRecord } from './pr-mover.ts';
import { STALLED_LINE } from './pr-mover-lines.ts';

const lastOf = (actions: readonly MoverAction[], kind: MoverAction['kind']) =>
  actions.filter((one) => one.kind === kind).at(-1);

/**
 * Whether a failed or lost ask may be made again: fewer than `attempts`
 * asks on the head. The mover's ask path and the stalled report share it.
 */
export const retryable = (
  ask: MoverAction | undefined,
  actions: readonly MoverAction[],
  attempts: number,
) =>
  (ask?.result === 'error' || ask?.result === 'lost') &&
  actions.filter((one) => one.kind === 'ask').length < attempts;

/**
 * What the pass tried on this head, as the stalled line names it, once it
 * has no action of its own left in this state; undefined while one is left,
 * or when it took none in this state. `attempts` is how many tries a failed
 * action gets on a head.
 *
 * - `review-owed` (a draft): the last ask was refused, found none owed, was
 *   made and its review ended with no verdict, or failed or was lost
 *   `attempts` times.
 * - `review-blocked` (a draft): the owner was told what the Self-check lacks,
 *   and no ask is left to make again; the pass only reads the body after
 *   that.
 * - `approved-dirty`: the owner was told to merge the base, or the scratch
 *   merge found the head clean `attempts` times while GitHub still calls it
 *   conflicting (`merge-check:clean`).
 * - `approved-waiting`: the pass marked the draft ready, or its marks failed
 *   or were lost `attempts` times.
 *
 * The other states' actions are another pass's or another build step's: the
 * review-ready pass asks a ready pull request's review, the review-queued
 * notice tells the lead of a stuck review (`in-review`), build step 3 routes
 * a `CHANGES` fix (`changes`) and a stale `Head:` line (a `tell` that
 * `stated` another head, with no ask since) to a seat with a deadline and
 * tells the lead itself (`pr-unrouted`) when none takes it, wherever it
 * routes fixes at all (`routed`), and the pass has no action yet on
 * `draft-red`. An approved pull request whose owner is
 * live, or gone (the hand-off passes give it to a seat), was not the pass's
 * to act on, so it tried nothing and reports nothing.
 */
export function stalledTried(
  record: Pick<MoverRecord, 'state' | 'actions' | 'skip' | 'mergedClean'>,
  draft: boolean,
  attempts: number,
  routed = false,
): string | undefined {
  if (record.skip !== undefined) return undefined;
  const { actions } = record;
  const ask = lastOf(actions, 'ask');
  const extra: string[] = [];
  const told = lastOf(actions, 'tell');
  if (
    routed &&
    record.state === 'review-blocked' &&
    told?.stated !== undefined &&
    !actions
      .slice(actions.lastIndexOf(told) + 1)
      .some((one) => one.kind === 'ask')
  )
    return undefined;
  if (record.state === 'review-owed' || record.state === 'review-blocked') {
    // An ask under way, or one to be made again, is an action left.
    if (!draft || (ask && (!ask.result || retryable(ask, actions, attempts))))
      return undefined;
    if (record.state === 'review-owed' ? !ask : !told) return undefined;
  } else if (record.state === 'approved-dirty') {
    const clean = record.mergedClean ?? 0;
    if (!lastOf(actions, 'merge-base') && clean < attempts) return undefined;
    if (clean) extra.push(`merge-check:clean${clean > 1 ? `(${clean})` : ''}`);
  } else if (record.state === 'approved-waiting') {
    const tried = actions.filter((one) => one.kind === 'ready');
    const last = tried.at(-1);
    // A mark under way, or a failed or lost one to be made again, is an
    // action left.
    if (
      !last?.result ||
      ((last.result === 'error' || last.result === 'lost') &&
        tried.length < attempts)
    )
      return undefined;
  } else return undefined;
  const counts = new Map<string, number>();
  for (const one of actions)
    if (one.kind !== 'stalled') {
      const key = `${one.kind}:${one.result ?? 'none'}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  return [
    ...[...counts].map(([key, count]) =>
      count > 1 ? `${key}(${count})` : key,
    ),
    ...extra,
  ]
    .slice(0, 8)
    .join(',');
}

/**
 * The `pr-stalled` line for this record, once its state has lasted twice
 * `limit` on the head, at least `limit` has passed since the pass's last
 * action (and its last scratch merge), and the pass has no action left;
 * undefined before then. The line is built only from validated tokens and
 * checked against STALLED_LINE.
 */
export function stalledLine(
  record: Pick<
    MoverRecord,
    'state' | 'since' | 'head' | 'actions' | 'skip' | 'mergedAt' | 'mergedClean'
  >,
  facts: {
    number: number;
    limit: number;
    now: number;
    draft: boolean;
    attempts: number;
    /** Whether build step 3 routes this pull request's fixes. */
    routed: boolean;
  },
): { line: string; minutes: number; tried: string } | undefined {
  const { limit, now } = facts;
  const age = now - Date.parse(record.since);
  const last = record.actions.at(-1);
  if (
    !(limit > 0) ||
    !(age >= 2 * limit) ||
    (last !== undefined && now - Date.parse(last.at) < limit) ||
    (record.mergedAt !== undefined && now - Date.parse(record.mergedAt) < limit)
  )
    return undefined;
  const tried = stalledTried(record, facts.draft, facts.attempts, facts.routed);
  if (tried === undefined) return undefined;
  const minutes = Math.floor(age / 60_000);
  const line = `ACTION pr-stalled pr:${facts.number} ${record.state}:${record.head} ${minutes} ${tried}`;
  return STALLED_LINE.test(line) ? { line, minutes, tried } : undefined;
}
