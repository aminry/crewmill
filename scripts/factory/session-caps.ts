// Installation and project session caps shared between the builder task runner
// (recycle.ts) and the review session dispatcher (review-runner.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type LockOptions, withLock } from './lock.ts';
import { ensureRoot, sharedRoot, type Paths } from './log.ts';
import { REVIEW_LABEL } from './project-roles.ts';
import type { ReviewRequest } from './review-request.ts';
import { writePrivate } from './seat-state.ts';

export const PARENT_LABEL = 'paseo.parent-agent-id';

/**
 * Whether a session is a child of another (a task worker, a helper). An empty
 * parent label is no parent: Paseo cannot remove a label, so a session a lead
 * started by hand is made top-level by setting it to "". Any agent with Paseo
 * access can write labels, so the label is no authority: seat and PR checks
 * bind to the roster's session id.
 */
export const hasParent = (labels: Record<string, string> | undefined) =>
  !!labels?.[PARENT_LABEL];
const REVIEW_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Shared lock under `sharedRoot(paths)` serializing capped fresh builder and
 * review launches across concurrent jobs and sibling projects (issue 378).
 *
 * Strict lock ordering (outer -> inner; never inverted, preventing deadlock):
 *   1. `<project>/recycle.lock`
 *   2. `<project>/review-dispatch.lock` (or `<project>/roster.lock`)
 *   3. `<sharedRoot>/installation-launch.lock`
 *   4. `<project>/review-sessions.lock` or `<project>/seat-state.lock` (leaf)
 *
 * Callers must finish slow GitHub API reads and workspace creation before
 * taking this lock, so a live holder runs only a fresh `paseo ls`, cap check,
 * `paseo run --no-wait`, and quick local state update.
 */
export const INSTALLATION_LAUNCH_LOCK = 'installation-launch.lock';

/**
 * Short-lived record of recently launched sessions written under
 * `installation-launch.lock` in `sharedRoot(paths)`. Guarantees concurrent
 * jobs and sibling projects still count a just-started or unconfirmed session
 * even if `paseo ls --json --background` lags behind `paseo run --no-wait`.
 */
export const INSTALLATION_LAUNCHES_FILE = 'installation-launches.json';

/** How long a pending launch record counts before expiring if never listed. */
export const PENDING_LAUNCH_TTL_MS = 60_000;

export interface PendingLaunch {
  /** Agent UUID returned by `paseo run --no-wait`, or omitted for unconfirmed launches. */
  id?: string;
  kind: 'builder' | 'review';
  team: string;
  role: string;
  at: string;
}

const isPendingLaunch = (
  value: unknown,
  nowMs: number,
): value is PendingLaunch => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<PendingLaunch>;
  if (item.kind !== 'builder' && item.kind !== 'review') return false;
  if (typeof item.team !== 'string' || !item.team) return false;
  if (typeof item.role !== 'string' || !item.role) return false;
  if (item.id !== undefined && !REVIEW_UUID.test(item.id)) return false;
  if (typeof item.at !== 'string') return false;
  const atMs = Date.parse(item.at);
  return (
    Number.isFinite(atMs) &&
    nowMs - atMs <= PENDING_LAUNCH_TTL_MS &&
    atMs <= nowMs + PENDING_LAUNCH_TTL_MS
  );
};

/** Read non-expired pending launches under `sharedRoot(paths)`. Malformed files read as empty. */
export function readPendingLaunches(
  paths: Paths,
  nowMs: number,
  env: NodeJS.ProcessEnv = process.env,
): PendingLaunch[] {
  let raw: unknown;
  try {
    raw = JSON.parse(
      readFileSync(
        join(sharedRoot(paths, env), INSTALLATION_LAUNCHES_FILE),
        'utf8',
      ),
    );
  } catch {
    return [];
  }
  return Array.isArray(raw)
    ? raw.filter((one): one is PendingLaunch => isPendingLaunch(one, nowMs))
    : [];
}

/**
 * Record one launch (confirmed with UUID or unconfirmed without) in
 * `sharedRoot(paths)/installation-launches.json`, pruning expired entries and
 * entries already present in `liveAgents`. Must be called while holding
 * `installation-launch.lock`.
 */
export function recordPendingLaunch(
  paths: Paths,
  launch: PendingLaunch,
  liveAgents: readonly CapAgent[],
  nowMs: number,
  env: NodeJS.ProcessEnv = process.env,
) {
  const shared = sharedRoot(paths, env);
  ensureRoot({ ...paths, root: shared });
  const listedIds = new Set(liveAgents.map((agent) => agent.id));
  const kept = readPendingLaunches(paths, nowMs, env).filter(
    (one) =>
      one.id === undefined || (!listedIds.has(one.id) && one.id !== launch.id),
  );
  if (launch.id === undefined || !listedIds.has(launch.id)) kept.push(launch);
  writePrivate(
    join(shared, INSTALLATION_LAUNCHES_FILE),
    JSON.stringify(kept) + '\n',
  );
}

/**
 * Bounded wait for `installation-launch.lock` before failing closed / skipping.
 * Stays well inside `STEP_LIMIT` (2 min) and `REVIEW_LOCK_WAIT` (60 s).
 */
export const INSTALLATION_LAUNCH_LOCK_WAIT = 15_000;

export const installationLaunchLockPath = (
  paths: Paths,
  env: NodeJS.ProcessEnv = process.env,
) => join(sharedRoot(paths, env), INSTALLATION_LAUNCH_LOCK);

/**
 * Run a capped session launch critical section under `installation-launch.lock`
 * in `sharedRoot(paths)` with bounded wait. Throws `LockBusyError` when a live
 * holder keeps the lock past the deadline.
 */
export function withInstallationLaunchLock<T>(
  paths: Paths,
  body: () => T,
  options: LockOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): T {
  const shared = sharedRoot(paths, env);
  ensureRoot({ ...paths, root: shared });
  return withLock(join(shared, INSTALLATION_LAUNCH_LOCK), body, {
    timeoutMs: INSTALLATION_LAUNCH_LOCK_WAIT,
    ...options,
  });
}

export interface CapAgent {
  id: string;
  labels?: Record<string, string>;
}

/**
 * What an installation with several projects adds to the session cap:
 * this project's own most builder sessions, the most builder and review
 * sessions all the projects may have, and the other projects' teams and roles.
 */
export interface ProjectCaps {
  project?: number;
  installation?: number;
  /** The other projects' session teams, builder roles and review roles. */
  siblings: readonly {
    team: string;
    roles: readonly string[];
    reviewRoles?: readonly string[];
  }[];
}

/** The caps the project's run was started with (projects.ts, projectEnv). */
export function projectCapsOf(env: NodeJS.ProcessEnv): ProjectCaps {
  const count = (value: string | undefined) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  let siblings: ProjectCaps['siblings'] = [];
  try {
    const listed: unknown = JSON.parse(env.FACTORY_SIBLING_BUILDERS ?? '[]');
    if (Array.isArray(listed))
      siblings = listed.filter(
        (one): one is ProjectCaps['siblings'][number] =>
          typeof one?.team === 'string' &&
          Array.isArray(one.roles) &&
          one.roles.every((role: unknown) => typeof role === 'string') &&
          (one.reviewRoles === undefined ||
            (Array.isArray(one.reviewRoles) &&
              one.reviewRoles.every(
                (role: unknown) => typeof role === 'string',
              ))),
      );
  } catch {
    // Not counted: the project's own cap still holds.
  }
  return {
    project: count(env.FACTORY_PROJECT_MAX_SESSIONS),
    installation: count(env.FACTORY_INSTALLATION_MAX_SESSIONS),
    siblings,
  };
}

/** Whether a Paseo agent is a top-level builder session of this project. */
export function isOwnBuilderAgent(
  agent: CapAgent,
  team: string,
  isBuilder: (role: string) => boolean,
): boolean {
  const labels = agent.labels ?? {};
  return (
    labels.team === team && isBuilder(labels.role ?? '') && !hasParent(labels)
  );
}

/** Whether a Paseo agent is a top-level fresh review session of this project. */
export function isOwnReviewAgent(
  agent: CapAgent,
  team: string,
  reviewRoles: readonly string[],
): boolean {
  const labels = agent.labels ?? {};
  return (
    labels.team === team &&
    !hasParent(labels) &&
    reviewRoles.includes(labels.role ?? '') &&
    REVIEW_UUID.test(labels[REVIEW_LABEL] ?? '')
  );
}

/** Whether a Paseo agent is a top-level builder session of another project in this installation. */
export function isSiblingBuilderAgent(
  agent: CapAgent,
  ownTeam: string,
  siblings: ProjectCaps['siblings'],
): boolean {
  const labels = agent.labels ?? {};
  if (labels.team === ownTeam || hasParent(labels)) return false;
  return siblings.some(
    (one) => one.team === labels.team && one.roles.includes(labels.role ?? ''),
  );
}

/** Whether a Paseo agent is a top-level fresh review session of another project in this installation. */
export function isSiblingReviewAgent(
  agent: CapAgent,
  ownTeam: string,
  siblings: ProjectCaps['siblings'],
): boolean {
  const labels = agent.labels ?? {};
  if (labels.team === ownTeam || hasParent(labels)) return false;
  if (!REVIEW_UUID.test(labels[REVIEW_LABEL] ?? '')) return false;
  return siblings.some(
    (one) =>
      one.team === labels.team &&
      (one.reviewRoles === undefined ||
        one.reviewRoles.includes(labels.role ?? '')),
  );
}

/**
 * Whether a Paseo agent is a top-level builder or fresh review session of
 * another project in this installation. Standing seats (including standing
 * reviewers with no review UUID label) and this project's own team never count.
 */
export function isSiblingCapAgent(
  agent: CapAgent,
  ownTeam: string,
  siblings: ProjectCaps['siblings'],
): boolean {
  return (
    isSiblingBuilderAgent(agent, ownTeam, siblings) ||
    isSiblingReviewAgent(agent, ownTeam, siblings)
  );
}

/**
 * Count this project's live fresh review sessions from both the Paseo listing
 * and the review queue, deduplicated by agent ID. Rows already archived are
 * excluded even if an earlier Paseo snapshot still lists their agent; starting
 * or newly launched rows not yet in the listing still count.
 */
export function countOwnReviews(
  agents: readonly CapAgent[],
  rows: readonly Pick<ReviewRequest, 'status' | 'agent' | 'archivedAt'>[],
  team: string,
  reviewRoles: readonly string[],
): number {
  const archivedIds = new Set<string>();
  for (const row of rows) {
    if (row.archivedAt && row.agent) archivedIds.add(row.agent);
  }
  const seen = new Set<string>();
  for (const agent of agents) {
    if (
      !archivedIds.has(agent.id) &&
      isOwnReviewAgent(agent, team, reviewRoles)
    )
      seen.add(agent.id);
  }
  let unindexed = 0;
  for (const row of rows) {
    if (row.archivedAt) continue;
    if (row.status !== 'starting' && row.status !== 'active') continue;
    if (row.agent) {
      seen.add(row.agent);
    } else {
      unindexed += 1;
    }
  }
  return seen.size + unindexed;
}

export interface InstallationCounts {
  ownBuilders: number;
  ownReviews: number;
  siblingBuilders: number;
  siblingReviews: number;
  total: number;
  totalReviews: number;
}

/** Count top-level builder and fresh review sessions across this project and siblings. */
export function installationCounts(
  agents: readonly CapAgent[],
  rows: readonly Pick<ReviewRequest, 'status' | 'agent' | 'archivedAt'>[],
  ownTeam: string,
  isBuilder: (role: string) => boolean,
  reviewRoles: readonly string[],
  siblings: ProjectCaps['siblings'],
  pendingLaunches: readonly PendingLaunch[] = [],
  archivedIds: ReadonlySet<string> = new Set(),
): InstallationCounts {
  let ownBuilders = 0;
  let siblingBuilders = 0;
  let siblingReviews = 0;
  const seenIds = new Set<string>();
  const excludedIds = new Set<string>(archivedIds);
  for (const row of rows) {
    if (row.archivedAt && row.agent) excludedIds.add(row.agent);
    else if (
      !row.archivedAt &&
      (row.status === 'starting' || row.status === 'active') &&
      row.agent
    )
      seenIds.add(row.agent);
  }
  for (const agent of agents) {
    if (excludedIds.has(agent.id)) continue;
    if (isOwnBuilderAgent(agent, ownTeam, isBuilder)) {
      ownBuilders += 1;
      seenIds.add(agent.id);
    } else if (isSiblingBuilderAgent(agent, ownTeam, siblings)) {
      siblingBuilders += 1;
      seenIds.add(agent.id);
    } else if (isSiblingReviewAgent(agent, ownTeam, siblings)) {
      siblingReviews += 1;
      seenIds.add(agent.id);
    } else if (isOwnReviewAgent(agent, ownTeam, reviewRoles)) {
      seenIds.add(agent.id);
    }
  }
  let ownReviews = countOwnReviews(agents, rows, ownTeam, reviewRoles);
  for (const pending of pendingLaunches) {
    if (pending.id !== undefined) {
      if (excludedIds.has(pending.id) || seenIds.has(pending.id)) continue;
      seenIds.add(pending.id);
    } else if (pending.kind === 'review' && pending.team === ownTeam) {
      // Same-project unconfirmed reviews already count via their `starting` row
      // in `review-sessions.json` (`countOwnReviews`).
      continue;
    }
    if (pending.kind === 'builder') {
      if (pending.team === ownTeam) ownBuilders += 1;
      else siblingBuilders += 1;
    } else if (pending.team === ownTeam) {
      ownReviews += 1;
    } else {
      siblingReviews += 1;
    }
  }
  return {
    ownBuilders,
    ownReviews,
    siblingBuilders,
    siblingReviews,
    total: ownBuilders + ownReviews + siblingBuilders + siblingReviews,
    totalReviews: ownReviews + siblingReviews,
  };
}

/**
 * How many due queued reviews this project can still launch under its per-role
 * review limits, so builder starts do not take slots waiting reviews need.
 */
export function countDueQueuedReviews(
  rows: readonly Pick<
    ReviewRequest,
    'reviewer' | 'status' | 'agent' | 'archivedAt' | 'retryAt'
  >[],
  limits: { g5: number; g6: number },
  nowMs: number,
): number {
  let needed = 0;
  for (const reviewer of ['g5', 'g6'] as const) {
    const busy = rows.filter(
      (row) =>
        row.reviewer === reviewer &&
        !row.archivedAt &&
        row.status !== 'finished' &&
        (row.status === 'active' ||
          row.status === 'starting' ||
          row.agent !== undefined),
    ).length;
    const room = Math.max(0, limits[reviewer] - busy);
    if (room === 0) continue;
    const due = rows.filter(
      (row) =>
        row.reviewer === reviewer &&
        !row.archivedAt &&
        row.status === 'queued' &&
        !(Date.parse(row.retryAt ?? '') > nowMs),
    ).length;
    needed += Math.min(room, due);
  }
  return needed;
}
