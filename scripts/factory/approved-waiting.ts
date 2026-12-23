// A pull request the factory asked Mergify to queue (or that carries the
// `queued` label) whose required queue check ended without success, or never
// ran, waits in Mergify for good with every other check green: one priority
// pull request sat "waiting" over an hour on a cancelled Pre-queue checks job after a workflow
// refresh, and nothing reported it (issue 505). After 20 minutes the watch
// tells its owner, or the lead when no builder owns it, once per head and set
// of conditions. It reads only the collector's state and the factory's own
// queue request record: no GitHub call.
import type { FactoryState } from './fold.ts';
import { queueRequestedAt } from './queue-command.ts';

/** How long a queued head may wait on a dead check before it is reported. */
export const APPROVED_WAITING_MIN = 20;

const DONE = new Set(['landed', 'closed', 'blocked']);

/** `Pre-queue checks: cancelled` as one line token, `Pre-queue_checks=cancelled`. */
const token = (condition: string) => {
  // The state follows the last ": ", since a check name may hold one.
  const cut = condition.lastIndexOf(': ');
  const clean = (part: string) =>
    part.replace(/\s+/g, '_').replace(/[^\w.-]/g, '');
  return cut < 0
    ? clean(condition)
    : `${clean(condition.slice(0, cut))}=${clean(condition.slice(cut + 2))}`;
};

/** The watch reads at most 300 characters of conditions. */
const MAX_CONDITIONS = 300;

/** The tokens that fit, and `more=<n>` for the rest. */
function fitted(tokens: string[]): string {
  const kept: string[] = [];
  for (const [i, one] of tokens.entries()) {
    const rest = tokens.length - i;
    const tail = rest > 1 ? `,more=${rest - 1}` : '';
    if ([...kept, one].join(',').length + tail.length > MAX_CONDITIONS)
      return [...kept, `more=${rest}`].join(',');
    kept.push(one);
  }
  return kept.join(',');
}

/** A token back to `check-success=Pre-queue checks (cancelled)`. */
export function conditionText(tokens: string): string {
  return tokens
    .split(',')
    .map((one) => {
      const [name, state] = one.split('=');
      if (name === 'more') return `${state} more`;
      return `check-success=${(name ?? '').replace(/_/g, ' ')} (${state ?? 'unknown'})`;
    })
    .join(', ');
}

/** `ACTION approved-waiting pr:<n> <head>:<conditions> <minutes>` lines. */
export function approvedWaitingLines(
  state: FactoryState,
  now: Date,
  requestedAt: (number: number, head: string) => number | undefined,
): string[] {
  const lines: string[] = [];
  for (const [key, pr] of Object.entries(state.subjects)) {
    const number = /^pr:([1-9]\d{0,9})$/.exec(key)?.[1];
    if (
      !number ||
      pr.kind !== 'pr' ||
      DONE.has(pr.state ?? '') ||
      pr.fields.draft !== false ||
      // In a queue draft: Mergify took it.
      typeof pr.fields.train === 'string' ||
      typeof pr.sha !== 'string' ||
      !/^[0-9a-f]{40}$/.test(pr.sha)
    )
      continue;
    const dead = pr.fields.queueDeadChecks;
    if (
      !Array.isArray(dead) ||
      !dead.length ||
      !dead.every((one) => typeof one === 'string')
    )
      continue;
    const labels = Array.isArray(pr.fields.labels) ? pr.fields.labels : [];
    const queued = pr.state === 'queued' || labels.includes('queued');
    // Mergify dropped it, and mergify-left already told the owner.
    if (!queued && labels.includes('dequeued')) continue;
    const asked =
      requestedAt(Number(number), pr.sha) ??
      (queued ? Date.parse(pr.since ?? '') : NaN);
    if (!Number.isFinite(asked)) continue;
    // Timed from the later of the request and the check's death, so a check
    // that dies now gets its 20 minutes (a retried cancel recovers in them).
    const died =
      typeof pr.fields.queueDeadSince === 'string'
        ? Date.parse(pr.fields.queueDeadSince)
        : NaN;
    const since = Number.isFinite(died) ? Math.max(asked, died) : asked;
    const minutes = Math.floor((now.getTime() - since) / 60_000);
    if (minutes < APPROVED_WAITING_MIN) continue;
    const conditions = fitted(
      [...new Set((dead as string[]).map(token))].filter(Boolean).sort(),
    );
    if (conditions)
      lines.push(
        `ACTION approved-waiting ${key} ${pr.sha}:${conditions} ${minutes}`,
      );
  }
  return lines;
}

/** The watch's lines, timed from the factory's own queue request record. */
export function queuedWaitingLines(
  root: string,
  state: FactoryState,
  now: Date,
): string[] {
  return approvedWaitingLines(state, now, (number, head) =>
    queueRequestedAt(root, number, head, now.getTime()),
  );
}
