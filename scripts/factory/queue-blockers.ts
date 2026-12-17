import { parse } from 'yaml';
import { PRODUCT, PRODUCT_CONFIG_COMMIT } from './project.ts';
import { checkoutGit, PRODUCT_DIR } from './project-bootstrap.ts';

type QueueBlocker =
  | 'conflict'
  | 'mergeability'
  | 'gate'
  | 'checks-failed'
  | 'checks-pending'
  | 'hold'
  | 'base'
  | 'fork';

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
}

/** The checks every queue rule requires, read from the reviewed base. */
function requiredChecks(): QueueCheck[] | null {
  try {
    const source = checkoutGit(
      PRODUCT_DIR,
      'show',
      `${PRODUCT_CONFIG_COMMIT}:.mergify.yml`,
    );
    const config = parse(source, { maxAliasCount: 0 }) as {
      queue_rules?: { queue_conditions?: unknown[] }[];
    };
    const rules = config.queue_rules ?? [];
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
    const latest = runs
      .filter((run) => run.app === app && run.name === name)
      .reduce<CheckRun | undefined>((latest, run) => {
        if (run.databaseId === undefined) return latest;
        return !latest || run.databaseId > latest.databaseId! ? run : latest;
      }, undefined);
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

export function queueBlockers(
  pull: {
    baseRefName?: string;
    foreignHead: boolean;
    labels: { name: string }[];
  },
  observed: QueueBlocker[] | null | undefined,
): QueueBlocker[] | null {
  const blockers: QueueBlocker[] = [];
  if (pull.baseRefName && pull.baseRefName !== PRODUCT.base)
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
  base: `targets a branch other than ${PRODUCT.base}`,
  fork: 'head is in a fork',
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
