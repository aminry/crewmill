// The collectors that read this Mac: the heavy slots and the Paseo agents.
import { FACTORY_PATHS, noticeRole, PROJECT, seatOf } from '../project.ts';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Collector, Observation } from '../collect.ts';
import { limitOf } from '../limit-resume.ts';
import { processAlive } from '../lock.ts';
import { BUILDERS } from '../builders.ts';
import { canonicalPath, fullPath } from '../session-listing.ts';
import {
  readReviews,
  REVIEW_LABEL,
  REVIEW_VERDICT_GRACE,
  reviewsEnabled,
  type Reviewer,
  UUID,
} from '../review-request.ts';
import { sharedRoot } from '../log.ts';
import {
  runtimeFor,
  type AgentRuntime,
  type RuntimeSchedule,
} from '../runtime/index.ts';
import { schedulerKind } from '../platform/index.ts';
import type { Runner } from '../runner.ts';
import { textProblem } from '../schema.ts';
import { claimedIssue, labelledTask } from '../task-runner.ts';
import { hostSlots } from '../review-hosts.ts';
import { rosterRoles } from './roster.ts';

/**
 * Where scripts/program/heavy.sh keeps its slots: one root for the machine,
 * whatever TMPDIR holds. On macOS the per-user temporary directory, asked for by
 * name; on Linux /tmp, without asking macOS's name (as jobTempDir does).
 */
export function heavyRoot(env: NodeJS.ProcessEnv, run: Runner): string {
  if (env.FACTORY_HEAVY_ROOT) return env.FACTORY_HEAVY_ROOT;
  if (schedulerKind(env) === 'systemd')
    return join('/tmp', FACTORY_PATHS.heavySlots);
  const result = run('getconf', ['DARWIN_USER_TEMP_DIR']);
  const temp = result.code === 0 ? result.stdout.trim() : '';
  return join(temp || '/tmp', FACTORY_PATHS.heavySlots);
}

export const slots: Collector = {
  name: 'slots',
  collect({ env, run }) {
    const root = heavyRoot(env, run);
    const count = Number(env.FACTORY_HEAVY_SLOTS ?? 2);
    const observations: Observation[] = [];
    for (let slot = 1; slot <= count; slot += 1) {
      const pidFile = join(root, `slot-${slot}`, 'pid');
      const pid = existsSync(pidFile)
        ? Number(readFileSync(pidFile, 'utf8').trim())
        : NaN;
      const held = Number.isInteger(pid) && pid > 0 && processAlive(pid);
      let command: string | null = null;
      if (held) {
        const result = run('ps', ['-o', 'command=', '-p', String(pid)]);
        command = result.stdout.trim().slice(0, 200) || null;
        // A command line can carry a credential; then it is not shown.
        if (command && textProblem('command', command)) command = '(hidden)';
      }
      observations.push({
        subject: `slot:${slot}`,
        title: `Heavy slot ${slot}`,
        state: held ? 'held' : 'free',
        // `slots` is how many there are now: the fold drops any above it.
        fields: { pid: held ? pid : null, command, slots: count },
      });
    }
    return { observations };
  },
};

interface PaseoAgent {
  unreachable?: boolean;
  host?: string;
  provider?: string;
  model?: string;
  cost?: number;
  createdAt?: string | null;
  id: string;
  name: string;
  status: string;
  cwd?: string;
  labels?: Record<string, string>;
  backgroundWork?: { count?: number };
  updatedAt?: string;
}

// An invalid listing field must neither reach the log nor discard its siblings.
function sessionText(value: unknown): string | null {
  return typeof value === 'string' && value && !textProblem('session', value)
    ? value
    : null;
}

interface RecordedReview {
  task?: string;
  reviewer: Reviewer;
  retiring: boolean;
}

// Allow the verdict grace plus one recycle pass (recycle/install.sh).
const REVIEW_RETIREMENT_WINDOW = REVIEW_VERDICT_GRACE + 10 * 60_000;

/**
 * How many live (not closed) project sessions each factory role has, and
 * how many live builder sessions each worktree has. Closed-but-not-archived
 * sessions are old noise (a message to one revives it, the roster treats it as
 * live) and are not counted here, or the line would never clear. Reviewers,
 * the RM and the lead share one folder, so a worktree is counted for builders only.
 */
export function sessionCounts(
  agents: PaseoAgent[],
  home = homedir(),
  recordedReviews: ReadonlyMap<string, RecordedReview> = new Map(),
) {
  const roles = new Map<string, number>();
  const reviews = new Map<Reviewer, number>();
  const standing = new Map<Reviewer, number>();
  const worktrees = new Map<string, number>();
  for (const agent of agents) {
    const label = agent.labels?.role ?? '';
    const role = noticeRole(label);
    if (agent.labels?.team !== PROJECT.team || agent.status === 'closed')
      continue;
    if (!role) continue;
    roles.set(role, (roles.get(role) ?? 0) + 1);
    if (role === 'g5' || role === 'g6') {
      const recorded = recordedReviews.get(agent.id);
      const matches = recorded?.reviewer === role;
      if (matches || UUID.test(agent.labels?.[REVIEW_LABEL] ?? '')) {
        if (!(matches && recorded.retiring))
          reviews.set(role, (reviews.get(role) ?? 0) + 1);
      } else {
        standing.set(role, (standing.get(role) ?? 0) + 1);
      }
    }
    if ((BUILDERS as readonly string[]).includes(label) && agent.cwd) {
      const where = canonicalPath(fullPath(agent.cwd, home));
      worktrees.set(where, (worktrees.get(where) ?? 0) + 1);
    }
  }
  return { roles, reviews, standing, worktrees };
}

/** A closed session Paseo still lists (unarchived), and since when the collector has seen it closed. */
export interface ClosedSession {
  id: string;
  since: string;
}

/**
 * The project's closed sessions that Paseo still lists (it lists no archived
 * one), by factory role, oldest first: each keeps the time it was first seen
 * closed, from the roster session's `closed_since` where it has one (issue
 * 4967). `fieldsOf` gives a role's subject fields as they were. A role whose
 * list emptied maps to null, so the subject's record clears.
 */
export function closedSessions(
  agents: PaseoAgent[],
  fieldsOf: (role: string) => Record<string, unknown> | undefined,
  roles: Iterable<string>,
  now: Date,
): Map<string, ClosedSession[] | null> {
  const previous = (role: string) => fieldsOf(role)?.closed_sessions;
  const valid = (at: unknown): at is string =>
    typeof at === 'string' && Number.isFinite(Date.parse(at));
  const found = new Map<string, ClosedSession[]>();
  for (const agent of agents) {
    const role = noticeRole(agent.labels?.role ?? '');
    if (agent.labels?.team !== PROJECT.team || agent.status !== 'closed')
      continue;
    if (!role || !UUID.test(agent.id)) continue;
    const before = previous(role);
    const seen = Array.isArray(before)
      ? (before as Partial<ClosedSession>[]).find((one) => one?.id === agent.id)
          ?.since
      : undefined;
    const fields = fieldsOf(role);
    const rostered =
      fields?.agent === agent.id && fields.status === 'closed'
        ? fields.closed_since
        : undefined;
    const since = valid(seen)
      ? seen
      : valid(rostered)
        ? rostered
        : now.toISOString();
    found.set(role, [...(found.get(role) ?? []), { id: agent.id, since }]);
  }
  const result = new Map<string, ClosedSession[] | null>();
  for (const role of roles) {
    const before = previous(role);
    if (Array.isArray(before) && before.length && !found.has(role))
      result.set(role, null);
  }
  for (const [role, list] of found)
    result.set(
      role,
      list.sort(
        (a, b) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id),
      ),
    );
  return result;
}

/**
 * When the session last did anything, floored to the hour so a busy session
 * adds one event an hour rather than one a minute. A claim stays alive while its
 * session is not gone and active within the claim TTL (claims.ts).
 */
export function activeHour(updatedAt: unknown): string | null {
  const at = typeof updatedAt === 'string' ? Date.parse(updatedAt) : NaN;
  return Number.isFinite(at)
    ? new Date(Math.floor(at / 3_600_000) * 3_600_000).toISOString()
    : null;
}

const AGENT_STATE: Record<string, string> = {
  running: 'working',
  idle: 'idle',
  closed: 'gone',
  error: 'gone',
};

const AGENT_TARGET =
  /^agent:([0-9a-f]{7,8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * Count active Paseo schedules/heartbeats targeting each roster agent ID.
 * `paseo schedule ls --all --json` names targets as `agent:<prefix>` (7-char hex
 * prefix or full UUID); ambiguous prefixes are ignored so work is never attributed
 * to the wrong session. Unreadable schedule output returns an empty map so the
 * collector still records agent status.
 */
export function pendingHeartbeats(
  run: Runner,
  ids: readonly string[],
  runtime?: AgentRuntime,
): Map<string, number> {
  const counts = new Map<string, number>();
  let parsed: RuntimeSchedule[];
  try {
    parsed = runtimeFor(run, { runtime }).schedules();
  } catch {
    return counts;
  }
  for (const item of parsed) {
    if (item?.status !== 'active' || typeof item.target !== 'string') continue;
    const match = AGENT_TARGET.exec(item.target);
    if (!match) continue;
    const prefix = match[1]!;
    const matches = ids.filter((id) => id.startsWith(prefix));
    if (matches.length !== 1) continue;
    const owner = matches[0]!;
    counts.set(owner, (counts.get(owner) ?? 0) + 1);
  }
  return counts;
}

export const paseo: Collector = {
  name: 'paseo',
  collect({ env, run, state, now, paths }) {
    const runtime = runtimeFor(run, {
      root: sharedRoot(paths, env),
      env,
    });
    const agents = new Map(
      (runtime.list() as PaseoAgent[]).map((agent) => [agent.id, agent]),
    );
    const capacity =
      runtime.kind === 'standalone'
        ? hostSlots(sharedRoot(paths, env), [...agents.values()])
        : [];
    const reviewRollout = reviewsEnabled(paths);
    const recordedReviews = new Map<string, RecordedReview>();
    if (reviewRollout) {
      try {
        for (const review of readReviews(paths)) {
          if (!review.agent) continue;
          const age = now.getTime() - Date.parse(review.finishedAt ?? '');
          recordedReviews.set(review.agent, {
            reviewer: review.reviewer,
            task: `Review ${review.repo}#${review.number}`,
            retiring:
              review.status === 'finished' &&
              !review.archivedAt &&
              age >= 0 &&
              age < REVIEW_RETIREMENT_WINDOW,
          });
        }
      } catch {
        // A broken review queue still leaves the Paseo labels and builder counts.
      }
    }
    const counts = sessionCounts(
      [...agents.values()],
      homedir(),
      recordedReviews,
    );
    const roster = rosterRoles();
    const heartbeats = pendingHeartbeats(run, [...roster.keys()], runtime);
    const observations: Observation[] = [];
    for (const [id, role] of roster) {
      const agent = agents.get(id);
      const status = sessionText(agent?.status) ?? 'unknown';
      const previous = state.subjects[`agent:${role}`]?.fields;
      const where =
        agent?.cwd && (BUILDERS as readonly string[]).includes(role)
          ? canonicalPath(fullPath(agent.cwd))
          : null;
      observations.push({
        subject: `agent:${role}`,
        title: `${role} (${id.slice(0, 8)})`,
        state: agent ? (AGENT_STATE[status] ?? 'waiting') : 'gone',
        fields: {
          agent: id,
          status: agent ? status : 'missing',
          closed_since:
            agent?.status === 'closed'
              ? previous?.agent === id &&
                previous.status === 'closed' &&
                typeof previous.closed_since === 'string'
                ? previous.closed_since
                : now.toISOString()
              : null,
          sessions: counts.roles.get(role) ?? 0,
          cwd_sessions: where ? (counts.worktrees.get(where) ?? 0) : null,
          background: agent?.backgroundWork?.count ?? 0,
          heartbeats: heartbeats.get(id) ?? 0,
          active_at: activeHour(agent?.updatedAt),
          limit_reset:
            agent?.status === 'error'
              ? (limitOf(id, env)?.toISOString() ?? null)
              : null,
        },
      });
    }
    // A seat's second session has a row only while it runs: once it is gone,
    // say so once, or its last state would stand for ever.
    const rostered = new Set<string>(roster.values());
    for (const role of BUILDERS) {
      const subject = `agent:${role}`;
      const last = state.subjects[subject]?.state;
      if (
        seatOf(role) !== role &&
        roster.size > 0 &&
        !rostered.has(role) &&
        !counts.roles.get(role) &&
        last &&
        last !== 'gone'
      )
        observations.push({
          subject,
          state: 'gone',
          fields: { status: 'missing', sessions: 0 },
        });
    }
    // Every closed session still listed, for `crewmill status`.
    const agentRoles = Object.values(state.subjects)
      .filter((subject) => subject.kind === 'agent')
      .map((subject) => subject.id);
    for (const [role, list] of closedSessions(
      [...agents.values()],
      (role) => state.subjects[`agent:${role}`]?.fields,
      agentRoles,
      now,
    ))
      observations.push({
        subject: `agent:${role}`,
        fields: { closed_sessions: list },
      });
    if (capacity.length || state.subjects['agent:lead']?.fields.host_slots)
      observations.push({
        subject: 'agent:lead',
        fields: { host_slots: capacity.length ? capacity : null },
      });
    // Roster rows disappear on archive, while their last agent fields survive.
    const listed = new Map<string, string[]>();
    for (const [id, agent] of agents) {
      const role =
        roster.get(id) ??
        (agent.labels?.role === 'lead'
          ? 'lead'
          : noticeRole(agent.labels?.role ?? ''));
      if (
        !role ||
        (!roster.has(id) && agent.labels?.team !== PROJECT.team) ||
        !UUID.test(id)
      )
        continue;
      listed.set(role, [...(listed.get(role) ?? []), id]);
    }
    for (const role of new Set([...agentRoles, ...listed.keys()])) {
      const ids = listed.get(role)?.sort();
      // Keep the listing's public facts only. Names, paths and arbitrary labels
      // can contain private prompts or host details.
      const details = ids?.map((id) => {
        const agent = agents.get(id)!;
        const issue = claimedIssue(state, role, id)?.id ?? labelledTask(agent);
        const [provider, ...model] = (sessionText(agent.provider) ?? '').split(
          '/',
        );
        const task =
          recordedReviews.get(id)?.task ?? (issue ? `#${issue}` : null);
        return {
          id,
          ...(agent.unreachable ? { unreachable: true } : {}),
          ...(agent.host ? { host: sessionText(agent.host) } : {}),
          status: sessionText(agent.status) ?? 'unknown',
          provider: sessionText(provider),
          model: sessionText(model.join('/') || agent.model),
          createdAt: sessionText(agent.createdAt),
          cost: Number.isFinite(agent.cost) ? agent.cost : null,
          task: sessionText(task),
        };
      });
      const subject = `agent:${role}`;
      const prior = state.subjects[subject]?.fields;
      if (ids || prior?.listed_sessions)
        observations.push({
          subject,
          fields: { listed_sessions: ids ?? null },
        });
      if (details || prior?.session_details)
        observations.push({
          subject,
          fields: { session_details: details ?? null },
        });
    }
    // Reviewers can have live sessions after their standing roster row is gone.
    for (const role of ['g5', 'g6'] as const) {
      const subject = `agent:${role}`;
      const reviews = counts.reviews.get(role) ?? 0;
      if (
        reviewRollout ||
        state.subjects[subject]?.fields.review_sessions !== undefined
      ) {
        observations.push({
          subject,
          fields: {
            review_sessions: reviewRollout ? reviews : null,
            standing_sessions: reviewRollout
              ? (counts.standing.get(role) ?? 0)
              : null,
          },
        });
      }
    }
    return { observations };
  },
};
