// The task runner's room to start a builder seat's session (recycle.ts
// runTasks), shared with the pull request mover's takeover (pr-mover.ts,
// issue 121), so a seat counts as free for a takeover only when the runner
// could start it: no cap reached (the builder cap, the project's, the
// installation's with the room it keeps for reviews) and nothing holding a
// fresh start on the issue (its waves, main health's pause). The runner's
// second-session limit is here too, but a takeover never meets it: the
// mover offers only a seat with no session in either of its roles.
//
// What only lasts one tick of the runner (the most starts a tick makes, a
// launch lock found busy, an unconfirmed launch) is the runner's own: the
// next tick starts the seat, so it does not hold a takeover.
import { isBuilderRole, pairedRole, SEATS } from './builders.ts';
import type { FactoryState, SubjectState } from './fold.ts';
import type { Paths } from './log.ts';
import { GATES, REVIEW_SESSION_LIMITS, TASK_PROJECT } from './project.ts';
import {
  readReviews,
  reviewsEnabled,
  type ReviewRequest,
} from './review-request.ts';
import {
  countDueQueuedReviews,
  installationCounts,
  isOwnBuilderAgent,
  projectCapsOf,
  readPendingLaunches,
  type CapAgent,
  type InstallationCounts,
  type ProjectCaps,
} from './session-caps.ts';
import { hostHold } from './host-pressure.ts';
import { freshStartHolds } from './task-runner.ts';

/** The caps a builder start counts against. */
export interface StartLimits {
  /** The most first sessions of builder seats (task.maxBuilderSessions). */
  maxBuilders: number;
  /** The most seats that may run a second session (task.maxSecondSessions). */
  maxSecond: number;
  /** The caps of an installation with several projects. */
  caps: ProjectCaps;
}

/** The project's caps, each given one taking the place of the project's. */
export function startLimits(
  env: NodeJS.ProcessEnv,
  given: {
    maxBuilderSessions?: number;
    maxSecondSessions?: number;
    projectCaps?: ProjectCaps;
  } = {},
): StartLimits {
  return {
    maxBuilders: given.maxBuilderSessions ?? TASK_PROJECT.maxBuilderSessions,
    maxSecond:
      given.maxSecondSessions ?? TASK_PROJECT.maxSecondSessions ?? SEATS.length,
    caps: given.projectCaps ?? projectCapsOf(env),
  };
}

/** The installation's sessions as its cap counts them, and the room kept for reviews. */
export interface InstallationUsage extends InstallationCounts {
  /** Due queued reviews this project can still launch. */
  queued: number;
  /** The sessions builder starts leave free for reviews. */
  reservedForReviews: number;
}

/**
 * The installation's sessions, from Paseo's listing (`agents`, archived ones
 * left out), the review queue and the launches not listed yet. Room is kept
 * for due queued reviews so builders cannot starve reviews, and one session
 * while the review sessions are on and none runs yet (issue 367 deadlock
 * prevention).
 */
export function installationUsage(
  paths: Paths,
  agents: readonly CapAgent[],
  caps: ProjectCaps,
  nowMs: number,
  archivedIds: ReadonlySet<string> = new Set(),
): InstallationUsage {
  let rows: ReviewRequest[] = [];
  const enabled = reviewsEnabled(paths);
  if (enabled) {
    try {
      rows = readReviews(paths);
    } catch {
      // Count live Paseo review sessions even if the queue file is unreadable.
    }
  }
  const counts = installationCounts(
    agents,
    rows,
    TASK_PROJECT.team,
    isBuilderRole,
    GATES,
    caps.siblings,
    caps.installation !== undefined ? readPendingLaunches(paths, nowMs) : [],
    archivedIds,
  );
  const queued = enabled
    ? countDueQueuedReviews(rows, REVIEW_SESSION_LIMITS, nowMs)
    : 0;
  const reservedForReviews =
    enabled && caps.installation && caps.installation > 1
      ? Math.max(queued, counts.totalReviews === 0 ? 1 : 0)
      : queued;
  return { ...counts, queued, reservedForReviews };
}

/**
 * Why no room is left to start the slot, as the runner's `not started:` line
 * gives it, or null. `roles` holds the builder role of every session that
 * counts, one entry a session (the runner's own launches not listed yet
 * included). A seat's first session counts against the builder cap and its
 * second against the second-session cap; the project's cap counts every
 * builder session, and the installation's cap (`usage`, read only when there
 * is one) counts every builder and fresh review session across all projects.
 */
export function roomRefusal(
  slot: string,
  roles: readonly string[],
  limits: StartLimits,
  usage: () => InstallationUsage,
  pressureHold = hostHold,
): string | null {
  const { maxBuilders, maxSecond, caps } = limits;
  const running = new Set(roles);
  const doubled = SEATS.filter(
    ({ role }) => running.has(role) && running.has(pairedRole(role)!),
  ).length;
  const second = running.has(pairedRole(slot)!);
  if (second && doubled >= maxSecond)
    return `${doubled} seats run a second session, the most is ${maxSecond} (maxSecondSessions)`;
  const count = roles.length;
  const project = caps.project ?? Infinity;
  const taken = count - doubled;
  const full = !second && taken >= maxBuilders;
  if (full || count >= project) {
    // Name the limit that refused: the project's registry cap when it binds
    // (it counts every builder session, a second one too), else
    // maxBuilderSessions (each seat's first session).
    const byProject = count >= project && (second || project <= maxBuilders);
    return byProject
      ? `${count} builder sessions run, this project's cap is ${project} builder sessions (the installation registry's: crewmill project cap)`
      : `${taken} builder sessions run, the builder limit is ${maxBuilders} (maxBuilderSessions)`;
  }
  if (!caps.installation) return count ? pressureHold() : null;
  const used = usage();
  // A launch can be reserved before Paseo lists the session.
  const ownBuilders = Math.max(count, used.ownBuilders);
  if (ownBuilders) {
    const pressure = pressureHold();
    if (pressure) return pressure;
  }
  const others = used.siblingBuilders + used.siblingReviews;
  const total = ownBuilders + used.ownReviews + others;
  if (total + used.reservedForReviews < caps.installation) return null;
  if (
    used.ownReviews === 0 &&
    used.siblingReviews === 0 &&
    used.reservedForReviews === 0
  )
    return `${ownBuilders + others} builder sessions run in all projects (${others} in the others), ${installationCap(caps.installation)}`;
  const parts = [`${ownBuilders} builder`, `${used.ownReviews} review`];
  if (others)
    parts.push(
      used.siblingReviews > 0
        ? used.siblingBuilders > 0
          ? `${used.siblingBuilders} builder and ${used.siblingReviews} review in the others`
          : `${used.siblingReviews} review in the others`
        : `${others} in the others`,
    );
  if (used.reservedForReviews > 0)
    parts.push(
      `reserving ${used.reservedForReviews} for ${used.queued > 0 ? 'queued reviews' : 'reviews'}`,
    );
  return `${total} sessions run in all projects (${parts.join(', ')}), ${installationCap(caps.installation)}`;
}

/** The installation's cap as a refusal names it, with what it counts. */
const installationCap = (cap: number) =>
  `the installation's cap is ${cap} builder and review sessions (crewmill project cap)`;

/** A session as Paseo lists it, with whatever labels it has. */
export interface StartSession {
  id: string;
  labels?: Record<string, unknown> | null;
}

/** A listed session with its string labels only, as the caps read them. */
const capAgent = ({ id, labels }: StartSession): CapAgent => ({
  id,
  labels: Object.fromEntries(
    Object.entries(labels ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  ),
});

/**
 * Why the task runner could not start this builder seat's session on these
 * issues now, for a takeover of their pull request (so as its recovery), or
 * null: a fresh start held on one of them, or no room left with the sessions
 * Paseo lists now (`sessions`, the owner a takeover would stop included: it
 * runs until the runner archives it).
 */
export function takeoverRefusal(input: {
  paths: Paths;
  state: FactoryState;
  now: Date;
  sessions: readonly StartSession[];
  slot: string;
  issues: readonly SubjectState[];
  limits: StartLimits;
}): string | null {
  const { paths, state, now, slot, limits } = input;
  const held = freshStartHolds(state, now);
  for (const issue of input.issues) {
    const why = held(issue, true);
    if (why) return `issue ${issue.id} gets no fresh start: ${why}`;
  }
  const agents = input.sessions.map(capAgent);
  const roles = agents
    .filter((agent) =>
      isOwnBuilderAgent(agent, TASK_PROJECT.team, isBuilderRole),
    )
    .map(({ labels }) => labels!.role!);
  return roomRefusal(slot, roles, limits, () =>
    installationUsage(paths, agents, limits.caps, now.getTime()),
  );
}
