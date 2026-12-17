import {
  matchOwnerMarker,
  ownerMarker,
  OWNER_MARKER_NAMES,
} from './project.ts';
import { UUID } from './review-request.ts';
import type { Runner } from './runner.ts';

const markerPrefix = (kind: keyof typeof OWNER_MARKER_NAMES) =>
  new RegExp(String.raw`<!--\s*${OWNER_MARKER_NAMES[kind]}\s*:`, 'gi');
const sessionPrefix = markerPrefix('session');
const rolePrefix = markerPrefix('role');

/** Reject extra or malformed marker comments before adopting or stamping a body. */
export function readOwnerMarkers(body: string) {
  const owner = matchOwnerMarker('session', body)?.[1];
  const role = matchOwnerMarker('role', body)?.[1];
  const malformed =
    (owner !== undefined && !UUID.test(owner)) ||
    [...body.matchAll(sessionPrefix)].length !== Number(Boolean(owner)) ||
    [...body.matchAll(rolePrefix)].length !== Number(Boolean(role));
  return { owner, role, malformed };
}

export function withOwnerMarkers(body: string, session: string, role: string) {
  let next = body;
  const missing: string[] = [];
  const sessionMarker = ownerMarker('session', session);
  const existingSession = matchOwnerMarker('session', next);
  if (existingSession) next = next.replace(existingSession[0], sessionMarker);
  else missing.push(sessionMarker);
  const roleMarker = ownerMarker('role', role);
  const existingRole = matchOwnerMarker('role', next);
  if (existingRole) next = next.replace(existingRole[0], roleMarker);
  else missing.push(roleMarker);
  return missing.length ? `${missing.join('\n')}\n\n${next}` : next;
}

interface Session {
  id: string;
  status: string;
  archivedAt: string | null;
  labels?: Record<string, string>;
}

/** Include archived sessions so an unfamiliar UUID can be distinguished from an archived one. */
export function ownerSessions(run: Runner): Session[] | null {
  const answer = run('paseo', ['ls', '--global', '--all', '--json'], {
    timeoutMs: 5_000,
  });
  if (answer.code !== 0) return null;
  let parsed: Session[];
  try {
    parsed = JSON.parse(answer.stdout);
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

export interface OwnerPull {
  number: number;
  state: string;
  body: string | null;
  labels?: { name: string }[];
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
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
