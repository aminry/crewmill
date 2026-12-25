// Which provider entries the installation's agent runtime can start
// (docs/plans/easy-setup-and-runtimes.md, section "The agent-runtime
// interface"): the recycle job reads the runtime's providers when it routes a
// start and keeps the reading in the installation home, so the router skips
// an entry the runtime cannot start and the status report and `crewmill
// capacity` say why.
//
// A reading that cannot be taken or is not fresh skips nothing: a start the
// runtime refuses still fails on its own, and an unknown answer must never
// hold every role back.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Entry } from './capacity.ts';
import {
  RUNTIME_KINDS,
  type AgentRuntime,
  type ProviderInfo,
  type RuntimeKind,
} from './runtime/index.ts';
import { writePrivate } from './seat-state.ts';

export const RUNTIME_PROVIDERS_FILE = 'runtime-providers.json';

/** How long a kept reading stands in when a fresh one cannot be taken (recycle runs every 10 minutes). */
export const PROVIDERS_FRESH_MS = 30 * 60_000;

/** One reading of the providers the runtime can start. */
export interface ProvidersReading {
  kind: RuntimeKind;
  observedAt: string;
  providers: ProviderInfo[];
}

const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;
const REASON = /^[^\p{Cc}\p{Cf}]{1,120}$/u;

const path = (root: string) => join(root, RUNTIME_PROVIDERS_FILE);

function validProvider(value: unknown): ProviderInfo | null {
  if (!value || typeof value !== 'object') return null;
  const { provider, available, reason } = value as Record<string, unknown>;
  if (typeof provider !== 'string' || !PROVIDER.test(provider)) return null;
  if (typeof available !== 'boolean') return null;
  if (
    reason !== undefined &&
    (typeof reason !== 'string' || !REASON.test(reason))
  )
    return null;
  return {
    provider,
    available,
    ...(typeof reason === 'string' ? { reason } : {}),
  };
}

/** The kept reading while it is fresh at `now`; an unreadable or malformed one reads as none. */
export function readProviders(
  root: string,
  now: Date,
): ProvidersReading | null {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(path(root), 'utf8'));
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { kind, observedAt, providers } = body as Record<string, unknown>;
  if (
    typeof kind !== 'string' ||
    !(RUNTIME_KINDS as readonly string[]).includes(kind) ||
    typeof observedAt !== 'string' ||
    !Number.isFinite(Date.parse(observedAt)) ||
    !Array.isArray(providers)
  )
    return null;
  const age = now.getTime() - Date.parse(observedAt);
  if (age < 0 || age > PROVIDERS_FRESH_MS) return null;
  const list = providers.map(validProvider);
  if (list.some((one) => one === null)) return null;
  return {
    kind: kind as RuntimeKind,
    observedAt,
    providers: list as ProviderInfo[],
  };
}

/**
 * Read the runtime's providers now, keeping the reading in `root` unless
 * `keep` is false (a dry run); when the runtime cannot answer, the kept fresh
 * reading, else null.
 */
export function currentProviders(
  runtime: AgentRuntime,
  root: string,
  now: Date,
  { keep = true }: { keep?: boolean } = {},
): ProvidersReading | null {
  let providers: ProviderInfo[];
  try {
    providers = runtime.providers();
  } catch {
    return readProviders(root, now);
  }
  const reading = {
    kind: runtime.kind,
    observedAt: now.toISOString(),
    providers: providers.flatMap((one) => validProvider(one) ?? []),
  };
  if (keep)
    try {
      writePrivate(path(root), `${JSON.stringify(reading, null, 2)}\n`);
    } catch {
      // The reading still routes this pass; the status report reads the last kept one.
    }
  return reading;
}

/**
 * Why the runtime cannot start an entry, or null when it can or the reading
 * does not tell (none, or one that lists no provider at all).
 */
export function cannotStart(
  reading: ProvidersReading | null | undefined,
  entry: Pick<Entry, 'provider'>,
): string | null {
  if (!reading || reading.providers.length === 0) return null;
  const found = reading.providers.find(
    (one) => one.provider === entry.provider,
  );
  if (!found)
    return `the ${reading.kind} runtime has no ${entry.provider} provider`;
  if (found.available) return null;
  return `the ${reading.kind} runtime cannot start ${entry.provider}${found.reason ? `: ${found.reason}` : ''}`;
}
