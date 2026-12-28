// crewmill session-retention (issue 269): an opt-in pass that hard-deletes
// the factory's old archived sessions, so the runtime's session history, which
// every listing of archived sessions reads whole, stops growing without bound.
//
// - Off by default: FACTORY_SESSION_RETENTION=off|dry|on on the workspace-sweep
//   job, and `session-retention.off` in the factory home stops it.
// - A session is deleted only when it carries the project's team label, is
//   archived and closed with no background work, and it, its archive and its
//   last activity are all older than the retention (`sessions.retentionDays`,
//   30 days by default, at least 14).
// - Never one that something still names: a roster seat, an open workspace,
//   a row of the live review table, a seat hand-off, or a subject of the
//   factory state that is not finished (an open pull request's owner marker,
//   an open issue's claim, an open ask), of this project or of any other
//   project of the installation. A claim names a session by the first 8
//   characters of its ID, so any such prefix keeps every session it starts.
// - Nor one that an open pull request of the factory's own repository names
//   in its owner markers. The collector folds in no factory pull request, so
//   no project home holds those on an installation without the factory
//   repository's own project: each pass reads them from GitHub (issue 291).
// - Unreadable evidence stops the whole pass before it deletes anything.
// - `dry` lists the sessions a pass would delete; `on` deletes at most
//   SESSION_RETENTION_BATCH of them per pass, oldest first, after inspecting
//   each again to see that it is still archived.
//
// What goes is the runtime's own record of the session: its transcript
// (Paseo's timeline, or the standalone runtime's turns and log). The cost
// snapshots keep the session's cost and tokens as read while it ran, the
// review archive keeps its review rows, and the factory log keeps its events.
import { hostOf } from './runtime/runtime.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownerLines } from './pr-owner-markers.ts';
import type { Roster } from './product.ts';
import { MIN_SESSION_RETENTION_DAYS } from './project-operations.ts';
import {
  RuntimeError,
  runtimeDaemonDown,
  sessionNotFound,
  type AgentRuntime,
  type RuntimeSession,
} from './runtime/index.ts';

export const SESSION_RETENTION_MODES = ['off', 'dry', 'on'] as const;
export type SessionRetentionMode = (typeof SESSION_RETENTION_MODES)[number];

/** The most sessions one pass deletes: a pass of the hourly job stays short. */
export const SESSION_RETENTION_BATCH = 50;

/** The file in the factory home that stops the pass. */
export const SESSION_RETENTION_OFF = 'session-retention.off';

const DAY_MS = 86_400_000;

/** A subject's states in which nothing it names can still act or be acted on. */
const FINISHED: Readonly<Record<string, readonly string[]>> = {
  pr: ['landed', 'closed'],
  issue: ['closed'],
  task: ['done', 'dropped'],
  ask: ['resolved', 'withdrawn'],
  incident: ['resolved'],
  train: ['landed', 'closed'],
};

/** The files of a project home that name sessions. */
const STATE_FILE = 'state.json';
const REVIEWS_FILE = 'review-sessions.json';
const HANDOFF_FILE = 'seat-handoff.json';

/**
 * A session ID or the 8-character prefix a claim names one by: 8 hex
 * characters that no other hex character adjoins (so not a part of a commit
 * SHA), then the rest of a UUID when it follows.
 */
const SESSION_NAME =
  /(?<![0-9a-f])([0-9a-f]{8})(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?(?![0-9a-f])/gi;

export interface SessionRetentionDeps {
  mode: Exclude<SessionRetentionMode, 'off'>;
  runtime: AgentRuntime;
  /** The project's team label: only its sessions are judged. */
  team: string;
  /** Days an archived session is kept (sessions.retentionDays). */
  days: number;
  /**
   * Every project home of the installation whose state may name a session,
   * this project's first: its state is required, another's may be absent.
   */
  homes: readonly string[];
  /**
   * Every open pull request of the factory's own repository, as an owner
   * reader sees it (a fork's markers dropped, `ownerReadable`); it throws when
   * the list cannot be read whole (`openPullsRest`).
   */
  factoryPulls: () => readonly { body: string }[];
  roster: () => Roster | null;
  now: () => Date;
  out: (line: string) => void;
  /** At most this many deletions per pass (SESSION_RETENTION_BATCH). */
  batch?: number;
}

export interface SessionRetentionResult {
  /** Why the pass stopped before judging, when it did. */
  refused?: string;
  /** The sessions past the retention that nothing names, oldest first. */
  due: string[];
  /** The sessions this pass deleted (none when dry). */
  deleted: string[];
  /** Why the pass stopped partway, when an inspect or a delete failed. */
  failed?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Add every session name in `value`, a parsed JSON value read at any depth
 * (keys too), to `names`, as 8-character prefixes.
 */
export function addSessionNames(value: unknown, names: Set<string>) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(SESSION_NAME))
      names.add(match[1]!.toLowerCase());
  } else if (Array.isArray(value)) {
    for (const item of value) addSessionNames(item, names);
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      addSessionNames(key, names);
      addSessionNames(item, names);
    }
  }
}

/** A JSON file's value, undefined when it is absent; any other failure throws. */
function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return JSON.parse(text) as unknown;
}

/**
 * The session names one project home holds: those of its state's unfinished
 * subjects, of its live review rows and of its seat hand-offs. A string says
 * why the home could not be read.
 */
export function homeSessionNames(
  home: string,
  required: boolean,
  names: Set<string>,
): string | null {
  let state: unknown;
  let reviews: unknown;
  let handoff: unknown;
  try {
    state = readJson(join(home, STATE_FILE));
    reviews = readJson(join(home, REVIEWS_FILE));
    handoff = readJson(join(home, HANDOFF_FILE));
  } catch {
    return `the factory files of ${home} could not be read`;
  }
  if (state === undefined) {
    if (required) return `${join(home, STATE_FILE)} is missing`;
  } else {
    if (!isRecord(state) || !isRecord(state.subjects))
      return `${join(home, STATE_FILE)} holds no subjects`;
    for (const subject of Object.values(state.subjects)) {
      if (!isRecord(subject))
        return `${join(home, STATE_FILE)} has an unreadable subject`;
      const finished = FINISHED[String(subject.kind)];
      if (finished && finished.includes(String(subject.state))) continue;
      addSessionNames(subject.fields, names);
    }
  }
  if (reviews !== undefined && !Array.isArray(reviews))
    return `${join(home, REVIEWS_FILE)} holds no review rows`;
  addSessionNames(reviews, names);
  if (handoff !== undefined && !isRecord(handoff))
    return `${join(home, HANDOFF_FILE)} holds no hand-off record`;
  addSessionNames(handoff, names);
  return null;
}

/** A time a listing gives, as milliseconds; NaN for one that does not read. */
function time(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

interface Due {
  id: string;
  role: string;
  archivedAt: string;
  /** The newest of the session's times, which orders the deletions. */
  newest: number;
}

/** Judge every listed session and, when `on`, delete the oldest due ones. */
export function sessionRetention(
  deps: SessionRetentionDeps,
): SessionRetentionResult {
  const refuse = (reason: string): SessionRetentionResult => {
    deps.out(
      `session-retention ${deps.mode}: stopped, ${reason}; nothing deleted`,
    );
    return { refused: reason, due: [], deleted: [] };
  };
  if (!Number.isInteger(deps.days) || deps.days < MIN_SESSION_RETENTION_DAYS)
    return refuse(
      `the retention of ${deps.days} days is not a whole number of days from ${MIN_SESSION_RETENTION_DAYS}`,
    );

  const roster = deps.roster();
  if (!roster?.lead) return refuse('the roster could not be read');

  let listed: RuntimeSession[];
  let workspaces: { id?: string; host?: string }[];
  try {
    listed = deps.runtime.list({ global: true, includeArchived: true });
    workspaces = deps.runtime.workspace.list();
  } catch (error) {
    // A daemon that is not running skips the tick (factory-main.ts).
    if (runtimeDaemonDown(error)) throw error;
    return refuse(
      `the runtime could not list its sessions and workspaces (${error instanceof RuntimeError ? error.message : String(error)})`,
    );
  }
  // An empty or partial answer would make every session look unused.
  if (!listed.some((one) => isRecord(one) && one.id === roster.lead))
    return refuse('the session list does not hold the lead');
  if (!workspaces.length) return refuse('the workspace list is empty');
  const openWorkspaces = new Set<string>();
  for (const one of workspaces) {
    if (typeof one.id !== 'string')
      return refuse('the workspace list has an unreadable entry');
    openWorkspaces.add(JSON.stringify([hostOf(one), one.id]));
  }

  const names = new Set<string>();
  for (const [index, home] of deps.homes.entries()) {
    const problem = homeSessionNames(home, index === 0, names);
    if (problem) return refuse(problem);
  }
  // No project home holds them where the factory repository is no project of
  // the installation, and an owner left out would lose its session (issue 291).
  let factoryPulls: readonly { body: string }[];
  try {
    factoryPulls = deps.factoryPulls();
  } catch (error) {
    return refuse(
      `the factory repository's open pull requests could not be read (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  for (const pull of factoryPulls) {
    if (!isRecord(pull) || typeof pull.body !== 'string')
      return refuse(
        "the factory repository's open pull requests have an unreadable entry",
      );
    addSessionNames(ownerLines(pull.body), names);
  }
  addSessionNames(Object.values(roster), names);

  const cutoff = deps.now().getTime() - deps.days * DAY_MS;
  const due: Due[] = [];
  const kept = { named: 0, workspace: 0, recent: 0, live: 0 };
  for (const one of listed) {
    if (
      !isRecord(one) ||
      typeof one.id !== 'string' ||
      typeof one.status !== 'string'
    )
      return refuse('the session list has an unreadable entry');
    const labels = isRecord(one.labels) ? one.labels : {};
    if (labels.team !== deps.team) continue;
    const archivedAt = time(one.archivedAt);
    if (
      !Number.isFinite(archivedAt) ||
      one.status !== 'closed' ||
      !!one.released ||
      (one.backgroundWork?.count ?? 0) > 0
    ) {
      kept.live++;
      continue;
    }
    const times = [
      one.archivedAt,
      one.createdAt,
      one.updatedAt,
      one.lastUserMessageAt,
    ]
      .filter((value) => value !== undefined && value !== null)
      .map(time);
    const newest = Math.max(...times);
    if (times.some((value) => !Number.isFinite(value)) || newest > cutoff) {
      kept.recent++;
      continue;
    }
    if (
      typeof one.workspaceId === 'string' &&
      openWorkspaces.has(JSON.stringify([hostOf(one), one.workspaceId]))
    ) {
      kept.workspace++;
      continue;
    }
    if (names.has(one.id.slice(0, 8).toLowerCase())) {
      kept.named++;
      continue;
    }
    due.push({
      id: one.id,
      role: typeof labels.role === 'string' ? labels.role : 'unlabelled',
      archivedAt: one.archivedAt as string,
      newest,
    });
  }
  due.sort((a, b) => a.newest - b.newest || a.id.localeCompare(b.id));
  const batch = due.slice(0, deps.batch ?? SESSION_RETENTION_BATCH);
  deps.out(
    `session-retention ${deps.mode}: ${due.length} archived sessions of team ${deps.team} past ${deps.days} days that nothing names; kept ${kept.named} still named, ${kept.workspace} in an open workspace, ${kept.recent} recent, ${kept.live} not archived; ${deps.mode === 'dry' ? 'would delete' : 'deleting'} ${batch.length} this pass`,
  );
  const result: SessionRetentionResult = {
    due: due.map((one) => one.id),
    deleted: [],
  };
  for (const one of batch) {
    const what = `${one.id} (${one.role}, archived ${one.archivedAt.slice(0, 10)})`;
    if (deps.mode === 'dry') {
      deps.out(`session-retention dry: would delete ${what}`);
      continue;
    }
    try {
      // Read again just before: the listing may be minutes old, and Paseo's
      // delete would stop a session that was taken up again since.
      const detail = deps.runtime.inspect(one.id);
      if (
        detail.archived !== true ||
        detail.status === 'running' ||
        detail.status === 'initializing'
      ) {
        deps.out(
          `session-retention on: kept ${what}: it is no longer archived, or it runs`,
        );
        continue;
      }
      deps.runtime.delete(one.id);
    } catch (error) {
      if (!sessionNotFound(error)) {
        result.failed = `${what}: ${error instanceof Error ? error.message : String(error)}`;
        deps.out(`session-retention on: stopped at ${result.failed}`);
        break;
      }
      deps.out(`session-retention on: ${what} was already gone`);
      continue;
    }
    result.deleted.push(one.id);
    deps.out(`session-retention on: deleted ${what}`);
  }
  return result;
}
