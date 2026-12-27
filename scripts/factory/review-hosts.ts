import {
  hostOf,
  LOCAL_HOST,
  type AgentRuntime,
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

export interface ReviewDestination {
  slot: { name: string; free: number };
  scratch?: string;
}

/** One dispatch pass. Reserve a slot as soon as a launch may have reached the runtime. */
export function reviewHosts(
  runtime: AgentRuntime,
  sessions: readonly Pick<RuntimeSession, 'status' | 'host'>[],
  home: string,
  now: Date,
) {
  if (runtime.kind !== 'standalone') return;
  const settings = readInstallationSettings(home);
  const { hosts } = settings;
  if (!hosts.length) return;
  const slots = hostSlots(home, sessions, settings);
  const providers = currentProviders(runtime, home, now);
  const eligible = hosts.filter((host) => host.roles.includes('review'));
  const unavailable = new Set<string>();
  function choose(provider: string) {
    return slots
      .filter(
        (slot) =>
          slot.free > 0 &&
          !unavailable.has(slot.name) &&
          (slot.name === LOCAL_HOST
            ? !cannotStart(providers, { provider })
            : eligible.some(
                (h) => h.name === slot.name && h.providers.includes(provider),
              )),
      )
      .sort((a, b) => b.free - a.free)[0];
  }
  return {
    supports: ({ provider }: { provider: string }) =>
      !cannotStart(providers, { provider }) ||
      eligible.some((host) => host.providers.includes(provider)),
    accepts: (entry: { provider: string }) => !!choose(entry.provider),
    place(provider: string): ReviewDestination | undefined {
      for (let slot = choose(provider); slot; slot = choose(provider)) {
        if (slot.name === LOCAL_HOST) return { slot };
        try {
          const scratch = runtime.paths?.(slot.name).scratch;
          if (scratch) return { slot, scratch };
        } catch {
          // Try the next eligible host. A failed hello reserves no review attempt.
        }
        unavailable.add(slot.name);
      }
      return undefined;
    },
  };
}
