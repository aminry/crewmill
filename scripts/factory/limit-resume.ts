import { GEMINI_CLI } from './model-routes.ts';
// A session that hits its usage limit stays in `error` after the limit resets,
// until something sends it a message: on 2026-12-08 the whole team sat from
// 10:48Z until the lead woke 21 sessions by hand, well after the reset. The
// watch job sends it, once per error.
import { PROJECT } from './project.ts';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  agentRecord,
  agentRecords,
  hasPaseoStore,
  paseoAgents,
} from './paseo-records.ts';
import { configuredRuntimeKind } from './runtime/settings.ts';
import { join } from 'node:path';
import { conversationErrors } from './antigravity.ts';
import {
  accountOf,
  ANTIGRAVITY_CLAUDE,
  ANTIGRAVITY_GEMINI,
} from './capacity.ts';
import { defaultContextDirs } from './context.ts';
import {
  RuntimeError,
  runtimeFor,
  type AgentRuntime,
} from './runtime/index.ts';
import type { Runner } from './runner.ts';
import { installationRoot } from './projects.ts';
import {
  createSessionStore,
  type SessionRecord,
  type SessionStore,
} from './runtime/standalone/store.ts';
import { recentRecords, sessionAccount } from './runtime/standalone/usage.ts';
import { isRetiredRole } from './schema.ts';

/** The prompt goes this long after the reset the error names. */
export const RESUME_AFTER_MIN = 3;
/** A session still in error this long after its reset is an `agent-error` again. */
export const RESUME_TAKES_MIN = 20;
/** Longer than the weekly limit, the longest there is. */
const KEPT_MIN = 14 * 24 * 60;
const MINUTE = 60_000;

const PROMPT =
  'WATCH: limit reset, resume from your handover. Re-check live state before you act.';

/**
 * Claude's wording: `You've hit your 5-hour limit · resets 5:30am
 * (America/Los_Angeles)`, the day too for a weekly limit
 * (`resets Dec 15 at 11pm (...)`).
 */
const CLAUDE =
  /^You(?:'|’)ve hit your [\w -]{0,30}limit(?: ·|,) resets (?:([A-Z][a-z]{2}) (\d{1,2}) at )?(\d{1,2})(?::(\d{2}))?([ap]m) \(([\w+/-]{1,40})\)/;
/**
 * Codex's wording, as Paseo recorded it on 2026-12-09: `You’ve hit your usage
 * limit. Visit https://chatgpt.com/settings/usage to purchase more credits or
 * try again at 11:27 PM.`, or `... try again at Dec 1st, 2026 9:39 PM.` for a
 * later day. It names no zone: the time is the Mac's own clock.
 */
const CODEX =
  /^You(?:'|’)ve hit your usage limit\. [^\n]{0,200}?try again at (?:([A-Z][a-z]{2})[a-z]{0,6}\.? (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) )?(\d{1,2}):(\d{2}) ?([AP]M)\b/;
/** Known limit headers, even when no reset is given. */
const USAGE_LIMIT =
  /^You(?:'|’)ve hit your (?:(?:\d{1,2}-hour|weekly|daily|session|usage) )?limit(?=[\s.,!·]|$)/;
const QUOTA_NOTICE =
  /^(?:⚠️? )?third-party quota reached\.(?: Please switch to Gemini models or upgrade your subscription to increase your limits\.)?(?: Resets in [^.\n]{1,60}\.?)?$/i;
const ANTIGRAVITY_LIMIT =
  /^(?:⚠️? )?(5-hour|weekly) (?:(third-party|Gemini) )?usage limit reached\./i;

function providerHeader(message: string) {
  const usage = ANTIGRAVITY_LIMIT.exec(message);
  if (usage) return { window: usage[1], pool: usage[2]?.toLowerCase() };
  return QUOTA_NOTICE.test(message)
    ? { window: undefined, pool: 'third-party' }
    : null;
}
const COUNTDOWN =
  /\bResets in\s+(?:(\d)d\s*)?(?:(\d{1,3})h\s*)?(?:(\d{1,2})m\s*)?(?:(\d{1,2})s)?\s*\.?$/i;
const UNKNOWN_RESET_MS = 60 * MINUTE;

function antigravityReset(error: string, at: Date): Date | null {
  const header = providerHeader(error);
  if (!header) return null;
  const match = COUNTDOWN.exec(error);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  if ([days, hours, minutes, seconds].every((value) => value === undefined))
    return null;
  const elapsed =
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  // The third-party notice omits its window even on a weekly refusal.
  const maxHours = header.window?.toLowerCase() === '5-hour' ? 5 : 7 * 24;
  if (
    Number(minutes ?? 0) >= 60 ||
    Number(seconds ?? 0) >= 60 ||
    elapsed > maxHours * 3600
  )
    return null;
  return new Date(at.getTime() + elapsed * 1000);
}

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** The zone this machine's clock shows, the one a wording without a zone means. */
export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** What a clock in `zone` shows at `at`, written as if it were UTC. */
function wallClock(at: number, zone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
      .formatToParts(at)
      .map((part) => [part.type, Number(part.value)]),
  );
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
}

/** The instant at which a clock in `zone` shows `wall`. */
function instant(wall: number, zone: string) {
  const offset = (at: number) => wallClock(at, zone) - at;
  return wall - offset(wall - offset(wall));
}

/** A reset time as a wording gives it: the clock time, and the day when it names one. */
interface Named {
  hour: string;
  minute: string;
  /** `am` or `pm`, either case. */
  half: string;
  zone: string;
  month?: string;
  day?: string;
  year?: string;
  /** Only a weekly limit can be most of a day away. */
  weekly: boolean;
}

/** The instant a named reset stands for, after `at`, or null when it cannot be read. */
function resetOf(named: Named, at: Date): Date | null {
  const { month, day, year: written, zone, weekly } = named;
  const hours =
    (Number(named.hour) % 12) + (named.half.toLowerCase() === 'pm' ? 12 : 0);
  try {
    const today = new Date(wallClock(at.getTime(), zone));
    const year = today.getUTCFullYear();
    const on = (y: number, m: number, d: number) =>
      instant(Date.UTC(y, m, d, hours, Number(named.minute)), zone);
    const index = month ? MONTHS.indexOf(month) : today.getUTCMonth();
    if (index < 0) return null;
    if (month && written)
      return new Date(on(Number(written), index, Number(day)));
    if (month) {
      const first = on(year, index, Number(day));
      return new Date(
        first > at.getTime() ? first : on(year + 1, index, Number(day)),
      );
    }
    // A record can be written just after the reset. Only a weekly limit can be
    // most of a day away, so for another that time is the one just gone.
    const earliest = at.getTime() - (weekly ? 0 : 60 * MINUTE);
    const found = [-1, 0, 1]
      .map((days) => on(year, index, today.getUTCDate() + days))
      .find((time) => time > earliest);
    return new Date(found!);
  } catch {
    // Intl refuses a zone it does not know.
    return null;
  }
}

/** Usage limits that name a wall-clock time. */
const WORDINGS: readonly ((error: string, zone: string) => Named | null)[] = [
  (error) => {
    const match = CLAUDE.exec(error);
    if (!match) return null;
    const [, month, day, hour, minute = '0', half, zone] = match;
    return {
      month,
      day,
      hour: hour!,
      minute,
      half: half!,
      zone: zone!,
      weekly: /weekly/.test(error),
    };
  },
  (error, zone) => {
    const match = CODEX.exec(error);
    if (!match) return null;
    const [, month, day, year, hour, minute, half] = match;
    return {
      month,
      day,
      year,
      hour: hour!,
      minute: minute!,
      half: half!,
      zone,
      weekly: false,
    };
  },
];

/**
 * When the limit an error names resets, or null when the error is no usage limit.
 * `at` is when the error was recorded; `zone` is the clock a wording without a
 * zone means (Codex's), this machine's by default.
 */
export function limitReset(
  error: string,
  at: Date,
  zone = localZone(),
): Date | null {
  for (const wording of WORDINGS) {
    const named = wording(error, zone);
    if (named) return resetOf(named, at);
  }
  return antigravityReset(error, at);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A recorded session error, cleared by Paseo when the session runs again. */
function recordError(record: Record<string, unknown>) {
  const { lastError, attentionTimestamp, lastActivityAt } = record;
  const at = new Date(String(attentionTimestamp ?? lastActivityAt));
  return typeof lastError === 'string' && Number.isFinite(at.getTime())
    ? { message: lastError, at }
    : null;
}

/** A provider limit with no readable reset is checked again after an hour. */
function reportedReset(message: string, at: Date, zone?: string) {
  return (
    limitReset(message, at, zone) ??
    (USAGE_LIMIT.test(message) || providerHeader(message)
      ? new Date(at.getTime() + UNKNOWN_RESET_MS)
      : null)
  );
}

/**
 * The standalone runtime's session store of the installation `env` names, or
 * null when it cannot be opened (a test's environment that names none).
 */
function standaloneStore(env: NodeJS.ProcessEnv): SessionStore | null {
  try {
    return createSessionStore({ home: installationRoot(env), env });
  } catch {
    return null;
  }
}

/**
 * When the usage limit a standalone session's last turn stopped at resets, and
 * when it stopped, or null: the provider's own reset time when it refused the
 * turn, else the reset its error names. A session running a turn again is past it.
 */
function standaloneLimit(
  record: SessionRecord,
  zone?: string,
): { until: Date; at: Date } | null {
  const last = record.lastTurn;
  if (!last || record.turn) return null;
  const at = new Date(last.endedAt);
  if (!Number.isFinite(at.getTime())) return null;
  const said = last.limit?.resetsAt ? new Date(last.limit.resetsAt) : null;
  // The turn's error joins the CLI's errors and its result text with `; `.
  const named = (last.error ?? '')
    .split('; ')
    .map((part) => reportedReset(part, at, zone))
    .find((reset) => reset !== null);
  const until =
    said && Number.isFinite(said.getTime())
      ? said
      : (named ??
        (last.limit ? new Date(at.getTime() + UNKNOWN_RESET_MS) : null));
  return until ? { until, at } : null;
}

/** A native Antigravity quota stop may leave the session listed as idle. */
export function canCheckLimit(status: string, provider?: string): boolean {
  return (
    status === 'error' ||
    (status === 'idle' && provider?.startsWith('antigravity/') === true)
  );
}

/** When the current turn's provider limit resets, or null. */
export function limitOf(
  id: string,
  env: NodeJS.ProcessEnv,
  conversations: readonly string[] = defaultContextDirs().antigravityDirs ?? [],
  zone = localZone(),
  runtime?: AgentRuntime,
): Date | null {
  if (!UUID.test(id)) return null;
  const standalone = standaloneStore(env);
  if (standalone?.exists(id)) {
    try {
      return standaloneLimit(standalone.read(id))?.until ?? null;
    } catch {
      return null;
    }
  }
  if (
    configuredRuntimeKind({ env }) === 'standalone' &&
    !hasPaseoStore(paseoAgents(env))
  )
    return null;
  const record = agentRecord(id, paseoAgents(env));
  if (!record) return null;
  const error = recordError(record);
  if (error) return reportedReset(error.message, error.at, zone);
  if (record.provider !== 'antigravity') return null;
  // A quota error from a previous turn still describes the account, but
  // cannot identify the session as stuck if it has since taken a prompt.
  const turn = Date.parse(String(record.lastUserMessageAt));
  if (!Number.isFinite(turn)) return null;
  const latest = lastProviderError(record, conversations, turn);
  if (latest) return reportedReset(latest.message, latest.at, zone);
  const at = new Date(
    String(record.lastActivityAt ?? record.attentionTimestamp),
  );
  return runtime && at.getTime() >= turn
    ? (finalQuota(
        runtime,
        { id, provider: record.provider, model: poolModel(record) },
        at,
      )?.until ?? null)
    : null;
}

function lastProviderError(
  record: Record<string, unknown>,
  conversations: readonly string[],
  turn: number,
) {
  return conversationErrors(record, conversations)
    .filter((one) => one.at.getTime() >= turn)
    .sort((a, b) => b.at.getTime() - a.at.getTime())[0];
}

function poolModel(record: Record<string, unknown>) {
  const model = (record.config as { model?: unknown } | undefined)?.model;
  return typeof model === 'string' ? model : null;
}

interface QuotaSession {
  id: string;
  provider?: string;
  model?: string | null;
}

/** Use the runtime's identity, never an account named by assistant text. */
export function thirdPartySession(agent: QuotaSession) {
  const [provider, model] = agent.provider?.split('/') ?? [];
  return (
    provider === 'antigravity' &&
    accountOf(provider, agent.model ?? model ?? null) === ANTIGRAVITY_CLAUDE &&
    (!model || accountOf(provider, model) === ANTIGRAVITY_CLAUDE)
  );
}

// Native provider steps distinguish a refusal from text generated by
// the model. An unrelated error on the same turn rules out the fallback.
export function sessionQuota(
  runtime: AgentRuntime,
  agent: QuotaSession,
  at: Date,
  env: NodeJS.ProcessEnv = process.env,
  conversations: readonly string[] = defaultContextDirs().antigravityDirs ?? [],
): SeenLimit | null {
  if (!thirdPartySession(agent)) return null;
  const store = paseoAgents(env);
  if (runtime.kind === 'paseo' && UUID.test(agent.id) && hasPaseoStore(store)) {
    const record = agentRecord(agent.id, store);
    if (record?.provider === 'antigravity') {
      const model = poolModel(record);
      if (model && accountOf('antigravity', model) !== ANTIGRAVITY_CLAUDE)
        return null;
      const turn = Date.parse(String(record.lastUserMessageAt));
      const latest = lastProviderError(record, conversations, turn);
      if (latest) {
        const header = providerHeader(latest.message);
        if (!header || header.pool === 'gemini') return null;
        const until = reportedReset(latest.message, latest.at);
        return until
          ? {
              account: ANTIGRAVITY_CLAUDE,
              seen: latest.at,
              until,
              session: agent.id,
            }
          : null;
      }
    }
  }
  return finalQuota(runtime, agent, at);
}

// Paseo tails raw items. The standalone adapter exposes only text messages.
// Neither raw output nor user text can identify a quota refusal.
function finalQuota(
  runtime: AgentRuntime,
  agent: QuotaSession,
  at: Date,
): SeenLimit | null {
  if (!thirdPartySession(agent)) return null;
  const { id } = agent;
  try {
    const last = runtime.logs(id, 1).messages.at(-1);
    if (
      last?.type !== 'assistant_message' ||
      !QUOTA_NOTICE.test(last.text.trim())
    )
      return null;
    const until =
      antigravityReset(last.text.trim(), at) ??
      new Date(at.getTime() + UNKNOWN_RESET_MS);
    return { account: ANTIGRAVITY_CLAUDE, seen: at, until, session: id };
  } catch {
    return null;
  }
}

/** The account name reaches the log and the capacity file. */
const ACCOUNT = /^[a-z][a-z0-9-]{0,31}$/;
/** A record older than this cannot name a limit still in force: a weekly one is the longest. */
const RECORD_MAX_AGE_MIN = 8 * 24 * 60;

/** A usage limit a session reported: the provider account it binds, until when, seen when, by which session. */
export interface SeenLimit {
  account: string;
  until: Date;
  seen: Date;
  session: string;
}

/** Active limits the standalone runtime's sessions of the installation stopped at. */
function standaloneLimits(
  env: NodeJS.ProcessEnv,
  now: Date,
  zone?: string,
): SeenLimit[] {
  const store = standaloneStore(env);
  if (!store) return [];
  return recentRecords(store, now).flatMap((record) => {
    // Gemini reports a refusal without a quota window in the usage dashboard.
    const account =
      record.entry.provider === GEMINI_CLI
        ? GEMINI_CLI
        : sessionAccount(record);
    const limit = standaloneLimit(record, zone);
    if (!account || !limit || limit.at > now || limit.until <= now) return [];
    return [
      { account, until: limit.until, seen: limit.at, session: record.id },
    ];
  });
}

/**
 * Active limits from every local Paseo session, plus the native Antigravity
 * errors belonging to those sessions, and the standalone runtime's sessions
 * of the installation. A missing or unreadable record is skipped.
 */
export function recordedLimits(
  env: NodeJS.ProcessEnv,
  now: Date,
  zone?: string,
  conversations: readonly string[] = defaultContextDirs().antigravityDirs ?? [],
): SeenLimit[] {
  const found = standaloneLimits(env, now, zone);
  if (
    !hasPaseoStore(paseoAgents(env)) &&
    configuredRuntimeKind({ env }) === 'standalone'
  )
    return found;
  const since = now.getTime() - RECORD_MAX_AGE_MIN * MINUTE;
  for (const record of agentRecords(paseoAgents(env), since)) {
    const id = String(record.id);
    if (!UUID.test(id)) continue;
    const provider = record.provider;
    if (typeof provider !== 'string' || !ACCOUNT.test(provider)) continue;
    const error = recordError(record);
    const errors =
      provider === 'antigravity'
        ? conversationErrors(record, conversations)
        : [];
    if (error) errors.push(error);
    const model = poolModel(record);
    for (const { message, at } of errors) {
      const match = providerHeader(message);
      if (provider === 'antigravity' && !match) continue;
      if (provider !== 'antigravity' && match) continue;
      const until = reportedReset(message, at, zone);
      if (at > now || !until || until <= now) continue;
      const pool = match?.pool;
      const account =
        pool === 'third-party'
          ? ANTIGRAVITY_CLAUDE
          : pool === 'gemini'
            ? ANTIGRAVITY_GEMINI
            : accountOf(provider, model);
      // A model-less Antigravity record cannot identify a pool unless the
      // error itself names one.
      if (account === 'antigravity') continue;
      found.push({ account, until, seen: at, session: id });
    }
  }
  return found;
}

interface Session {
  id: string;
  status: string;
  createdAt: string;
  provider?: string;
  labels?: Record<string, string>;
}

function readJson<T>(read: () => string, otherwise: T): T {
  try {
    return JSON.parse(read()) as T;
  } catch {
    return otherwise;
  }
}

/**
 * Sends every team session whose usage limit has reset its one prompt, queued.
 * `limit-resume.off` in the factory home stops it.
 */
export function resumeLimited(deps: {
  run: Runner;
  runtime?: AgentRuntime;
  now: Date;
  /** The factory home. */
  root: string;
  env: NodeJS.ProcessEnv;
  conversations?: readonly string[];
  out: (line: string) => void;
}): void {
  if (existsSync(join(deps.root, 'limit-resume.off'))) return;
  // The builders' sessions run on either runtime.
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: deps.env.FACTORY_INSTALLATION_HOME || deps.root,
    env: deps.env,
  });
  let sessions: Session[];
  try {
    sessions = runtime.list() as Session[];
  } catch (error) {
    if (error instanceof RuntimeError && error.reason === 'command-failed')
      return;
    sessions = [];
  }
  const team = sessions.filter(
    (one) =>
      one.labels?.team === PROJECT.team &&
      !isRetiredRole(one.labels.role ?? ''),
  );
  const stateFile = join(deps.root, 'limit-resume.json');
  const sent = readJson<Record<string, string>>(
    () => readFileSync(stateFile, 'utf8'),
    {},
  );
  const now = deps.now.getTime();
  for (const one of team) {
    if (!canCheckLimit(one.status, one.provider)) continue;
    // A message to a session its role has replaced would set two to one task.
    const replaced = team.some(
      (other) =>
        other.status !== 'closed' &&
        other.labels!.role === one.labels!.role &&
        Date.parse(other.createdAt) > Date.parse(one.createdAt),
    );
    if (replaced) continue;
    let reset;
    try {
      reset = limitOf(one.id, deps.env, deps.conversations, undefined, runtime);
    } catch {
      deps.out('limit reset: cannot read Paseo session store');
      continue;
    }
    if (!reset || now < reset.getTime() + RESUME_AFTER_MIN * MINUTE) continue;
    const key = `${one.id} ${reset.toISOString()}`;
    if (sent[key]) continue;
    const who = `${(one.labels!.role ?? '').replace(/[^\w-]/g, '')} ${one.id.slice(0, 8)}`;
    const result = runtime.resume(one.id, PROMPT);
    if (!result.delivered) {
      deps.out(
        `limit reset: ${who} was not resumed: ${(result.error ?? '').split('\n')[0]?.slice(0, 120) || 'no message'}`,
      );
      continue;
    }
    sent[key] = deps.now.toISOString();
    deps.out(
      `limit reset: resumed ${who} (its limit reset at ${reset.toISOString()})`,
    );
    const kept = Object.fromEntries(
      Object.entries(sent).filter(
        ([, at]) => now - Date.parse(at) <= KEPT_MIN * MINUTE,
      ),
    );
    // Written after each send, so a run that dies does not send it twice.
    const temp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(kept, null, 2), { mode: 0o600 });
    renameSync(temp, stateFile);
  }
}
