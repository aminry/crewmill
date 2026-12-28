import {
  matchOwnerMarker,
  ownerMarker,
  OWNER_MARKER_NAMES,
} from './project.ts';
import { UUID } from './review-request.ts';
import { runtimeFor, type AgentRuntime } from './runtime/index.ts';
import type { Runner } from './runner.ts';

const markerPrefix = (kind: keyof typeof OWNER_MARKER_NAMES) =>
  new RegExp(String.raw`<!--\s*${OWNER_MARKER_NAMES[kind]}\s*:`, 'gi');
const sessionPrefix = markerPrefix('session');
const rolePrefix = markerPrefix('role');
const projectPrefix = markerPrefix('project');

/** Any text that could make up an owner marker: they all start with this. */
const OWNER_TEXT = /factory-owner/i;

/**
 * A body with every line that mentions an owner marker dropped. Every marker
 * is one literal `factory-owner` name, so no line that remains can hold or
 * rebuild one, whatever was nested in the dropped ones.
 */
export const withoutOwnerLines = (body: string) =>
  body
    .split('\n')
    .filter((line) => !OWNER_TEXT.test(line))
    .join('\n');

/** The lines of a body that mention an owner marker: those withoutOwnerLines drops. */
export const ownerLines = (body: string) =>
  body
    .split('\n')
    .filter((line) => OWNER_TEXT.test(line))
    .join('\n');

export interface HeadOf {
  body?: string | null;
  head?: { ref?: string; repo?: { full_name?: string } | null } | null;
  base?: { repo?: { full_name?: string } | null } | null;
}

/**
 * Whether a pull request's head is not a branch of its repository (`repo`,
 * else the base's as GitHub gives it): a fork's, or one whose repository
 * GitHub no longer has (`null`). A read with no head repository, or no
 * repository to compare it with, says nothing (`false`).
 */
export function foreignHead(
  read: object | null | undefined,
  repo?: string,
): boolean {
  const pull = read as HeadOf | null | undefined;
  repo ??= pull?.base?.repo?.full_name;
  if (pull?.head?.repo === null) return true;
  const head = pull?.head?.repo?.full_name;
  return (
    typeof head === 'string' &&
    typeof repo === 'string' &&
    head.toLowerCase() !== repo.toLowerCase()
  );
}

/**
 * A pull request as an owner reader sees it. Anyone can write a fork's body
 * and name its branch, so a fork's owner markers are dropped and its branch
 * names no role: no session owns it, and what it routes goes to the lead.
 */
export function ownerReadable<T extends object>(pull: T, repo?: string): T {
  if (!foreignHead(pull, repo)) return pull;
  const read = pull as HeadOf;
  return {
    ...pull,
    body: withoutOwnerLines(read.body ?? ''),
    head: read.head ? { ...read.head, ref: '' } : read.head,
  };
}

/** Reject extra or malformed marker comments before adopting or stamping a body. */
export function readOwnerMarkers(body: string) {
  const owner = matchOwnerMarker('session', body)?.[1];
  const role = matchOwnerMarker('role', body)?.[1];
  const project = matchOwnerMarker('project', body)?.[1];
  const malformed =
    (owner !== undefined && !UUID.test(owner)) ||
    [...body.matchAll(sessionPrefix)].length !== Number(Boolean(owner)) ||
    [...body.matchAll(rolePrefix)].length !== Number(Boolean(role)) ||
    [...body.matchAll(projectPrefix)].length !== Number(Boolean(project));
  return { owner, role, project, malformed };
}

/**
 * Stamps the owner session, its role and its project (the session team) on a
 * body, replacing the markers it has. The missing ones go on the lines after
 * the last marker that ends a line, so a body stamped before the project
 * marker keeps its markers together, else on top.
 */
export function withOwnerMarkers(
  body: string,
  session: string,
  role: string,
  project: string,
) {
  let next = body;
  const missing: string[] = [];
  const kinds = [
    ['session', session],
    ['role', role],
    ['project', project],
  ] as const;
  for (const [kind, value] of kinds) {
    const marker = ownerMarker(kind, value);
    const existing = matchOwnerMarker(kind, next);
    if (existing) next = next.replace(existing[0], () => marker);
    else missing.push(marker);
  }
  if (!missing.length) return next;
  let after = -1;
  for (const [kind] of kinds) {
    const found = matchOwnerMarker(kind, next);
    const end = found ? found.index + found[0].length : -1;
    if (found && /^\r?\n/.test(next.slice(end)) && end > after) after = end;
  }
  if (after === -1) return `${missing.join('\n')}\n\n${next}`;
  const newline = next.startsWith('\r\n', after) ? '\r\n' : '\n';
  return (
    next.slice(0, after) +
    missing.map((marker) => newline + marker).join('') +
    next.slice(after)
  );
}

/** A body with its project marker, put on top when it has none. */
export function withProjectMarker(body: string, project: string): string {
  const marker = ownerMarker('project', project);
  const existing = matchOwnerMarker('project', body);
  if (existing) return body.replace(existing[0], () => marker);
  return body.trim() ? `${marker}\n\n${body}` : marker;
}

/**
 * Remove the factory owner session and role markers while preserving the rest
 * of the body. The project marker stays: the pull request is still that
 * project's, for the successor that adopts it (issue 342).
 */
export function withoutOwnerMarkers(body: string): string {
  let next = body;
  const startedWithMarker =
    matchOwnerMarker('session', body.trimStart())?.index === 0 ||
    matchOwnerMarker('role', body.trimStart())?.index === 0;
  const endedWithMarker = new RegExp(
    String.raw`<!--\s*(?:${OWNER_MARKER_NAMES.session}|${OWNER_MARKER_NAMES.role})\s*:[^>]+-->\s*$`,
  ).test(body);
  for (const kind of ['session', 'role'] as const) {
    const match = matchOwnerMarker(kind, next);
    if (!match || match.index === undefined) continue;
    const start = match.index;
    const end = start + match[0].length;
    const lineStart = next.lastIndexOf('\n', start - 1) + 1;
    const nl = next.indexOf('\n', end);
    const lineEnd = nl === -1 ? next.length : nl;
    const before = next.slice(lineStart, start);
    const afterRaw = next.slice(end, lineEnd);
    const cr = afterRaw.endsWith('\r') ? '\r' : '';
    const after = cr ? afterRaw.slice(0, -1) : afterRaw;
    if (!before.trim() && !after.trim()) {
      const dropEnd = nl === -1 ? next.length : nl + 1;
      next = next.slice(0, lineStart) + next.slice(dropEnd);
    } else {
      const joined =
        before.endsWith(' ') && after.startsWith(' ')
          ? before + after.slice(1)
          : (before + after).trim();
      next = next.slice(0, lineStart) + joined + cr + next.slice(lineEnd);
    }
  }
  if (next !== body) {
    if (startedWithMarker) next = next.replace(/^(?:[ \t]*\r?\n)+/, '');
    if (endedWithMarker)
      next = next.replace(
        /(?:\r?\n[ \t]*)+$/,
        body.endsWith('\r\n') ? '\r\n' : body.endsWith('\n') ? '\n' : '',
      );
    if (!next.trim()) next = '';
  }
  return next;
}

export interface OwnerSession {
  id: string;
  status: string;
  archivedAt: string | null;
  labels?: Record<string, string>;
}

/**
 * How long a session listing may take. The full one includes every archived
 * session, so it grows with the installation's history: about 7,400 sessions
 * (5 MB) took 5.5 s under load, past an earlier 5 s limit, and every owner check
 * then read as "no live session". The live one gets the same limit, so a slow
 * daemon does not fail a check the archive read would have passed.
 */
export const OWNER_SESSIONS_TIMEOUT_MS = 30_000;

/**
 * The sessions an owner check reads, each listing read at most once (a failed
 * read is not retried). A listing that cannot be read or holds an unreadable
 * or repeated entry reads as `null`, and every check fails closed on it.
 */
export interface OwnerSessions {
  /** Every unarchived session, from the listing that stays small. */
  live(): readonly OwnerSession[] | null;
  /**
   * Every session, archived ones included. It grows with the installation's
   * history, so read it only when the live listing cannot settle a check.
   */
  all(): readonly OwnerSession[] | null;
  /**
   * The session with this id: from the live listing, else from the full one,
   * which tells an archived session from an id Paseo never had (`undefined`).
   */
  find(id: string): OwnerSession | undefined | null;
}

function readSessions(
  run: Runner,
  runtime: AgentRuntime | undefined,
  includeArchived: boolean,
): OwnerSession[] | null {
  let parsed: OwnerSession[];
  try {
    parsed = runtimeFor(run, { runtime }).list({
      global: true,
      ...(includeArchived ? { includeArchived } : {}),
      timeoutMs: OWNER_SESSIONS_TIMEOUT_MS,
    }) as OwnerSession[];
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (session) =>
        typeof session?.id === 'string' &&
        UUID.test(session.id) &&
        typeof session.status === 'string' &&
        (session.archivedAt === null || typeof session.archivedAt === 'string'),
    ) ||
    new Set(parsed.map(({ id }) => id)).size !== parsed.length
  )
    return null;
  return parsed;
}

/**
 * Owner checks read live sessions first (issue 140): a live owner, the common
 * case, is settled without the archive, and only an id the live listing lacks
 * needs the full one to tell an archived owner from an unfamiliar id.
 */
export function ownerSessions(
  run: Runner,
  runtime?: AgentRuntime,
): OwnerSessions {
  let live: OwnerSession[] | null | undefined;
  let all: OwnerSession[] | null | undefined;
  const sessions: OwnerSessions = {
    live: () =>
      live === undefined ? (live = readSessions(run, runtime, false)) : live,
    all: () =>
      all === undefined ? (all = readSessions(run, runtime, true)) : all,
    find: (id) => {
      if (!all) {
        const listed = sessions.live();
        if (!listed) return null;
        const found = listed.find((session) => session.id === id);
        if (found) return found;
      }
      const every = sessions.all();
      return every && every.find((session) => session.id === id);
    },
  };
  return sessions;
}

export interface OwnerPull {
  draft?: boolean;
  number: number;
  state: string;
  body: string | null;
  updated_at?: string;
  labels?: { name: string }[];
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base?: { ref?: string };
}

export function readOwnerPull(run: Runner, path: string): OwnerPull | null {
  try {
    const reply = run('gh', ['api', path], { timeoutMs: 5_000 });
    return reply.code === 0 ? JSON.parse(reply.stdout) : null;
  } catch {
    return null;
  }
}

export function writeOwnerBody(run: Runner, path: string, body: string) {
  const reply = run('gh', ['api', '--method', 'PATCH', path, '--input', '-'], {
    timeoutMs: 10_000,
    input: JSON.stringify({ body }),
  });
  if (reply.code === 0) {
    try {
      const updated: OwnerPull = JSON.parse(reply.stdout);
      if (updated?.body === body) return updated;
    } catch {
      // A write may have succeeded before the reply was lost.
    }
  }
  return readOwnerPull(run, path);
}
