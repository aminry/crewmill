import {
  enabledProjects,
  installationRoot,
  readRegistry,
} from '../../projects.ts';
import { DEFAULT_PORT, readSettings } from '../../dashboard-probe.ts';
/**
 * Where the dashboard reads from and how it listens. The data paths are
 * Platform's (step1-design.md section 1); the owner's settings live outside
 * git in the configured dashboard path:
 *
 *   {
 *     "owner_login": "the owner's tailnet login",
 *     "tailnet_host": "the Mac's name on the tailnet, e.g. mac.example.ts.net",
 *     "port": 8796,
 *     "tailnet_port": 8791,
 *     "time_zone": "America/Los_Angeles"
 *   }
 *
 * Every key is optional. Without `owner_login` the tailnet port refuses every
 * request, so a fresh install exposes nothing.
 */
import { FACTORY_PATHS } from '../../project.ts';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_TIME_ZONE } from './format.ts';
import { parseHttpsOrigin } from '../../passkey.ts';

export interface DashboardConfig {
  dataDir: string;
  statePath: string;
  logPath: string;
  configPath: string;
  /** The VAPID key pair for phone alerts (outside git, mode 600). */
  pushKeysPath: string;
  /** Devices with alerts on, and the asks already announced. */
  pushStatePath: string;
  ownerLogin?: string;
  tailnetHost?: string;
  /** Configured HTTPS origin on the tailnet (never derived from request Host/Origin). */
  tailnetOrigin?: string;
  port: number;
  tailnetPort: number;
  tailnetHttpsPort: number;
  timeZone: string;
}

export { DEFAULT_PORT };
export const DEFAULT_TAILNET_PORT = 8791;
export const DEFAULT_TAILNET_HTTPS_PORT = 8445;

function port(value: unknown, fallback: number, name: string) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new Error(
      `${name} must be a port number, not ${JSON.stringify(value)}`,
    );
  return n;
}

function timeZone(value: unknown) {
  if (value === undefined) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: String(value) });
  } catch {
    throw new Error(`time_zone ${JSON.stringify(value)} is not a time zone`);
  }
  return String(value);
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): DashboardConfig {
  const dataDir = env.FACTORY_DATA ?? join(home, FACTORY_PATHS.home);
  const configPath =
    env.FACTORY_DASHBOARD_CONFIG ?? join(home, FACTORY_PATHS.dashboardConfig);
  const file = readSettings(configPath);
  const text = (value: unknown) =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const tailnetHost = text(file.tailnet_host);
  const tailnetHttpsPort = port(
    file.tailnet_https_port,
    DEFAULT_TAILNET_HTTPS_PORT,
    'tailnet_https_port',
  );
  const explicitOrigin = text(file.tailnet_origin);
  let tailnetOrigin: string | undefined;
  if (explicitOrigin) {
    const parsed = parseHttpsOrigin(explicitOrigin);
    if (!parsed)
      throw new Error(
        `tailnet_origin must be an https origin without path, not ${JSON.stringify(explicitOrigin)}`,
      );
    if (tailnetHost && parsed.hostname !== tailnetHost.toLowerCase())
      throw new Error('tailnet_origin host must match tailnet_host');
    tailnetOrigin = parsed.origin;
  } else if (tailnetHost) {
    const derived =
      tailnetHttpsPort === 443
        ? `https://${tailnetHost.toLowerCase()}`
        : `https://${tailnetHost.toLowerCase()}:${tailnetHttpsPort}`;
    const parsed = parseHttpsOrigin(derived);
    if (!parsed)
      throw new Error(
        `tailnet_host ${JSON.stringify(tailnetHost)} is not a valid hostname`,
      );
    tailnetOrigin = parsed.origin;
  }
  const config: DashboardConfig = {
    dataDir,
    statePath: join(dataDir, 'state.json'),
    logPath: join(dataDir, 'events.jsonl'),
    configPath,
    pushKeysPath: join(dirname(configPath), 'push-keys.json'),
    pushStatePath: join(dataDir, 'push-state.json'),
    ownerLogin: text(file.owner_login),
    tailnetHost,
    tailnetOrigin,
    port: port(env.FACTORY_DASHBOARD_PORT ?? file.port, DEFAULT_PORT, 'port'),
    tailnetPort: port(file.tailnet_port, DEFAULT_TAILNET_PORT, 'tailnet_port'),
    tailnetHttpsPort,
    timeZone: timeZone(file.time_zone),
  };
  if (config.port === config.tailnetPort)
    throw new Error('port and tailnet_port must differ');
  return config;
}

/** A notice must never block its command when settings are unavailable. */
export function ownerDashboardUrl(
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME || homedir(),
  repo?: string,
  slug?: string,
) {
  try {
    const { tailnetOrigin } = loadConfig(env, home);
    if (!tailnetOrigin) return undefined;
    const registry = readRegistry(installationRoot({ ...env, HOME: home }));
    const enabled = registry ? enabledProjects(registry) : [];
    const selected = repo
      ? enabled.find((p) => p.repo.toLowerCase() === repo.toLowerCase())
      : enabled.find((p) => p.id === env.FACTORY_PROJECT_ID);
    if (registry && !selected && (repo || env.FACTORY_PROJECT_ID))
      return undefined;
    const page = new URL('/', tailnetOrigin);
    if (selected) page.searchParams.set('project', selected.id);
    if (slug) page.hash = 'ask-' + encodeURIComponent(slug);
    return page.href;
  } catch {
    return undefined;
  }
}
