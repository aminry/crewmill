import { reportSubjects } from './fold.ts';
// The daily cost report (phase2-plan.md section 8, step 6): dollars by role and
// per merged pull request, from Paseo's own metrics, and tokens by billing class
// from the session transcripts, Codex's and Antigravity's priced
// at list price since Paseo reports $0 for them.
//
// Paseo reports each session's cumulative cost (`LastUsage.CostUsd`) but only
// the last turn's tokens: a snapshot of every session's cumulative cost is taken
// each run, and a day's spend is the change between the day's last snapshot and
// the last one before it. Tokens come from the transcripts (tokens.ts), each
// request on the UTC day of its timestamp. Each snapshot keeps the day's tokens
// per session too, since a transcript can be gone by the time a report is read;
// a report also reads the transcripts still on disk, and the newest reading of a
// session wins.
import { perClosedIssueLines } from './task-metrics.ts';
import { readTaskCosts } from './task-runner.ts';
import { fleetSpendReportLines, readFleetSpend } from './fleet-spend.ts';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { hasPaseoStore, installationAgents } from './paseo-records.ts';
import { agentRecords, type ContextDirs } from './context.ts';
import type { FactoryState } from './fold.ts';
import { sharedRoot, type Paths } from './log.ts';
import {
  RuntimeError,
  runtimeFor,
  type AgentRuntime,
  type SessionDetail,
} from './runtime/index.ts';
import type { Runner } from './runner.ts';
import { withLock } from './lock.ts';
import {
  OPS_HOOKS,
  PROJECT,
  PROJECT_CONFIG,
  REVIEW_ROLES,
  seatOf,
  type ProjectConfig,
} from './project.ts';
import type { ProjectFile } from './project-types.ts';
import { PRODUCT_DIR } from './product.ts';
import { analyzeProjectModels, renderWeeklyModelSection } from './models.ts';
import {
  backfillReviewCosts,
  readAllReviews,
  type ReviewRequest,
} from './review-request.ts';
import { BASELINE, reviewCostSummary } from './review-cost.ts';
import {
  addUsage,
  cacheReadShare,
  emptyUsage,
  MISSING,
  readSessionTokens,
  sessionCostReader,
  type SessionTokens,
  type Usage,
} from './tokens.ts';

/** Tokens per session on some UTC days: a snapshot's, or one read just now. */
export interface TokenReading {
  /** The days read. A day not here was not read, which is not zero. */
  tokenDays?: string[];
  tokens?: Record<string, SessionTokens>;
}

export interface Snapshot extends TokenReading {
  recovered?: { from: string; through: string };
  recordTime?: string;
  staleSince?: string;
  ts: string;
  agents: Record<
    string,
    {
      role: string;
      model: string;
      cost: number;
      /** When the session was created (paseo inspect's CreatedAt). */
      created: string;
      /** The session had closed when this was read: it is read this once and no more. */
      closed?: boolean;
    }
  >;
}

export interface Deps {
  paths: Paths;
  incident?: (message: string) => boolean;
  run: Runner;
  runtime?: AgentRuntime;
  now: () => Date;
  /** Where Paseo's agent records and Claude Code's transcripts are. */
  dirs: ContextDirs;
  /** The project's team label and naming rules; the factory's project when absent. */
  project?: ProjectConfig;
}

const snapshotsPath = (paths: Paths) =>
  join(paths.root, 'cost-snapshots.jsonl');
export const reportDir = (paths: Paths) => join(paths.root, 'cost');

interface ListedAgent {
  id: string;
  status: string;
  labels?: Record<string, string>;
}

/** One snapshot of every session of the project's team, appended. Returns it. */
export function takeSnapshot(deps: Deps): Snapshot {
  const { team } = deps.project ?? PROJECT;
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: sharedRoot(deps.paths),
  });
  let listed: ListedAgent[];
  try {
    // The standalone runtime leaves an archived session out of its listing at
    // once, so its last turn's cost is read with the archived ones (once each).
    listed = runtime.list(
      runtime.kind === 'standalone' ? { includeArchived: true } : {},
    ) as ListedAgent[];
  } catch (error) {
    if (
      error instanceof RuntimeError &&
      error.code === 0 &&
      error.stdout === ''
    )
      listed = [];
    else throw error;
  }
  const agents: Snapshot['agents'] = {};
  // A closed session is read once more (its final cost may have landed after
  // the last reading) and then no more: its cost no longer moves.
  const finished = new Set<string>();
  const earlier = readSnapshots(deps.paths);
  for (const one of earlier)
    for (const [id, agent] of Object.entries(one.agents))
      if (agent.closed) finished.add(id);
  for (const agent of listed) {
    if (agent.labels?.team !== team || finished.has(agent.id)) continue;
    let inspected: SessionDetail;
    try {
      inspected = runtime.inspect(agent.id);
    } catch (error) {
      if (
        error instanceof RuntimeError &&
        error.code === 0 &&
        error.stdout === ''
      )
        inspected = {};
      else throw error;
    }
    const cost = inspected.cost;
    // A session that is running reports 0 for its usage: not a measure.
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0)
      continue;
    agents[agent.id] = {
      role: agent.labels?.role ?? 'unlabelled',
      model: inspected.model ?? 'unknown',
      cost,
      created: inspected.createdAt ?? '',
      ...(agent.status === 'closed' ? { closed: true } : {}),
    };
  }
  const ts = deps
    .now()
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');
  const today = ts.slice(0, 10);
  // The day's first snapshot also reads yesterday: its last hour is in no
  // snapshot of yesterday's.
  const tokenDays = earlier.some(
    (one) => !one.recovered && one.ts.slice(0, 10) === today,
  )
    ? [today]
    : [dayBefore(today, 1), today];
  const previous = [...earlier].reverse().find((one) => !one.recovered);
  let records;
  try {
    records =
      runtime.kind === 'standalone' && !hasPaseoStore(deps.dirs.agentsDir)
        ? []
        : agentRecords(deps.dirs.agentsDir);
  } catch (error) {
    if (runtime.kind !== 'standalone') reportMissing(deps, ts);
    throw error;
  }
  const running = listed.filter(
    (one) => one.status === 'running' && one.labels?.team === team,
  );
  const live = new Set(running.map((one) => one.id));
  const matching = records.filter((record) => live.has(String(record.id)));
  const recordTime = matching
    .map((record) =>
      String(
        record.updatedAt ?? record.lastActivityAt ?? record.createdAt ?? '',
      ),
    )
    .sort()
    .at(-1);
  // Idle alone cannot establish that a stalled store has recovered.
  const stalled =
    runtime.kind === 'paseo' &&
    (running.length
      ? new Set(matching.map((one) => one.id)).size < live.size ||
        (!!previous?.recordTime && recordTime === previous.recordTime)
      : !!previous?.staleSince);
  const snapshot: Snapshot = {
    ts,
    agents,
    tokenDays,
    tokens: readSessionTokens(deps.dirs, tokenDays, team, records),
    recordTime: recordTime || (stalled ? previous?.recordTime : undefined),
    ...(stalled ? { staleSince: previous?.staleSince ?? ts } : {}),
  };
  mkdirSync(deps.paths.root, { recursive: true, mode: 0o700 });
  withLock(snapshotsPath(deps.paths) + '.lock', () =>
    appendFileSync(snapshotsPath(deps.paths), `${JSON.stringify(snapshot)}\n`, {
      mode: 0o600,
    }),
  );
  if (snapshot.staleSince) reportMissing(deps, snapshot.staleSince);
  else rmSync(join(deps.paths.root, 'cost-store.incident'), { force: true });
  return snapshot;
}

function reportMissing(deps: Deps, since: string) {
  if (!deps.incident) return;
  mkdirSync(deps.paths.root, { recursive: true, mode: 0o700 });
  const marker = join(deps.paths.root, 'cost-store.incident');
  if (existsSync(marker)) return;
  if (
    deps.incident(
      'INCIDENT: cost snapshot cannot see fresh Paseo records since ' +
        since +
        '; check the session store.',
    )
  )
    writeFileSync(marker, since, { mode: 0o600 });
}

/** Append only missing session-days and backfill missing finished review costs from retained transcripts. */
export function recoverTokens(
  deps: Deps,
  from: string,
  through: string,
  write = false,
) {
  if (
    !isCalendarDay(from) ||
    !isCalendarDay(through) ||
    through < from ||
    Date.parse(through) - Date.parse(from) > 30 * 86400000
  )
    throw new Error('Choose 1 to 31 UTC days to recover');
  const days: string[] = [];
  for (let day = from; day <= through; day = dayBefore(day, -1)) days.push(day);
  const team = (deps.project ?? PROJECT).team;
  const tokens = readSessionTokens(deps.dirs, days, team);
  const path = snapshotsPath(deps.paths);
  let snapshotAgents = new Map<
    string,
    { cost: number; model: string; created: string }
  >();
  const reconcile = () => {
    let count = 0;
    const existing = readSnapshots(deps.paths);
    snapshotAgents = new Map();
    for (const one of existing) {
      for (const [id, agent] of Object.entries(one.agents)) {
        if (
          typeof agent.cost !== 'number' ||
          !Number.isFinite(agent.cost) ||
          agent.cost <= 0
        )
          continue;
        const prior = snapshotAgents.get(id);
        if (!prior || agent.cost >= prior.cost)
          snapshotAgents.set(id, {
            cost: agent.cost,
            model: agent.model || 'unknown',
            created: agent.created,
          });
      }
    }
    for (const [id, session] of Object.entries(tokens)) {
      const missing = Object.fromEntries(
        Object.entries(session.days ?? {}).filter(
          ([day]) =>
            !existing.some(
              (one) =>
                one.tokenDays?.includes(day) && one.tokens?.[id]?.days?.[day],
            ),
        ),
      );
      count += Object.keys(missing).length;
      if (!Object.keys(missing).length) delete tokens[id];
      else session.days = missing;
    }
    if (write && count) {
      const row: Snapshot = {
        ts: deps.now().toISOString(),
        agents: {},
        tokenDays: days,
        tokens,
        recovered: { from, through },
      };
      appendFileSync(path, JSON.stringify(row) + '\n', { mode: 0o600 });
    }
    return { sessions: Object.keys(tokens).length, sessionDays: count };
  };
  let result: { sessions: number; sessionDays: number; reviews?: number };
  if (!write) result = reconcile();
  else {
    mkdirSync(deps.paths.root, { recursive: true, mode: 0o700 });
    result = withLock(path + '.lock', reconcile);
  }
  const since = new Date(`${from}T00:00:00.000Z`);
  const candidates = readAllReviews(deps.paths, { since }).filter((row) => {
    if (row.status !== 'finished' || !row.archivedAt || !row.agent || row.cost)
      return false;
    const at = row.finishedAt ?? row.archivedAt;
    const day = at.slice(0, 10);
    return day >= from && day <= through;
  });
  if (candidates.length) {
    const readCost = sessionCostReader(deps.dirs, team);
    const updates = new Map<string, NonNullable<ReviewRequest['cost']>>();
    for (const row of candidates) {
      const createdMs = Date.parse(row.startedAt ?? '');
      const reading = readCost(
        row.agent!,
        Number.isFinite(createdMs) ? createdMs : undefined,
      );
      const snap = snapshotAgents.get(row.agent!);
      if (reading.status === 'ok') {
        updates.set(row.id, {
          amount: reading.amount,
          at: row.finishedAt ?? row.archivedAt ?? deps.now().toISOString(),
          model: reading.model ?? snap?.model ?? 'unknown',
          created:
            reading.created ??
            snap?.created ??
            row.startedAt ??
            row.requestedAt,
          ...(reading.estimated ? { estimated: true as const } : {}),
          ...(reading.unpriced ? { unpricedRequests: reading.unpriced } : {}),
        });
      } else if (snap && reading.reason !== 'unpriced-model') {
        updates.set(row.id, {
          amount: snap.cost,
          at: row.finishedAt ?? row.archivedAt ?? deps.now().toISOString(),
          model: snap.model,
          created: snap.created || row.startedAt || row.requestedAt,
        });
      }
    }
    const recovered = write
      ? backfillReviewCosts(deps.paths, updates, { since })
      : updates.size;
    if (recovered) result.reviews = recovered;
  }
  return result;
}

export function readSnapshots(paths: Paths): Snapshot[] {
  if (!existsSync(snapshotsPath(paths))) return [];
  return readFileSync(snapshotsPath(paths), 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Snapshot];
      } catch {
        return [];
      }
    });
}

/**
 * The cost snapshots, with one for each review's recorded cost: a short
 * Claude review can start and finish between ordinary cost snapshots. Given a
 * day, the reviews retired before it are left out (their costs are recorded
 * before they retire), so a report reads only the archive files of its days.
 */
export function costSnapshots(paths: Paths, fromDay?: string): Snapshot[] {
  const since = fromDay ? new Date(`${fromDay}T00:00:00.000Z`) : undefined;
  return [
    ...readSnapshots(paths),
    ...readAllReviews(
      paths,
      since && Number.isFinite(since.getTime()) ? { since } : {},
    ).flatMap((review) => {
      const cost = review.cost;
      if (!cost || cost.estimated || !review.agent) return [];
      return [
        {
          ts: cost.at,
          agents: {
            [review.agent]: {
              role: REVIEW_ROLES[review.reviewer].label,
              model: cost.model,
              cost: cost.amount,
              created: cost.created,
              closed: true,
            },
          },
        },
      ];
    }),
  ];
}

export interface RoleRow {
  role: string;
  /** Paseo's dollars. */
  dollars: number;
  /** The list price of the tokens of sessions Paseo reports no dollars for (Codex, Antigravity). */
  estimated: number;
  landed: number;
}

export interface DayTokens {
  /** Some reading covered the day: false for a day before tokens were kept. */
  recorded: boolean;
  /** Every harness's tokens, by role. */
  byRole: Record<string, Usage>;
  /** The same by harness (`claude`, `codex`, `antigravity`), then role. */
  byProvider: Record<string, Record<string, Usage>>;
  /** Sessions read, by harness. */
  sessions: Record<string, number>;
  /**
   * By role, the list-price dollars of the sessions on a harness other than
   * Claude Code that no snapshot has Paseo dollars for: Paseo reports $0 for
   * Codex and Antigravity, so these are the only dollars they have.
   */
  estimated: Record<string, number>;
  /** The same by harness. */
  estimatedByProvider: Record<string, number>;
  /** Each session read: its role, harness, tokens and estimated dollars. */
  bySession: Record<
    string,
    { role: string; provider: string; usage: Usage; estimated: number }
  >;
  /** Sessions whose tokens could not be read, by role and reason: agent IDs. */
  unreadable: Record<string, Record<string, string[]>>;
  /** Of the sessions read, those of the standalone runtime. */
  standalone?: number;
}

/** One session's cost on the days of a report: one task, once each task has its own session. */
export interface SessionRow {
  /** The Paseo agent ID. */
  id: string;
  role: string;
  /** Its harness, as its token reading names it; '-' when no reading has it. */
  provider: string;
  /** Paseo's dollars. */
  dollars: number;
  /** List-price dollars of its tokens when Paseo reports none for it (Codex, Antigravity). */
  estimated: number;
  /** List-price dollars of its tokens, read or not counted: for Claude Code a check on Paseo's. */
  listPrice: number | null;
}

export interface Report {
  day: string;
  rows: RoleRow[];
  /** By session, most dollars first. */
  sessions: SessionRow[];
  /** Paseo's dollars. */
  total: number;
  /** List-price dollars of the sessions Paseo reports none for. */
  estimated: number;
  landed: number;
  /** Snapshots taken on the day: few means the day is only partly measured. */
  snapshots: number;
  tokens: DayTokens;
}

/**
 * A day's tokens per role. Each session's figure for the day is from the last
 * reading that read it (readings oldest first); a session no reading could
 * read is listed as unreadable, never counted as zero.
 */
export function dayTokens(
  readings: TokenReading[],
  day: string,
  /** Sessions some snapshot has Paseo dollars for: their tokens are not estimated. */
  paid: ReadonlySet<string> = new Set(),
): DayTokens {
  const read = new Map<
    string,
    { role: string; provider: string; usage: Usage; standalone: boolean }
  >();
  const unread = new Map<string, { role: string; reason: string }>();
  let recorded = false;
  for (const reading of readings) {
    if (!reading.tokenDays?.includes(day)) continue;
    recorded = true;
    for (const [id, session] of Object.entries(reading.tokens ?? {})) {
      const usage = session.days?.[day];
      if (usage)
        read.set(id, {
          role: session.role,
          provider: session.provider ?? 'claude',
          usage,
          standalone: session.runtime === 'standalone',
        });
      else if (session.unreadable?.days.includes(day))
        unread.set(id, {
          role: session.role,
          reason: session.unreadable.reason,
        });
    }
  }
  const byRole: Record<string, Usage> = {};
  const byProvider: DayTokens['byProvider'] = {};
  const sessions: Record<string, number> = {};
  const estimated: Record<string, number> = {};
  const estimatedByProvider: Record<string, number> = {};
  const bySession: DayTokens['bySession'] = {};
  let standalone = 0;
  for (const [id, { role, provider, usage, standalone: own }] of read) {
    if (own) standalone += 1;
    // Role totals are a seat's, both of its sessions; a session keeps its role.
    const seat = seatOf(role);
    const priced = provider !== 'claude' && !paid.has(id);
    bySession[id] = {
      role,
      provider,
      usage,
      estimated: priced ? usage.dollars : 0,
    };
    addUsage((byRole[seat] ??= emptyUsage()), usage);
    addUsage(((byProvider[provider] ??= {})[seat] ??= emptyUsage()), usage);
    sessions[provider] = (sessions[provider] ?? 0) + 1;
    if (priced) {
      estimated[seat] = (estimated[seat] ?? 0) + usage.dollars;
      estimatedByProvider[provider] =
        (estimatedByProvider[provider] ?? 0) + usage.dollars;
    }
  }
  const unreadable: DayTokens['unreadable'] = {};
  for (const [id, { role, reason }] of unread)
    if (!read.has(id))
      ((unreadable[seatOf(role)] ??= {})[reason] ??= []).push(id);
  return {
    recorded,
    byRole,
    byProvider,
    sessions,
    estimated,
    estimatedByProvider,
    bySession,
    unreadable,
    ...(standalone ? { standalone } : {}),
  };
}

/** A role as the cost report names it: the Paseo `role` label its sessions carry (g5 is `reviewer`). */
export const roleLabel = (name: string, project: ProjectConfig = PROJECT) =>
  Object.hasOwn(project.roleLabels, name) ? project.roleLabels[name]! : name;

/**
 * Each session's role label, by agent ID: from Paseo's stored agent records of
 * the project's team (archived sessions too), then from what the snapshots and
 * readings kept of sessions whose record is gone.
 */
export function sessionRoles(
  snapshots: Snapshot[],
  readings: TokenReading[] = [],
  agentsDir?: string,
  project: ProjectConfig = PROJECT,
): Map<string, string> {
  const roles = new Map<string, string>();
  for (const snapshot of snapshots)
    for (const [id, agent] of Object.entries(snapshot.agents))
      if (agent.role) roles.set(id, agent.role);
  for (const reading of [...snapshots, ...readings])
    for (const [id, session] of Object.entries(reading.tokens ?? {}))
      if (session.role) roles.set(id, session.role);
  if (agentsDir)
    for (const record of agentRecords(agentsDir)) {
      const labels = (record.labels ?? {}) as Record<string, unknown>;
      if (
        typeof record.id === 'string' &&
        labels.team === project.team &&
        typeof labels.role === 'string' &&
        labels.role
      )
        roles.set(record.id, labels.role);
    }
  return roles;
}

/**
 * Whose a landed pull request was, as a role label, or 'unknown'. In order:
 * the session its `factory-owner` line names, by that session's Paseo label (a
 * retired session's too); the roster role the collector gave it; the role its
 * `factory-owner-role` line or branch names to the collector; and a branch named
 * for a role (`platform/...`), for any role a session carries, or for the
 * owner (`owner/...`).
 */
export function landingRole(
  subject: { role?: string | null; fields: Record<string, unknown> },
  roles: ReadonlyMap<string, string>,
  project: ProjectConfig = PROJECT,
): string {
  const { owner, owner_role: ownerRole, branch } = subject.fields;
  if (typeof owner === 'string' && owner) {
    const exact = roles.get(owner);
    if (exact) return exact;
    // A short ID (its first 8 characters) names a session when only one starts so.
    const matches = new Set(
      [...roles].filter(([id]) => id.startsWith(owner)).map(([, role]) => role),
    );
    if (owner.length >= 8 && matches.size === 1) return [...matches][0]!;
  }
  if (subject.role) return roleLabel(subject.role, project);
  if (
    typeof ownerRole === 'string' &&
    Object.hasOwn(project.roleLabels, ownerRole)
  )
    return roleLabel(ownerRole, project);
  if (typeof branch === 'string' && branch.includes('/')) {
    const prefix = branch.split('/')[0]!;
    if (project.ownerBranches.includes(prefix)) return prefix;
    if (Object.hasOwn(project.roleLabels, prefix))
      return roleLabel(prefix, project);
    if (new Set(roles.values()).has(prefix)) return prefix;
  }
  return 'unknown';
}

/**
 * A day's spend per role. Snapshots are walked in chronological order, summing
 * each session's positive deltas on `day`: a counter drop (daemon restart or
 * session reload) starts a new baseline instead of subtracting or zeroing the
 * day. A session created on `day` starts from 0 at birth; an older
 * session first seen on `day` establishes its baseline at its first reading.
 * Landed pull requests are counted from the folded event log by `fields.landed_at`
 * (falling back to `since`) and credited by `landingRole`.
 */
export function dayReport(
  snapshots: Snapshot[],
  state: FactoryState,
  day: string,
  /** Tokens read from the transcripts just now: newer than any snapshot's. */
  live?: TokenReading,
  options: {
    /** Each session's role label (sessionRoles); the snapshots' and readings' alone when absent. */
    roles?: ReadonlyMap<string, string>;
    project?: ProjectConfig;
  } = {},
): Report {
  const project = options.project ?? PROJECT;
  const roles =
    options.roles ??
    sessionRoles(snapshots, live ? [live] : [], undefined, project);
  const ordered = snapshots
    .filter((snapshot) => snapshot.ts.slice(0, 10) <= day)
    .sort((a, b) => a.ts.localeCompare(b.ts));
  const prev = new Map<string, number>();
  const dollars = new Map<string, number>();
  const perSession = new Map<string, { role: string; dollars: number }>();
  const paid = new Set<string>();
  let count = 0;
  for (const snapshot of ordered) {
    const date = snapshot.ts.slice(0, 10);
    if (!snapshot.recovered && date === day) count += 1;
    for (const [id, agent] of Object.entries(snapshot.agents)) {
      if (
        typeof agent.cost !== 'number' ||
        !Number.isFinite(agent.cost) ||
        agent.cost < 0
      )
        continue;
      if (agent.cost > 0) paid.add(id);
      const had = prev.get(id);
      if (date === day) {
        const delta =
          had !== undefined
            ? Math.max(0, agent.cost - had)
            : agent.created.slice(0, 10) === day
              ? agent.cost
              : 0;
        const name = agent.role || 'unlabelled';
        const seat = seatOf(name);
        dollars.set(seat, (dollars.get(seat) ?? 0) + delta);
        perSession.set(id, {
          role: name,
          dollars: (perSession.get(id)?.dollars ?? 0) + delta,
        });
      }
      prev.set(id, agent.cost);
    }
  }
  const landedBy = new Map<string, number>();
  let landed = 0;
  for (const subject of reportSubjects(state).flatMap((subjects) =>
    Object.values(subjects),
  )) {
    if (subject.kind !== 'pr' || subject.state !== 'landed') continue;
    const landedAt = subject.fields.landed_at;
    const when =
      typeof landedAt === 'string' && landedAt.length >= 10
        ? landedAt
        : subject.since;
    if (when?.slice(0, 10) !== day) continue;
    landed += 1;
    const owner = seatOf(landingRole(subject, roles, project));
    landedBy.set(owner, (landedBy.get(owner) ?? 0) + 1);
  }
  const tokens = dayTokens(live ? [...snapshots, live] : snapshots, day, paid);
  const names = new Set([
    ...dollars.keys(),
    ...landedBy.keys(),
    ...Object.keys(tokens.estimated),
  ]);
  const rows = [...names]
    .map((name) => ({
      role: name,
      dollars: dollars.get(name) ?? 0,
      estimated: tokens.estimated[name] ?? 0,
      landed: landedBy.get(name) ?? 0,
    }))
    .sort((a, b) => b.dollars + b.estimated - (a.dollars + a.estimated));
  const sessions = [
    ...new Set([...perSession.keys(), ...Object.keys(tokens.bySession)]),
  ]
    .map((id) => {
      const read = tokens.bySession[id];
      return {
        id,
        role: read?.role ?? perSession.get(id)?.role ?? 'unlabelled',
        provider: read?.provider ?? '-',
        dollars: perSession.get(id)?.dollars ?? 0,
        estimated: read?.estimated ?? 0,
        listPrice: read ? read.usage.dollars : null,
      };
    })
    .filter((row) => row.dollars + row.estimated > 0)
    .sort((a, b) => b.dollars + b.estimated - (a.dollars + a.estimated));
  return {
    day,
    rows,
    sessions,
    total: rows.reduce((sum, row) => sum + row.dollars, 0),
    estimated: rows.reduce((sum, row) => sum + row.estimated, 0),
    landed,
    snapshots: count,
    tokens,
  };
}

const money = (n: number) => `$${n.toFixed(2)}`;

/** A token count, short: 950, 12.3k, 4.5M, 1.23B. */
export const tokenCount = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(2)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)}k`
        : String(Math.round(n));

const share = (value: number | null) =>
  value === null ? '-' : `${(value * 100).toFixed(1)}%`;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const classes = (usage: Usage, per = 1) =>
  [usage.input, usage.cacheWrite, usage.cacheRead, usage.output]
    .map((n) => tokenCount(n / per))
    .join(' | ');

/** A harness as the report names it. */
const HARNESS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** What each harness's numbers are: one note each in the report. */
const PROVIDER_NOTES: Record<string, string> = {
  claude:
    "Claude Code: each request's usage from the session's transcript, its subagents' included. Paseo's dollars are this harness's; its list-price dollars are a check on them.",
  codex:
    "Codex: each response's usage (`token_usage_record` lines, or the running `token_count` total in older rollouts) from the thread's rollout under ~/.codex/sessions or ~/.codex/archived_sessions, its subagents' threads included. Paseo reports $0 for Codex and the account is a subscription, so its dollars are a list-price estimate at OpenAI's API prices, not a bill. Codex deletes archived rollouts, and what it keeps of a thread then (a running total in its state database) has no billing class or day: such a session is listed as not readable.",
  antigravity:
    "Antigravity: each model call's usage from the conversation's database under ~/.gemini/antigravity-cli/conversations, its subagents' conversations included. Paseo reports $0 for Antigravity and the account is a subscription, so its dollars are a list-price estimate at Google's Gemini API prices (Claude models at Anthropic's), not a bill. Antigravity records no cache writes: a Claude model's writes are in its uncached input, priced as input.",
};

/** What the numbers of the standalone runtime's sessions are, when the report has any. */
export const STANDALONE_NOTE =
  "Standalone runtime: a session's tokens by billing class are its CLI's own counts in its JSON output, on the UTC day each turn ended (a stopped turn's in the next turn's), and its dollars in the Paseo dollars column are the CLI's reported list-price cost, not Paseo's.";

/** What the report says of a harness with no usage record it reads. */
const unrecorded = (provider: string, sessions: number) =>
  `${provider}: ${plural(sessions, 'session')} with no token usage this report can read. Paseo records none for ${sessions === 1 ? 'it' : 'them'} (\`paseo inspect\` has no usage), and the factory has no reader for ${provider}'s own files, so ${sessions === 1 ? 'its' : 'their'} tokens and dollars are unknown, not zero.`;

/** The tokens section: by role and harness, per merged PR, and what could not be read. */
function renderTokens(reports: Report[]): string[] {
  const recorded = reports.filter((report) => report.tokens.recorded);
  const missing = reports.filter((report) => !report.tokens.recorded);
  if (!recorded.length)
    return [
      `Tokens: not recorded on ${missing.map((report) => report.day).join(', ')} (no snapshot or transcript read covers ${missing.length === 1 ? 'it' : 'them'}).`,
      '',
    ];
  const usage = new Map<string, Usage>();
  /** By `role` and harness, as `role\u0000provider`. */
  const cells = new Map<string, Usage>();
  const byProvider = new Map<string, Usage>();
  const sessions = new Map<string, number>();
  const estimatedBy = new Map<string, number>();
  const dollars = new Map<string, number>();
  const landed = new Map<string, number>();
  const unreadable = new Map<string, Map<string, Set<string>>>();
  let standalone = 0;
  for (const report of recorded) {
    standalone += report.tokens.standalone ?? 0;
    for (const [role, one] of Object.entries(report.tokens.byRole))
      usage.set(role, addUsage(usage.get(role) ?? emptyUsage(), one));
    for (const [provider, roles] of Object.entries(report.tokens.byProvider))
      for (const [role, one] of Object.entries(roles)) {
        const key = `${role}\u0000${provider}`;
        cells.set(key, addUsage(cells.get(key) ?? emptyUsage(), one));
        byProvider.set(
          provider,
          addUsage(byProvider.get(provider) ?? emptyUsage(), one),
        );
      }
    for (const [provider, n] of Object.entries(report.tokens.sessions))
      sessions.set(provider, (sessions.get(provider) ?? 0) + n);
    for (const [provider, n] of Object.entries(
      report.tokens.estimatedByProvider,
    ))
      estimatedBy.set(provider, (estimatedBy.get(provider) ?? 0) + n);
    for (const row of report.rows) {
      dollars.set(row.role, (dollars.get(row.role) ?? 0) + row.dollars);
      landed.set(row.role, (landed.get(row.role) ?? 0) + row.landed);
    }
    for (const [role, reasons] of Object.entries(report.tokens.unreadable)) {
      const byReason = unreadable.get(role) ?? new Map<string, Set<string>>();
      for (const [reason, ids] of Object.entries(reasons))
        byReason.set(
          reason,
          new Set([...(byReason.get(reason) ?? []), ...ids]),
        );
      unreadable.set(role, byReason);
    }
  }
  const all = [...usage.values()].reduce(addUsage, emptyUsage());
  const paseo = [...dollars.values()].reduce((sum, n) => sum + n, 0);
  const merged = [...landed.values()].reduce((sum, n) => sum + n, 0);
  const providers = [...byProvider.keys()].sort(
    (a, b) =>
      Number(b === 'claude') - Number(a === 'claude') || a.localeCompare(b),
  );
  // A harness that is not Claude Code was read: each row names its harness.
  const several = providers.some((provider) => provider !== 'claude');
  const roles = [...new Set([...usage.keys(), ...dollars.keys()])]
    .filter((role) => usage.has(role) || (dollars.get(role) ?? 0) > 0)
    .sort(
      (a, b) =>
        (usage.get(b)?.dollars ?? 0) - (usage.get(a)?.dollars ?? 0) ||
        (dollars.get(b) ?? 0) - (dollars.get(a) ?? 0),
    );
  const row = (
    role: string,
    one: Usage | undefined,
    paid: string,
    provider?: string,
  ) => {
    const name = provider === undefined ? role : `${role} | ${provider}`;
    return one
      ? `| ${name} | ${classes(one)} | ${share(cacheReadShare(one))} | ${money(one.dollars)} | ${paid} |`
      : `| ${name} | - | - | - | - | - | - | ${paid} |`;
  };
  const rows = several
    ? roles.flatMap((role) => {
        const of = providers.filter((provider) =>
          cells.has(`${role}\u0000${provider}`),
        );
        // Paseo's dollars are Claude Code's: they go on its row, made if need be.
        if ((dollars.get(role) ?? 0) > 0 && !of.includes('claude'))
          of.unshift('claude');
        return of.map((provider) =>
          row(
            role,
            cells.get(`${role}\u0000${provider}`),
            provider === 'claude' ? money(dollars.get(role) ?? 0) : '-',
            provider,
          ),
        );
      })
    : roles.map((role) =>
        row(role, usage.get(role), money(dollars.get(role) ?? 0)),
      );
  const lines = [
    `## Tokens by billing class${missing.length ? ` (${recorded.map((report) => report.day).join(', ')} only)` : ''}`,
    '',
    `| Role |${several ? ' Provider |' : ''} Uncached input | Cache write | Cache read | Output | Cache-read share of input | List-price dollars | Paseo dollars |`,
    `| --- |${several ? ' --- |' : ''} --- | --- | --- | --- | --- | --- | --- |`,
    ...rows,
    row('All roles', all, money(paseo), several ? 'all' : undefined),
    '',
  ];
  const owners = [...landed.entries()]
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  if (merged) {
    lines.push(
      '| Tokens per merged PR | Merged PRs | Uncached input | Cache write | Cache read | Output |',
      '| --- | --- | --- | --- | --- | --- |',
      `| All roles | ${merged} | ${classes(all, merged)} |`,
      ...owners.map(([role, n]) => {
        const one = usage.get(role);
        return one
          ? `| ${role} | ${n} | ${classes(one, n)} |`
          : `| ${role} | ${n} | - | - | - | - |`;
      }),
      '',
    );
  }
  // Sessions not read, by harness: a read harness's whose record is gone, and
  // those of a harness with no usage record this report reads (Devin).
  const gone = new Map<string, Set<string>>();
  const silent = new Map<string, Set<string>>();
  for (const reasons of unreadable.values())
    for (const [reason, ids] of reasons) {
      const read = Object.entries(MISSING).find(([, why]) => why === reason);
      const into = read ? gone : silent;
      const provider = read ? read[0] : reason;
      into.set(provider, new Set([...(into.get(provider) ?? []), ...ids]));
    }
  const shown = [...new Set([...providers, ...gone.keys()])].sort(
    (a, b) =>
      Number(b === 'claude') - Number(a === 'claude') || a.localeCompare(b),
  );
  if (shown.some((provider) => provider !== 'claude') || silent.size) {
    lines.push(
      '### By provider',
      '',
      '| Provider | Sessions read | Uncached input | Cache write | Cache read | Output | List-price dollars | Dollars in the totals |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      ...shown.map((provider) => {
        const one = byProvider.get(provider) ?? emptyUsage();
        const missed = gone.get(provider)?.size ?? 0;
        const counted =
          provider === 'claude'
            ? `${money(paseo)} (Paseo)`
            : `${money(estimatedBy.get(provider) ?? 0)} (list-price estimate, subscription)`;
        const read = sessions.get(provider) ?? 0;
        const count = missed ? `${read} of ${read + missed}` : String(read);
        // None read: unknown, never $0.
        return read
          ? `| ${provider} | ${count} | ${classes(one)} | ${money(one.dollars)} | ${counted} |`
          : `| ${provider} | ${count} | - | - | - | - | - | unknown, not $0 |`;
      }),
      ...[...silent.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(
          ([provider, ids]) =>
            `| ${provider} | 0 of ${ids.size} | - | - | - | - | - | unknown, not $0 |`,
        ),
      '',
      ...shown.flatMap((provider) =>
        PROVIDER_NOTES[provider] ? [PROVIDER_NOTES[provider]] : [],
      ),
      ...[...silent.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([provider, ids]) => unrecorded(provider, ids.size)),
      '',
    );
  }
  if (unreadable.size) {
    const listed = [...unreadable.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(
        ([role, reasons]) =>
          `${role} ${[...reasons.entries()]
            .map(
              ([reason, ids]) => `${plural(ids.size, 'session')} (${reason})`,
            )
            .join(', ')}`,
      );
    lines.push(
      `Not readable, so not in the tokens (unknown, not zero): ${listed.join('; ')}.`,
    );
  }
  if (standalone) lines.push(STANDALONE_NOTE);
  if (all.unpriced)
    lines.push(
      `${plural(all.unpriced, 'request')} on a model or tier with no list price here: in the tokens, not in the list-price dollars.`,
    );
  if (missing.length)
    lines.push(
      `Tokens not recorded on ${missing.map((report) => report.day).join(', ')}: those days are left out of this section, Paseo dollars included.`,
    );
  if (unreadable.size || standalone || all.unpriced || missing.length)
    lines.push('');
  return lines;
}

/** The middle value; the mean of the middle two for an even count. */
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/**
 * The cost of each session over the reports' days, most first, with the
 * median session and those over `project.costNoteMultiple` times it: with one
 * session per task, a session's cost is a task's.
 */
function renderSessions(reports: Report[], project: ProjectConfig): string[] {
  const byId = new Map<string, SessionRow>();
  for (const report of reports)
    for (const row of report.sessions ?? []) {
      const have = byId.get(row.id);
      byId.set(
        row.id,
        have
          ? {
              ...have,
              dollars: have.dollars + row.dollars,
              estimated: have.estimated + row.estimated,
              listPrice:
                have.listPrice === null && row.listPrice === null
                  ? null
                  : (have.listPrice ?? 0) + (row.listPrice ?? 0),
            }
          : { ...row },
      );
    }
  const rows = [...byId.values()].sort(
    (a, b) => b.dollars + b.estimated - (a.dollars + a.estimated),
  );
  if (!rows.length) return [];
  const middle = median(rows.map((row) => row.dollars + row.estimated));
  const limit = middle * project.costNoteMultiple;
  const over = rows.filter((row) => row.dollars + row.estimated > limit);
  return [
    '## By session',
    '',
    `${plural(rows.length, 'session')} spent; the median session ${money(middle)}, and ${over.length} over ${project.costNoteMultiple}x the median (${money(limit)}).`,
    '',
    `| Session | Role | Provider | Dollars | Paseo dollars | List-price estimate | List-price dollars of its tokens | Over ${project.costNoteMultiple}x the median |`,
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(
      (row) =>
        `| ${row.id.slice(0, 8)} | ${row.role} | ${row.provider} | ${money(row.dollars + row.estimated)} | ${money(row.dollars)} | ${money(row.estimated)} | ${row.listPrice === null ? '-' : money(row.listPrice)} | ${row.dollars + row.estimated > limit ? 'yes' : ''} |`,
    ),
    '',
  ];
}

export function render(
  reports: Report[],
  title: string,
  project: ProjectConfig = PROJECT,
  taskComparisons: string[] = [],
  fleetSpendLines: string[] = [],
  modelOutcomeLines: string[] = [],
): string {
  const total = reports.reduce((sum, report) => sum + report.total, 0);
  const estimated = reports.reduce((sum, report) => sum + report.estimated, 0);
  const landed = reports.reduce((sum, report) => sum + report.landed, 0);
  const byRole = new Map<string, RoleRow>();
  for (const report of reports)
    for (const row of report.rows) {
      const have = byRole.get(row.role) ?? {
        role: row.role,
        dollars: 0,
        estimated: 0,
        landed: 0,
      };
      have.dollars += row.dollars;
      have.estimated += row.estimated;
      have.landed += row.landed;
      byRole.set(row.role, have);
    }
  const rows = [...byRole.values()].sort(
    (a, b) => b.dollars + b.estimated - (a.dollars + a.estimated),
  );
  // Sessions Paseo reports $0 for were read (Codex, Antigravity): their
  // list-price dollars are a column of their own, and in the totals.
  const both = estimated > 0;
  const estimatedFor = [
    ...new Set(
      reports.flatMap((report) =>
        Object.entries(report.tokens.estimatedByProvider ?? {})
          .filter(([, dollars]) => dollars > 0)
          .map(([provider]) => HARNESS[provider] ?? provider),
      ),
    ),
  ].sort();
  const spent = total + estimated;
  const days = `${reports.length} day${reports.length === 1 ? '' : 's'}`;
  const lines = [
    `# ${title}`,
    '',
    both
      ? `Total ${money(spent)} across ${days}: ${money(total)} of Paseo dollars and ${money(estimated)} list-price estimate for the sessions Paseo reports as $0 (${estimatedFor.join(', ')}); ${landed} pull request${landed === 1 ? '' : 's'} landed${landed ? `, so ${money(spent / landed)} per merged pull request` : ''}.`
      : `Total ${money(total)} across ${days}; ${landed} pull request${landed === 1 ? '' : 's'} landed${landed ? `, so ${money(total / landed)} per merged pull request` : ''}.`,
    '',
    both
      ? '| Role | Dollars | Paseo dollars | List-price estimate | Merged PRs (by owner role) | Dollars per merged PR |'
      : '| Role | Dollars | Merged PRs (by owner role) | Dollars per merged PR |',
    both
      ? '| --- | --- | --- | --- | --- | --- |'
      : '| --- | --- | --- | --- |',
    ...rows.map((row) => {
      const sum = row.dollars + row.estimated;
      // No dollars measured (a Devin's, the owner's own) is not $0 a pull request.
      const per = row.landed && sum > 0 ? money(sum / row.landed) : '-';
      return both
        ? `| ${row.role} | ${money(sum)} | ${money(row.dollars)} | ${money(row.estimated)} | ${row.landed} | ${per} |`
        : `| ${row.role} | ${money(row.dollars)} | ${row.landed} | ${per} |`;
    }),
    '',
  ];
  if (reports.length > 1) {
    lines.push(
      both
        ? '| Day | Dollars | Paseo dollars | List-price estimate | List-price dollars from tokens | Merged PRs | Snapshots |'
        : '| Day | Dollars | List-price dollars from tokens | Merged PRs | Snapshots |',
      both
        ? '| --- | --- | --- | --- | --- | --- | --- |'
        : '| --- | --- | --- | --- | --- |',
    );
    for (const report of reports) {
      const priced = Object.values(report.tokens.byRole).reduce(
        (sum, usage) => sum + usage.dollars,
        0,
      );
      const tokens = report.tokens.recorded ? money(priced) : '-';
      lines.push(
        both
          ? `| ${report.day} | ${money(report.total + report.estimated)} | ${money(report.total)} | ${money(report.estimated)} | ${tokens} | ${report.landed} | ${report.snapshots} |`
          : `| ${report.day} | ${money(report.total)} | ${tokens} | ${report.landed} | ${report.snapshots} |`,
      );
    }
    lines.push('');
  }
  if (taskComparisons.length)
    lines.push(
      '## Per closed issue',
      '',
      ...taskComparisons.map((line) => `- ${line}`),
      '',
    );
  lines.push(...renderSessions(reports, project), ...renderTokens(reports));
  if (modelOutcomeLines.length) lines.push(...modelOutcomeLines);
  const partial = reports.filter((report) => report.snapshots < 2);
  lines.push(
    "How this is measured: Paseo reports each session's cumulative dollars, so a day's spend sums each session's positive changes between snapshots (a counter drop starts a new baseline rather than subtracting or zeroing the day). A session that is running reads 0 and is measured at its next idle snapshot, so a busy day can be under-counted until then.",
    "Landed pull requests come from the folded event log by `landed_at` (falling back to the state-change timestamp). Each is put to the role of the session its `factory-owner` line names (by the session's Paseo label), else the collector's roster role, else the builder its `factory-owner-role` line names, else the role or `owner/` its branch is named for.",
    "Tokens are read from each session's own records (Claude Code's transcripts, Codex's rollouts, Antigravity's conversation databases), subagents included: each request once, on the UTC day of its timestamp. List-price dollars price those tokens at each model's list price: for Claude Code a check on Paseo's dollars, and for Codex and Antigravity, which Paseo reports as $0, the only dollars there are.",
  );
  if (partial.length)
    lines.push(
      `Under 2 snapshots on ${partial.map((report) => report.day).join(', ')}: only partly measured.`,
    );
  if (fleetSpendLines.length) lines.push('', ...fleetSpendLines);
  return `${lines.join('\n')}\n`;
}

const dayBefore = (day: string, back: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - back * 86_400_000)
    .toISOString()
    .slice(0, 10);

function taskComparisons(
  paths: Paths,
  state: FactoryState,
  first: string,
  end: string,
) {
  return perClosedIssueLines(
    Object.values(readTaskCosts(paths.root).finished),
    state,
    Date.parse(`${first}T00:00:00Z`),
    Date.parse(`${end}T00:00:00Z`),
  );
}

/** Replace a daily report atomically. The caller holds its write lock. */
function writeDailyReport(path: string, text: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Take a snapshot and write yesterday's report, refreshing only its published fleet section. */
export function tick(
  deps: Deps,
  state: FactoryState,
  out: (line: string) => void,
) {
  const snapshot = takeSnapshot(deps);
  const today = snapshot.ts.slice(0, 10);
  const snapshots = costSnapshots(deps.paths, dayBefore(today, 1));
  const report = dayReport(snapshots, state, today);
  out(
    `snapshot: ${Object.keys(snapshot.agents).length} Paseo-priced sessions (${money(
      Object.values(snapshot.agents).reduce(
        (sum, agent) => sum + agent.cost,
        0,
      ),
    )} cumulative), ${Object.keys(report.tokens.bySession).length} token readings (${money(report.estimated)} list-price estimate)`,
  );
  const yesterday = dayBefore(today, 1);
  const path = join(reportDir(deps.paths), `${yesterday}.md`);
  const fleet = readFleetSpend(deps.paths.root, OPS_HOOKS.fleetSpendReport);
  const row =
    fleet.status === 'published' ? fleet.days.get(yesterday) : undefined;
  // Keep the existing session-data requirement when there is no published fleet row either.
  if (!row && !snapshots.some((one) => one.ts.slice(0, 10) <= yesterday))
    return;
  mkdirSync(reportDir(deps.paths), { recursive: true, mode: 0o700 });
  withLock(`${path}.lock`, () => {
    const fleetLines = fleetSpendReportLines(fleet, [yesterday]);
    if (existsSync(path)) {
      // A later publisher pass can complete yesterday's row after the first
      // report was written. Preserve every byte of the session cost report.
      if (!row) return;
      const previous = readFileSync(path, 'utf8');
      const start = previous.lastIndexOf('\n## AWS spot fleet\n');
      const oldSection = start === -1 ? '' : previous.slice(start);
      const asOf = /, as of (\S+)/.exec(oldSection)?.[1];
      if (asOf && Date.parse(asOf) > Date.parse(row.asOf)) return;
      const prefix =
        start === -1 ? previous + '\n' : previous.slice(0, start + 1);
      const updated = prefix + fleetLines.join('\n') + '\n';
      if (updated !== previous) writeDailyReport(path, updated);
      return;
    }
    writeDailyReport(
      path,
      render(
        [
          dayReport(snapshots, state, yesterday, undefined, {
            roles: sessionRoles(
              snapshots,
              [],
              installationAgents(deps.dirs.agentsDir, deps.dirs.standaloneHome),
              deps.project,
            ),
            project: deps.project,
          }),
        ],
        `Cost, ${yesterday} (UTC)`,
        deps.project,
        taskComparisons(deps.paths, state, yesterday, today),
        fleetLines,
      ),
    );
    out(`wrote ${path}`);
  });
}

/** The seven days ending the day before `today`, oldest first, with the transcripts still on disk read. */
export function weekReport(
  paths: Paths,
  state: FactoryState,
  today: string,
  dirs: ContextDirs,
  project: ProjectConfig = PROJECT,
  options: {
    config?: ProjectFile;
    checkout?: string;
    prPaths?: ReadonlyMap<string, readonly string[]>;
  } = {},
) {
  const days = [7, 6, 5, 4, 3, 2, 1].map((back) => dayBefore(today, back));
  const snapshots = costSnapshots(paths, days[0]);
  const live = {
    tokenDays: days,
    tokens: readSessionTokens(dirs, days, project.team),
  };
  const roles = sessionRoles(
    snapshots,
    [live],
    installationAgents(dirs.agentsDir, dirs.standaloneHome),
    project,
  );
  const modelSummary = analyzeProjectModels({
    id: project.team,
    home: paths.root,
    config: options.config ?? PROJECT_CONFIG,
    checkout: options.checkout ?? PRODUCT_DIR,
    since: `${days[0]}T00:00:00.000Z`,
    until: `${today}T00:00:00.000Z`,
    now: new Date(`${today}T00:00:00.000Z`),
    liveTokens: live,
    ...(options.prPaths ? { prPaths: options.prPaths } : {}),
  });
  return render(
    days.map((day) =>
      dayReport(snapshots, state, day, live, { roles, project }),
    ),
    `Cost, ${days[0]} to ${days[6]} (UTC)`,
    project,
    taskComparisons(paths, state, days[0]!, today),
    fleetSpendReportLines(
      readFleetSpend(paths.root, OPS_HOOKS.fleetSpendReport),
      days,
    ),
    renderWeeklyModelSection(modelSummary),
  );
}

/** Whether `day` is a real YYYY-MM-DD UTC calendar date (no rollover like 2026-02-30). */
export function isCalendarDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

/** One day's report, with the transcripts still on disk read. Writes nothing. */
export function oneDayReport(
  paths: Paths,
  state: FactoryState,
  day: string,
  dirs: ContextDirs,
  project: ProjectConfig = PROJECT,
) {
  if (!isCalendarDay(day))
    throw new Error(`invalid calendar date: ${JSON.stringify(day)}`);
  const live = {
    tokenDays: [day],
    tokens: readSessionTokens(dirs, [day], project.team),
  };
  const snapshots = costSnapshots(paths, day);
  const roles = sessionRoles(
    snapshots,
    [live],
    installationAgents(dirs.agentsDir, dirs.standaloneHome),
    project,
  );
  return render(
    [dayReport(snapshots, state, day, live, { roles, project })],
    `Cost, ${day} (UTC)`,
    project,
    taskComparisons(paths, state, day, dayBefore(day, -1)),
    fleetSpendReportLines(
      readFleetSpend(paths.root, OPS_HOOKS.fleetSpendReport),
      [day],
    ),
  );
}

/** Compare up to seven complete UTC days after rollout against the baseline. */
export function reviewCostReport(
  paths: Paths,
  state: FactoryState,
  start: string,
  end: string,
  dirs: ContextDirs,
): string {
  const after = Date.parse(end) - Date.parse(start);
  if (
    !isCalendarDay(start) ||
    !isCalendarDay(end) ||
    start <= BASELINE ||
    after < 0 ||
    after > 6 * 86_400_000
  )
    throw new Error('Expected up to seven UTC days after 2026-12-11');
  const days = [BASELINE];
  for (let i = 0; i <= after / 86_400_000; i++) days.push(dayBefore(start, -i));
  const snapshots = costSnapshots(paths, BASELINE);
  const live = {
    tokenDays: days,
    tokens: readSessionTokens(dirs, days, PROJECT.team),
  };
  const roles = sessionRoles(
    snapshots,
    [live],
    installationAgents(dirs.agentsDir, dirs.standaloneHome),
    PROJECT,
  );
  return reviewCostSummary(
    paths,
    days.map((day) => dayReport(snapshots, state, day, live, { roles })),
    start,
    end,
    state,
  );
}
