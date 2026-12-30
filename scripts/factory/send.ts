// `crewmill send <role> "<message>"`: a message to a role, not to an agent ID.
// The release manager is retired (lead, 2026-12-04): its names are refused.
//
// The ID comes from the private factory roster and is checked against `paseo ls`
// right before the send. An archived session (not listed) is refused with a
// plain error: a message to a retired session revives it (a revived old release
// manager could land trains, G6), and nobody should need to know an
// ID. A session listed as closed is only unloaded, and Paseo reloads it on a
// prompt, so it gets the message (lead, 2026-12-02) once no other session of its
// role is awake and `paseo inspect` shows it unarchived. The watch job shares
// the check to wake an unloaded lead or defer a builder notice.
import { isCurrentLeadSession, leadOrOwner } from './lead-check.ts';
import { recordLeadMessage, sentKind } from './lead-messages.ts';
import { factoryPaths } from './log.ts';
import {
  BUILDER_SEATS,
  matchOwnerMarker,
  PROJECT,
  ROLE_LABEL,
  ROLE_NAMES,
} from './project.ts';
export { ROLE_LABEL, ROLE_NAMES };
import type { Role, Roster } from './product.ts';
import {
  callerSessionId,
  InstallationSettingsError,
  RuntimeError,
  runtimeFor,
  type AgentRuntime,
  type SessionDetail,
} from './runtime/index.ts';
import type { Runner } from './runner.ts';
import { isRetiredRole } from './schema.ts';

/** One spelling reaches the same roster key from any CLI alias. */
export function commandRole(name: string): Role | undefined {
  if (Object.hasOwn(ROLE_NAMES, name.toLowerCase()))
    return ROLE_NAMES[name.toLowerCase()];
  if (Object.hasOwn(ROLE_LABEL, name)) return name as Role;
}

/** The roles whose pull requests' lines are sent to them: builders, never a reviewer or the lead. */
export const BUILDER_ROLES: ReadonlySet<Role> = new Set<Role>([
  ...BUILDER_SEATS.map((seat) => seat.key),
]);

/** The role a pull request body names as its owner: `<!-- factory-owner-role: platform -->`. */
export const ownerRoleOf = (body: string) =>
  matchOwnerMarker('role', body)?.[1] ?? null;

/** `--behavior queue` needs an agent sender; from outside one, `steer` joins the running turn. */
export function sendBehavior(env: NodeJS.ProcessEnv): 'queue' | 'steer' {
  return callerSessionId(env) ? 'queue' : 'steer';
}

interface Listed {
  id?: unknown;
  status?: unknown;
  lastUserMessageAt?: unknown;
  labels?: Record<string, unknown>;
}

/**
 * How long a running turn has run, as the listing shows it: the time since the
 * session's last prompt started it. Null when the listing has no usable time.
 */
export function turnAge(agent: Listed, nowMs: number): string | null {
  if (typeof agent.lastUserMessageAt !== 'string') return null;
  const started = Date.parse(agent.lastUserMessageAt);
  if (!Number.isFinite(started)) return null;
  const minutes = Math.floor(Math.max(0, nowMs - started) / 60_000);
  if (minutes < 1) return 'under 1 minute';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * What the sender is told about a message just handed to paseo: a
 * message to a running session does not reach it at once unless it interrupts,
 * and a stop order that waits behind a long turn arrives after the work it
 * meant to stop. An idle or unloaded session starts a turn on the message.
 */
export function deliveryLine(
  name: string,
  id: string,
  behavior: 'queue' | 'steer' | 'interrupt',
  agent: Listed | undefined,
  nowMs: number,
  canInterrupt = true,
): string {
  const who = `${name} (${id.slice(0, 8)})`;
  if (agent?.status !== 'running') {
    const woke = agent?.status === 'closed' ? ' (it was unloaded)' : '';
    return `sent to ${who}: delivered now, the session was not in a turn${woke}`;
  }
  const age = turnAge(agent, nowMs);
  const running = age
    ? `its turn has run ${age} since its last prompt`
    : 'it is in a turn';
  if (behavior === 'interrupt')
    return `interrupted ${who}: ${running}; the message replaces that turn, so check it reached the session's log`;
  // The desk is never interrupted, so its sender is not pointed at the flag.
  const stop = canInterrupt
    ? ' (crewmill send --interrupt stops the turn, for a stop order)'
    : '';
  if (behavior === 'steer')
    return `sent to ${who}: ${running}; the message joins the running turn if its provider can steer, and else waits until the turn ends${stop}`;
  return `queued for ${who}: ${running}; it reads the message only when the turn ends${stop}`;
}

/**
 * Why `id` may not receive a message as `role`, or null: it must be listed by
 * `paseo ls` (archived sessions are left out) and carry the team and role label
 * of the role (a lead may omit its role label, and a standalone legacy lead
 * may omit its team label). A session listed as
 * closed (unloaded) is refused unless the caller gives `unloaded`; even then it
 * is refused beside an awake session of its role (a gate role's roster row moves
 * only by hand, so it can still name the old session after a recycle,
 * G6), and else `unloaded` says why it may not be reloaded, or null.
 */
export function recipientProblem(
  agents: unknown,
  id: string,
  role: Role,
  unloaded?: (id: string) => string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return checkRecipient(agents, id, role, unloaded, env)?.problem ?? null;
}

function checkRecipient(
  agents: unknown,
  id: string,
  role: Role,
  unloaded: ((id: string) => string | null) | undefined,
  env: NodeJS.ProcessEnv,
): { problem: string; unavailable?: boolean } | null {
  if (!Array.isArray(agents))
    return { problem: "the agent runtime's session list could not be read" };
  const agent = (agents as Listed[]).find((one) => one?.id === id);
  if (!agent)
    return {
      problem: `${id.slice(0, 8)} is not listed by the agent runtime (archived, or the roster lags a recycle)`,
      unavailable: true,
    };
  const label = ROLE_LABEL[role];
  if (
    label !== undefined &&
    (agent.labels?.team !== PROJECT.team || agent.labels?.role !== label)
  )
    return {
      problem: `${id.slice(0, 8)} does not carry the ${PROJECT.team} team and ${label} role label`,
    };
  if (role === 'lead') {
    const team = agent.labels?.team;
    const deskRole = agent.labels?.role;
    if (
      (team !== PROJECT.team &&
        (team !== undefined || env.FACTORY_PROJECT_ID)) ||
      (deskRole !== undefined && deskRole !== 'lead')
    )
      return {
        problem: `${id.slice(0, 8)} is not a lead session of the ${PROJECT.team} team`,
      };
  }
  if (agent.status !== 'closed') return null;
  const awake = (agents as Listed[]).find(
    (one) =>
      one?.status !== 'closed' &&
      one?.labels?.team === PROJECT.team &&
      one.labels.role === (label ?? 'lead'),
  );
  if (awake)
    return {
      problem: `${id.slice(0, 8)} is closed and the roster lags a recycle: ${String(awake.id).slice(0, 8)} is awake`,
    };
  if (!unloaded)
    return {
      problem: `${id.slice(0, 8)} is closed: a message would revive it`,
      unavailable: true,
    };
  const problem = unloaded(id);
  return problem ? { problem } : null;
}

/**
 * Why a message may not reload the unloaded session `id`, or null: `paseo
 * inspect` must answer for that session and show it unarchived. The listing
 * already leaves archived sessions out; this is the second look before a
 * message wakes a session, and any doubt refuses.
 */
export function reloadProblem(
  run: Runner,
  id: string,
  runtime?: AgentRuntime,
): string | null {
  let body: SessionDetail | null = null;
  let kind = runtime?.kind ?? 'paseo';
  try {
    const resolved = runtimeFor(run, { runtime });
    kind = resolved.kind;
    body = resolved.inspect(id);
  } catch {
    // Unreadable or failed: refused below.
  }
  if (body?.id !== id || typeof body.archived !== 'boolean')
    return `${id.slice(0, 8)} is unloaded, and ${kind} inspect could not show whether it is archived`;
  if (body.archived)
    return `${id.slice(0, 8)} is archived: a message would revive it`;
  return null;
}

export interface SendDeps {
  run: Runner;
  runtime?: AgentRuntime;
  roster: Roster | null;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  /** Add current owner decisions to a notice to the roster's desk. */
  deskContext?: (id: string) => string;
  /** A check-in can skip unloaded sessions and leave their wake rules unchanged. */
  skipUnloaded?: boolean;
  /**
   * An urgent message (a stop order) replaces the session's running turn
   * instead of waiting for it. Never to the desk.
   */
  interrupt?: boolean;
  /**
   * The recipient's running turn may be waiting for this message (a review
   * verdict), so it joins that turn from an agent sender too:
   * `queue` would hold it until the turn ends.
   */
  joinTurn?: boolean;
  /** The clock for the turn age in the delivery line; defaults to Date.now. */
  now?: () => number;
  /** The factory home whose lead-message ledger counts a message to the lead; the environment's home when absent. */
  ledgerRoot?: string;
}

/**
 * Desk notices name the project when the installation has a project registry.
 */
export function deskTag(role: string, env: NodeJS.ProcessEnv): string {
  const project = env.FACTORY_PROJECT_ID;
  return role === 'lead' && project ? `[${project}] ` : '';
}

/**
 * Count a message delivered to the lead in the ledger of the factory home
 * this process runs for (lead-messages.ts). Counting never stops a message:
 * a home that cannot be named (a test's thin environment) counts nothing.
 */
function countLeadMessage(deps: SendDeps, message: string) {
  let root: string;
  try {
    root = deps.ledgerRoot ?? factoryPaths(deps.env).root;
  } catch {
    return;
  }
  recordLeadMessage(
    root,
    'send',
    [sentKind(message)],
    new Date((deps.now ?? Date.now)()),
    deps.out,
  );
}

/** 0 sent, 1 refused or failed, 2 a usage error. */
export function sendToRole(
  deps: SendDeps,
  name: string,
  message: string,
  askerPrefix?: string,
): { code: number; error?: string; unavailable?: boolean } {
  const fail = (code: number, error: string, unavailable = false) => {
    deps.out(`crewmill send: ${error}`);
    return { code, error, ...(unavailable ? { unavailable: true } : {}) };
  };
  // The retired release manager's names stay in ROLE_NAMES so that they are
  // answered as retired, not as unknown.
  const known = Object.keys(ROLE_NAMES)
    .filter((one) => ROLE_NAMES[one] !== 'releaseManager')
    .join(', ');
  // A command-line name, or the role's own id: the fold and the collectors
  // hold ids (backendB), and a notice to one must arrive too.
  const lower = name.toLowerCase();
  const retired = lower === 'citests' ? 'ci-tests' : lower;
  if (isRetiredRole(retired)) return fail(2, `role "${retired}" is retired`);
  const role = commandRole(name);
  if (!role)
    return fail(2, `unknown role "${name.slice(0, 40)}"; roles are ${known}`);
  if (role === 'releaseManager')
    return fail(1, 'the RM is retired, send to lead');
  if (message.trim() === '') return fail(2, 'the message is empty');
  if (message.startsWith('-'))
    return fail(
      2,
      'the message may not start with "-" (a runtime command line would read a flag)',
    );
  if (!deps.roster)
    return fail(
      1,
      'the factory-home roster cannot be read: run crewmill roster',
    );
  // The desk is the owner's line: a builder or job that replaces its turn could
  // drop a decision it is in the middle of.
  if (deps.interrupt && role === 'lead')
    return fail(
      1,
      'the lead is never interrupted: send it without --interrupt',
    );
  // Replacing another seat's turn drops its work in progress: only the owner
  // shell or the roster's current lead session may order it, as for
  // `crewmill seat` (G6 on #195). Both checks come before anything is asked of paseo.
  const { lead } = deps.roster;
  if (deps.interrupt && !leadOrOwner(deps.env, () => lead))
    return fail(
      1,
      '--interrupt is for the owner shell or the current lead session',
    );
  const named = deps.roster[role];
  if (!named && !askerPrefix)
    return fail(1, `the factory roster has no ${name} in its roster`, true);
  let runtime: AgentRuntime;
  try {
    runtime = runtimeFor(deps.run, {
      runtime: deps.runtime,
      env: deps.env,
    });
  } catch (error) {
    // A runtime that cannot be made (an installation settings file that does
    // not read) is a refusal, not a crash: a verdict that was posted still
    // says its notice did not go.
    if (
      !(error instanceof RuntimeError) &&
      !(error instanceof InstallationSettingsError)
    )
      throw error;
    return fail(1, `not sent to ${name}: ${error.message}`);
  }
  let agents: unknown = null;
  try {
    agents = runtime.list();
  } catch {
    // Unreadable or failed: refused below.
  }
  // A decision belongs to the session that asked. A later task in that role
  // must never receive the answer or note.
  let id = named;
  if (askerPrefix) {
    const matches = Array.isArray(agents)
      ? (agents as Listed[]).filter(
          (one) =>
            typeof one?.id === 'string' &&
            /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(one.id) &&
            one.id.startsWith(askerPrefix),
        )
      : [];
    if (!/^[0-9a-f]{8}$/.test(askerPrefix) || matches.length !== 1)
      return fail(1, 'the asking session is not uniquely listed');
    id = matches[0]!.id as string;
  }
  if (!id)
    return fail(1, `the factory roster has no ${name} in its roster`, true);
  const refusal = checkRecipient(
    agents,
    id,
    role,
    deps.skipUnloaded
      ? undefined
      : (unloaded) => reloadProblem(deps.run, unloaded, runtime),
    deps.env,
  );
  if (refusal)
    return fail(
      1,
      `not sent to ${name}: ${refusal.problem}`,
      refusal.unavailable,
    );
  const context =
    role === 'lead' && id === named ? (deps.deskContext?.(id) ?? '') : '';
  // A verified current lead session's message to a builder (including a second
  // seat) joins the running turn by default so it reaches a builder waiting
  // inside its turn; `--interrupt` stays for stop orders, and every other
  // agent-to-agent send (including messages to the lead) keeps queued delivery.
  const leadToBuilder =
    BUILDER_ROLES.has(role) && isCurrentLeadSession(deps.env, deps.roster.lead);
  const behavior = deps.interrupt
    ? 'interrupt'
    : deps.joinTurn || leadToBuilder
      ? 'steer'
      : sendBehavior(deps.env);
  const sent = runtime.send(
    id,
    deskTag(role, deps.env) + message + context,
    behavior,
  );
  if (!sent.delivered)
    return fail(
      1,
      `${runtime.kind} send to ${name} failed: ${askerPrefix || context ? 'decision notice was not delivered' : (sent.error ?? '').split('\n')[0]?.slice(0, 160) || 'no message'}`,
    );
  if (role === 'lead') countLeadMessage(deps, message);
  deps.out(
    deliveryLine(
      name,
      id,
      behavior,
      (agents as Listed[]).find((one) => one?.id === id),
      (deps.now ?? Date.now)(),
      role !== 'lead',
    ),
  );
  return { code: 0 };
}
