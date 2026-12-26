// The watch's probe of the agent runtime's daemon. A job's tick that finds the
// daemon not running ends with one line and exits 0 (factory-main.ts), so a
// daemon that is slow to come back after a host restart raises no job-failing
// incident: this probe tells the lead once it has stayed down past a limit.
//
// While the daemon is down a lead that runs on it cannot be told, so a long
// outage's line stays raised for a while after the daemon is back, with the
// minutes it was down, and is sent once the lead can take it.
import {
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  RUNTIME_KINDS,
  runtimeDaemonDown,
  type AgentRuntime,
  type RuntimeKind,
} from './runtime/index.ts';

export const RUNTIME_DOWN_KIND = 'runtime-down';
/** How long the daemon stays down before the lead is told. */
export const RUNTIME_DOWN_LIMIT_MIN = 15;
/** How long a long outage's line stays raised once the daemon is back. */
export const RUNTIME_BACK_KEPT_MIN = 30;
const MINUTE = 60_000;
const LIST_TIMEOUT_MS = 15_000;
const FILE = 'watch-runtime-down.json';

/**
 * Since when the probe has found the daemon not running, whether it was found
 * down past the limit, and when it was found back.
 */
interface Outage {
  runtime: RuntimeKind;
  since: string;
  long?: true;
  back?: string;
}

const time = (value: unknown): string | undefined =>
  typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? value
    : undefined;

function readOutage(file: string): Outage | undefined {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof body !== 'object' || body === null) return undefined;
  const { runtime, since, long, back } = body as Record<string, unknown>;
  const kind = RUNTIME_KINDS.find((one) => one === runtime);
  const from = time(since);
  if (!kind || !from) return undefined;
  const until = time(back);
  return {
    runtime: kind,
    since: from,
    ...(long === true ? { long } : {}),
    ...(until ? { back: until } : {}),
  };
}

function writeOutage(file: string, outage: Outage | undefined) {
  if (!outage) {
    rmSync(file, { force: true });
    return;
  }
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(outage)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}

export interface RuntimeDownDeps {
  runtime: AgentRuntime;
  now: Date;
  /** The project's watch state folder. */
  root: string;
  /** Whether this pass keeps what it found (the routed job's); a manual read only reads. */
  persist: boolean;
}

/**
 * The `runtime-down` line for the lead: `down <minutes>` once the daemon has
 * stayed down past the limit, then `back <minutes it was down>` for a while
 * after. `incomplete` when the listing failed for another reason, so the
 * notice keeps its send marks.
 */
export function runtimeDownWatch(deps: RuntimeDownDeps): {
  lines: string[];
  incomplete: boolean;
} {
  const file = join(deps.root, FILE);
  const prior = readOutage(file);
  const now = deps.now.getTime();
  const minutes = (from: string, to: number) =>
    Math.max(0, Math.floor((to - Date.parse(from)) / MINUTE));
  const line = (outage: Outage, state: 'down' | 'back', min: number) =>
    `INCIDENT ${RUNTIME_DOWN_KIND} runtime:${outage.runtime} ${state} ${min}`;
  const keep = (outage: Outage | undefined) => {
    if (deps.persist) writeOutage(file, outage);
  };
  try {
    deps.runtime.list({ timeoutMs: LIST_TIMEOUT_MS });
  } catch (error) {
    if (!runtimeDaemonDown(error)) return { lines: [], incomplete: true };
    // An outage after one that ended starts its own count.
    const outage: Outage =
      prior && !prior.back && prior.runtime === error.daemonDown.runtime
        ? prior
        : { runtime: error.daemonDown.runtime, since: deps.now.toISOString() };
    const down = minutes(outage.since, now);
    const long = down >= RUNTIME_DOWN_LIMIT_MIN;
    if (outage !== prior || (long && !outage.long))
      keep({ ...outage, ...(long ? { long } : {}) });
    return {
      lines: long ? [line(outage, 'down', down)] : [],
      incomplete: false,
    };
  }
  if (!prior) return { lines: [], incomplete: false };
  // Only an outage seen down past the limit is told, with the minutes from
  // its first tick down to its first tick back.
  const back = prior.back ? Date.parse(prior.back) : now;
  if (!prior.long || now - back >= RUNTIME_BACK_KEPT_MIN * MINUTE) {
    keep(undefined);
    return { lines: [], incomplete: false };
  }
  if (!prior.back) keep({ ...prior, back: deps.now.toISOString() });
  return {
    lines: [line(prior, 'back', minutes(prior.since, back))],
    incomplete: false,
  };
}
