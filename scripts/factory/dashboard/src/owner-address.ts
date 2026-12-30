// This is also used by installations list, which must start before the
// first product checkout exists. Never import project.ts in this graph.
import {
  enabledProjects,
  installationRoot,
  readRegistry,
} from '../../projects.ts';
import { readSettings } from '../../dashboard-probe.ts';
import { parseHttpsOrigin } from '../../passkey.ts';

export const DEFAULT_TAILNET_HTTPS_PORT = 8445;

export function port(value: unknown, fallback: number, name: string) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new Error(
      `${name} must be a port number, not ${JSON.stringify(value)}`,
    );
  return n;
}

export function settingsOrigin(file: Record<string, unknown>) {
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
  return {
    ownerLogin: text(file.owner_login),
    tailnetHost,
    tailnetOrigin,
    tailnetHttpsPort,
  };
}

export function configuredDashboardUrl(
  tailnetOrigin: string,
  env: NodeJS.ProcessEnv,
  repo?: string,
  slug?: string,
) {
  const registry = readRegistry(installationRoot(env));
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
}

export function installationDashboardUrl(
  configPath: string,
  home: string,
  project?: string,
) {
  try {
    const { tailnetOrigin } = settingsOrigin(readSettings(configPath));
    if (!tailnetOrigin) return undefined;
    return configuredDashboardUrl(tailnetOrigin, {
      FACTORY_INSTALLATION_HOME: home,
      FACTORY_PROJECT_ID: project,
    });
  } catch {
    return undefined;
  }
}
