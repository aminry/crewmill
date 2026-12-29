import { parse } from 'yaml';
import { isLandingBase, PRODUCT, PRODUCT_CONFIG_COMMIT } from './project.ts';
import { checkoutGit, PRODUCT_DIR } from './project-bootstrap.ts';

type QueueBlocker =
  | 'conflict'
  | 'mergeability'
  | 'gate'
  | 'checks-failed'
  | 'checks-pending'
  | 'hold'
  | 'base'
  | 'fork'
  | 'closes-partial';

interface QueueCheck {
  name: string;
  app: string;
}

interface CheckRun {
  name?: string;
  app?: string;
  databaseId?: number;
  status?: string;
  conclusion?: string;
  completedAt?: string;
}

function queueRules(checkout: string, base: string) {
  const source = checkoutGit(checkout, 'show', `${base}:.mergify.yml`);
  const config = parse(source, { maxAliasCount: 0 }) as {
    queue_rules?: { queue_conditions?: unknown[] }[];
  };
  return config.queue_rules ?? [];
}

/** A refresh can be omitted only with evidence for every possible rule. */
export function refreshChecks(
  checkout: string,
  base: string,
): { name: string; app?: string }[] {
  return queueRules(checkout, base).flatMap((rule) => {
    if (!Array.isArray(rule.queue_conditions))
      throw new Error('missing queue conditions');
    return rule.queue_conditions.flatMap((condition) => {
      if (typeof condition !== 'string')
        throw new Error('unknown queue condition');
      // The setup wizard emits bare job names. Preserve an explicit
      // publisher whenever the reviewed rule pins one.
      const match = /^check-success\s*=\s*(?:@([a-z0-9-]+)\/)?([^@=].*)$/.exec(
        condition,
      );
      if (match) return [{ app: match[1], name: match[2]! }];
      if (/check-|status-/.test(condition))
        throw new Error('unknown queue check');
      return [];
    });
  });
}

/** The checks every queue rule requires, read from the reviewed base. */
function requiredChecks(): QueueCheck[] | null {
  try {
    const rules = queueRules(PRODUCT_DIR, PRODUCT_CONFIG_COMMIT);
    const [first, ...rest] = rules.map(
      (rule) => new Set(rule.queue_conditions),
    );
    if (!first) return null;
    return [...first].flatMap((condition) => {
      if (
        typeof condition !== 'string' ||
        !rest.every((rule) => rule.has(condition))
      )
        return [];
      const match = /^check-success = @([a-z0-9-]+)\/(.+)$/.exec(condition);
      return match ? [{ app: match[1]!, name: match[2]! }] : [];
    });
  } catch {
    return null;
  }
}

let checks: QueueCheck[] | null | undefined;

/** The latest run of a check, by its database id. */
export const latestRun = (
  runs: CheckRun[],
  app: string | undefined,
  name: string,
) =>
  runs
    .filter(
      (run) => (app === undefined || run.app === app) && run.name === name,
    )
    .reduce<CheckRun | undefined>((latest, run) => {
      if (run.databaseId === undefined) return latest;
      return !latest || run.databaseId > latest.databaseId! ? run : latest;
    }, undefined);

/**
 * The required queue checks Mergify will wait on for good: each one whose
 * latest run ended without success (`<name>: cancelled`), or that has no run
 * while nothing on the head still runs (`<name>: missing`). A conflict, which
 * GitHub runs no checks for, names none.
 */
export function deadQueueChecks(
  mergeable: string | null | undefined,
  runs: CheckRun[],
): string[] | null {
  return deadQueue(mergeable, runs)?.dead ?? null;
}

/**
 * When the checks `deadQueueChecks` names died: the latest completion among
 * them, or for a missing one the latest completion on the head. Null when none
 * is dead or no time is known.
 */
export function deadQueueSince(
  mergeable: string | null | undefined,
  runs: CheckRun[],
): string | null {
  return deadQueue(mergeable, runs)?.since ?? null;
}

function deadQueue(
  mergeable: string | null | undefined,
  runs: CheckRun[],
): { dead: string[]; since: string | null } | null {
  if (checks === undefined) checks = requiredChecks();
  if (!checks?.length) return null;
  if (mergeable === 'CONFLICTING') return { dead: [], since: null };
  // A status context has no status: only a check run can still be running.
  const running = runs.some(
    (run) => run.status !== undefined && run.status !== 'COMPLETED',
  );
  const dead: string[] = [];
  const times: number[] = [];
  const latestCompletion = () =>
    Math.max(
      ...runs
        .map((run) => Date.parse(run.completedAt ?? ''))
        .filter(Number.isFinite),
    );
  for (const { app, name } of checks) {
    if (name === PRODUCT.reviewGates.name) continue;
    const latest = latestRun(runs, app, name);
    if (latest?.status === 'COMPLETED' && latest.conclusion === 'SUCCESS')
      continue;
    if (!latest) {
      if (!running) {
        dead.push(`${name}: missing`);
        times.push(latestCompletion());
      }
    } else if (latest.status === 'COMPLETED') {
      dead.push(`${name}: ${(latest.conclusion ?? 'none').toLowerCase()}`);
      times.push(Date.parse(latest.completedAt ?? ''));
    }
  }
  const known = times.filter(Number.isFinite);
  return {
    dead,
    since: known.length ? new Date(Math.max(...known)).toISOString() : null,
  };
}

export function checkBlockers(
  mergeable: string | null | undefined,
  gatePassed: boolean,
  runs: CheckRun[],
): QueueBlocker[] | null {
  if (checks === undefined) checks = requiredChecks();
  if (!checks?.length) return null;
  const blockers = new Set<QueueBlocker>();
  if (mergeable === 'CONFLICTING') blockers.add('conflict');
  else if (mergeable !== 'MERGEABLE') blockers.add('mergeability');
  if (!gatePassed) blockers.add('gate');
  for (const { app, name } of checks) {
    // The PR-specific Review gates result is already checked by App ID.
    if (name === PRODUCT.reviewGates.name) continue;
    const latest = latestRun(runs, app, name);
    if (latest?.status === 'COMPLETED' && latest.conclusion === 'SUCCESS')
      continue;
    // GitHub starts pull_request workflows after conflict resolution. Until
    // then the ready-only check can be absent or still skipped from a draft run.
    if (
      mergeable === 'CONFLICTING' &&
      app === 'github-actions' &&
      name === 'Pre-queue checks' &&
      (!latest || latest.conclusion === 'SKIPPED')
    )
      continue;
    blockers.add(
      latest?.status === 'COMPLETED' &&
        latest.conclusion &&
        latest.conclusion !== 'SKIPPED' &&
        latest.conclusion !== 'NEUTRAL'
        ? 'checks-failed'
        : 'checks-pending',
    );
  }
  return [...blockers];
}

/** Add the closing-reference blocker (a null list stays null without it). */
export function withClosingBlocker(
  blockers: QueueBlocker[] | null,
  closesPartial: boolean,
): QueueBlocker[] | null {
  return closesPartial ? [...(blockers ?? []), 'closes-partial'] : blockers;
}

export function queueBlockers(
  pull: {
    baseRefName?: string;
    foreignHead: boolean;
    labels: { name: string }[];
  },
  observed: QueueBlocker[] | null | undefined,
): QueueBlocker[] | null {
  const blockers: QueueBlocker[] = [];
  if (pull.baseRefName && !isLandingBase(pull.baseRefName))
    blockers.push('base');
  if (pull.foreignHead) blockers.push('fork');
  if (pull.labels.some(({ name }) => name === 'hold')) blockers.push('hold');
  return blockers.length
    ? [...blockers, ...(observed ?? [])]
    : (observed ?? null);
}

const REASONS: Record<QueueBlocker, string> = {
  conflict: `conflict with ${PRODUCT.base}`,
  mergeability: 'waiting for mergeability',
  gate: 'missing passing review gate',
  'checks-failed': 'failing pre-queue check',
  'checks-pending': 'waiting for pre-queue checks',
  hold: 'hold label',
  base: `targets a branch other than ${PRODUCT.base} or a release branch`,
  fork: 'head is in a fork',
  'closes-partial':
    'GitHub would close a Part-of issue on landing: rephrase the close/fix/resolve wording',
};

export function queueReason(
  blockers: unknown,
  ready: string,
  unknown = ready,
): string {
  if (!Array.isArray(blockers)) return unknown;
  const reasons = blockers.flatMap((blocker: unknown) =>
    typeof blocker === 'string' && Object.hasOwn(REASONS, blocker)
      ? [REASONS[blocker as QueueBlocker]]
      : [],
  );
  return reasons.length ? reasons.join(', ') : ready;
}
