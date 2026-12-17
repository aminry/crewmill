/**
 * Who may read the dashboard (`factory/dashboard/security-access-model.md`,
 * the Medium finding, as G6 approved it).
 *
 * The server listens on two loopback ports and never on another interface:
 *
 * - the **local** port is for this Mac. Every process here can read
 *   `state.json` already, so reads are open; the `Host` check only stops a web
 *   page from reaching the port through DNS rebinding.
 * - the **tailnet** port is the one `tailscale serve` publishes, and nothing
 *   else should. Serve replaces any `Tailscale-User-*` header a client sends
 *   with the signed-in user's, so a request is read only when that login is
 *   the owner's (and port 8445 is also limited to the owner's devices by a
 *   tailnet ACL). With no owner configured, it refuses everything.
 *
 * Nothing here authenticates an answer: phase 1 has no answer path, and
 * phase 2's answers need the owner's passkey, wherever they come from.
 */
import type { IncomingHttpHeaders } from 'node:http';

export type Listener = 'local' | 'tailnet';

export interface AccessConfig {
  /** The owner's tailnet login (an email address), for the tailnet port. */
  ownerLogin?: string;
  /** The Mac's tailnet name, e.g. `mac.example.ts.net`, for the Host check. */
  tailnetHost?: string;
  localPort: number;
}

export type Decision =
  { ok: true } | { ok: false; status: number; reason: string };

const first = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

/** `Host` without its port, lower-cased. */
function hostName(host: string) {
  const text = host.trim().toLowerCase();
  if (text.startsWith('[')) return text.slice(0, text.indexOf(']') + 1);
  return text.replace(/:\d+$/, '');
}

export function canRead(
  listener: Listener,
  headers: IncomingHttpHeaders,
  config: AccessConfig,
): Decision {
  const host = first(headers.host) ?? '';
  if (listener === 'local') {
    const allowed = [
      `127.0.0.1:${config.localPort}`,
      `localhost:${config.localPort}`,
      `[::1]:${config.localPort}`,
    ];
    if (!allowed.includes(host.trim().toLowerCase()))
      return {
        ok: false,
        status: 421,
        reason: 'This port serves this Mac only.',
      };
    return { ok: true };
  }
  const owner = config.ownerLogin?.trim().toLowerCase();
  if (!owner)
    return {
      ok: false,
      status: 403,
      reason: 'No owner login is configured for tailnet reads.',
    };
  const name = hostName(host);
  const hostOk = config.tailnetHost
    ? name === config.tailnetHost.trim().toLowerCase()
    : name.endsWith('.ts.net');
  if (!hostOk)
    return {
      ok: false,
      status: 421,
      reason: 'Open the dashboard through its tailnet address.',
    };
  const login = first(headers['tailscale-user-login'])?.trim().toLowerCase();
  if (login !== owner)
    return {
      ok: false,
      status: 403,
      reason: 'This dashboard is the owner’s only.',
    };
  return { ok: true };
}
