// Who may run a lead-only command: the owner's shell or the roster's current
// lead session, on either runtime. A session is named by `callerSessionId`
// (Paseo's `PASEO_AGENT_ID` or the standalone runtime's `CREWMILL_SESSION_ID`),
// so a standalone lead passes as a Paseo one does, and a standalone session is
// never taken for the owner's shell. Every session runs as the same GitHub
// account, so this keeps a session's request to the lead's decision; it is no
// security boundary.
import { callerSessionId } from './runtime/runtime.ts';

/**
 * Whether the caller is the roster's current lead session: a session that
 * names the lead role and whose ID is the roster's lead.
 */
export function isCurrentLeadSession(
  env: NodeJS.ProcessEnv,
  lead: string | undefined,
): boolean {
  const session = callerSessionId(env);
  return Boolean(
    session && lead && env.FACTORY_AGENT_ROLE === 'lead' && session === lead,
  );
}

/**
 * Whether the caller is the owner's shell (no session identity and no role,
 * on either runtime) or the roster's current lead session. `lead` reads the
 * roster's lead and runs only for a session.
 */
export function leadOrOwner(
  env: NodeJS.ProcessEnv,
  lead: () => string | undefined,
): boolean {
  return callerSessionId(env)
    ? isCurrentLeadSession(env, lead())
    : !env.FACTORY_AGENT_ROLE;
}
