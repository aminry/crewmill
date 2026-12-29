import {
  hostOf,
  LOCAL_HOST,
  type AgentRuntime,
  type HostPaths,
  type RuntimeSession,
} from './runtime/index.ts';
import { readInstallationSettings } from './runtime/settings.ts';
import { readRolesFile } from './runtime/standalone/roles.ts';
import { cannotStart, currentProviders } from './runtime-providers.ts';

export function hostSlots(
  home: string,
  sessions: readonly Pick<RuntimeSession, 'status' | 'host'>[],
  { runtime, hosts } = readInstallationSettings(home),
) {
  if (runtime !== 'standalone') return [];
  let localLimit: number;
  try {
    localLimit = readRolesFile(home).maxTurns;
  } catch {
    // The supervisor starts no turns with an unreadable roles file.
    return [];
  }
  const running = new Map<string, number>();
  // The listing includes turns waiting in the inbox. Reserve those slots too.
  for (const session of sessions) {
    if (session.status !== 'running') continue;
    const name = hostOf(session);
    running.set(name, (running.get(name) ?? 0) + 1);
  }
  return [{ name: LOCAL_HOST, maxTurns: localLimit }, ...hosts].map(
    ({ name, maxTurns }) => {
      const used = running.get(name) ?? 0;
      return { name, maxTurns, used, free: Math.max(0, maxTurns - used) };
    },
  );
}

export interface SessionDestination {
  slot: { name: string; free: number };
  scratch?: string;
  paths?: HostPaths;
}

/** One dispatch pass. Reserve a slot as soon as a launch may have reached the runtime. */
export function sessionHosts(
  runtime: AgentRuntime,
  sessions: readonly Pick<RuntimeSession, 'status' | 'host'>[],
  home: string,
  now: Date,
  role: 'builder' | 'review' = 'review',
  preferred?: string,
  includeLocalOnly = false,
) {
  if (runtime.kind !== 'standalone') return;
  const settings = readInstallationSettings(home);
  const { hosts } = settings;
  if (!hosts.length && !includeLocalOnly) return;
  const slots = hostSlots(home, sessions, settings);
  const providers = currentProviders(runtime, home, now);
  const eligible = hosts.filter((host) => host.roles.includes(role));
  const unavailable = new Set<string>();
  const containers = new Set<string>();
  const offers = (host: (typeof eligible)[number], provider: string) =>
    host.providers.includes(provider) &&
    (provider === 'claude' || !containers.has(host.name));
  function choose(provider: string) {
    return slots
      .filter(
        (slot) =>
          (!preferred || slot.name === preferred) &&
          slot.free > 0 &&
          !unavailable.has(slot.name) &&
          (slot.name === LOCAL_HOST
            ? !cannotStart(providers, { provider })
            : eligible.some(
                (h) => h.name === slot.name && offers(h, provider),
              )),
      )
      .sort((a, b) => b.free - a.free)[0];
  }
  return {
    capacityKnown: slots.length > 0,
    supports: ({ provider }: { provider: string }) =>
      !cannotStart(providers, { provider }) ||
      eligible.some((host) => offers(host, provider)),
    accepts: (entry: { provider: string }) => !!choose(entry.provider),
    place(provider: string): SessionDestination | undefined {
      for (let slot = choose(provider); slot; slot = choose(provider)) {
        if (slot.name === LOCAL_HOST) return { slot };
        try {
          const paths = runtime.paths?.(slot.name);
          if (paths?.containers) {
            containers.add(slot.name);
            if (provider !== 'claude') continue;
          }
          if (paths?.scratch) return { slot, scratch: paths.scratch, paths };
        } catch {
          // Try the next eligible host. A failed hello reserves no launch attempt.
        }
        unavailable.add(slot.name);
      }
      return undefined;
    },
  };
}
