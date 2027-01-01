// Token accounting by billing class, read from the transcripts
// Claude Code writes for each session.
//
// Paseo gives dollars only. A transcript has every request's usage: uncached
// input, cache writes (5-minute and 1-hour), cache reads and output, with the
// model and a timestamp. Claude Code writes one line per content block, each
// with the same usage, so a request is counted once by its message ID. Under
// <session>/subagents beside the transcript are the subagents' transcripts,
// the workflow agents' (workflows/<run>/) and Claude Code's own model calls
// such as compaction (model-calls/calls.jsonl.record): all are counted. On
// 2026-12-09 this matched Paseo's dollars to the cent for a whole session.
//
// Read-only, and every path is built from validated parts (context.ts). A
// session that cannot be read (another harness, or a transcript that is gone)
// is reported as such with the days it was active: its tokens are unknown, not
// zero.
import {
  closeSync,
  type Dirent,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  field,
  nested,
  openConversation,
  textOf,
  wire,
} from './antigravity.ts';
import { wholeTotals, type ModelTotals } from './runtime/standalone/usage.ts';
import {
  createSessionStore,
  type SessionRecord,
} from './runtime/standalone/store.ts';
import { hasPaseoStore, installationAgents } from './paseo-records.ts';
import {
  agentRecord,
  agentRecords,
  claudeTranscriptPath,
  confinedTranscript,
  count,
  harnessSession,
  type ContextDirs,
} from './context.ts';
import {
  isUtcDay,
  listPrice,
  utcDayOf,
  standardListPrice,
  type RequestTokens,
} from './prices.ts';

export {
  listPrice,
  PRICES,
  standardListPrice,
  type Card,
  type Price,
  type Rates,
  type RequestTokens,
} from './prices.ts';

/** One session-day's (or one role's) tokens by billing class. */
export interface Usage {
  /** Uncached input. */
  input: number;
  /** Cache writes, 5-minute and 1-hour. */
  cacheWrite: number;
  cacheRead: number;
  output: number;
  /** The requests priced at list prices (PRICES), in dollars. */
  dollars: number;
  /** Requests with no list price here: their tokens are counted, their dollars are not. */
  unpriced: number;
}

export const emptyUsage = (): Usage => ({
  input: 0,
  cacheWrite: 0,
  cacheRead: 0,
  output: 0,
  dollars: 0,
  unpriced: 0,
});

export function addUsage(into: Usage, from: Usage): Usage {
  into.input += from.input;
  into.cacheWrite += from.cacheWrite;
  into.cacheRead += from.cacheRead;
  into.output += from.output;
  into.dollars += from.dollars;
  into.unpriced += from.unpriced;
  return into;
}

/** The share of all input that was read from the cache, or null with no input. */
export function cacheReadShare(usage: Usage): number | null {
  const all = usage.input + usage.cacheWrite + usage.cacheRead;
  return all > 0 ? usage.cacheRead / all : null;
}

const DAY = /^\d{4}-\d{2}-\d{2}T/;

const text = (value: unknown) => (typeof value === 'string' ? value : '');

interface Request {
  model?: string;
  key: string | undefined;
  day: string;
  usage: Usage;
}

type Line = {
  timestamp?: unknown;
  requestId?: unknown;
  message?: { id?: unknown; role?: unknown; model?: unknown; usage?: unknown };
  attachment?: {
    type?: unknown;
    sent?: { model?: unknown };
    came?: { requestId?: unknown; usage?: unknown };
  };
};

/** One request's tokens and list price on its UTC day, from an API usage object; undefined when a count is odd. */
function requestUsage(
  model: string,
  value: object,
  day: string,
): Usage | undefined {
  const usage = value as Record<string, unknown>;
  const split = (usage.cache_creation ?? {}) as Record<string, unknown>;
  const input = count(usage.input_tokens);
  const write = count(usage.cache_creation_input_tokens);
  const read = count(usage.cache_read_input_tokens);
  const output = count(usage.output_tokens);
  const write1h = count(split.ephemeral_1h_input_tokens);
  if (
    input === null ||
    write === null ||
    read === null ||
    output === null ||
    write1h === null
  )
    return;
  // Only the standard speed at global prices is on the list here.
  const standard =
    (usage.speed ?? 'standard') === 'standard' &&
    (usage.inference_geo ?? 'global') === 'global';
  const dollars = standard
    ? listPrice(
        model,
        {
          input,
          write5m: Math.max(0, write - write1h),
          write1h: Math.min(write, write1h),
          read,
          output,
        },
        day,
      )
    : null;
  return {
    input,
    cacheWrite: write,
    cacheRead: read,
    output,
    dollars: dollars ?? 0,
    unpriced: dollars === null ? 1 : 0,
  };
}

const keyOf = (...values: unknown[]) =>
  values.find((value): value is string => typeof value === 'string');

/**
 * The request a line records, or undefined for any other line. An assistant
 * line has its model and usage. Claude Code's own model calls (compaction) are
 * two lines in model-calls/calls.jsonl.record: the request sent, with its
 * model, then the response, with its usage; `file.model` carries the model
 * from one to the other.
 */
function requestOf(line: string, file: { model: string }): Request | undefined {
  if (
    !line.startsWith('{') ||
    !(line.includes('"usage"') || line.includes('"model_call"'))
  )
    return;
  let parsed: Line;
  try {
    parsed = JSON.parse(line) as Line;
  } catch {
    return;
  }
  const call = parsed.attachment;
  if (call?.type === 'model_call') {
    if (call.sent) file.model = text(call.sent.model);
    if (!call.came?.usage || typeof call.came.usage !== 'object') return;
    return made(
      parsed.timestamp,
      keyOf(call.came.requestId),
      file.model,
      call.came.usage,
    );
  }
  const message = parsed.message;
  if (
    message?.role !== 'assistant' ||
    typeof message.model !== 'string' ||
    message.model === '<synthetic>' ||
    !message.usage ||
    typeof message.usage !== 'object'
  )
    return;
  return made(
    parsed.timestamp,
    keyOf(message.id, parsed.requestId),
    message.model,
    message.usage,
  );
}

function made(
  timestamp: unknown,
  key: string | undefined,
  model: string,
  value: object,
): Request | undefined {
  if (typeof timestamp !== 'string' || !DAY.test(timestamp)) return;
  const day = timestamp.slice(0, 10);
  const usage = requestUsage(model, value, day);
  return usage && { key, day, usage };
}

/** Every line of a file, read `chunk` bytes at a time: a transcript can pass V8's string limit. */
function* fileLines(file: string, chunk: number): Generator<string> {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(chunk);
    let carry = Buffer.alloc(0);
    for (;;) {
      const got = readSync(fd, buffer, 0, chunk, null);
      if (got <= 0) break;
      const data = Buffer.concat([carry, buffer.subarray(0, got)]);
      const end = data.lastIndexOf(0x0a);
      if (end < 0) {
        carry = data;
        continue;
      }
      // Cut at a newline byte, so no multi-byte character is split.
      yield* data.subarray(0, end).toString('utf8').split('\n');
      carry = Buffer.from(data.subarray(end + 1));
    }
    if (carry.length) yield carry.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const CHUNK = 4 * 1024 * 1024;

/** The usage in `files` on each of `days` (UTC), each request once. Days with none are absent. */
export function readUsage(
  files: string[],
  days: string[] | null,
  chunk = CHUNK,
): Record<string, Usage> {
  const wanted = days && new Set(days);
  const seen = new Set<string>();
  const byDay: Record<string, Usage> = {};
  for (const file of files) {
    const state = { model: '' };
    for (const line of fileLines(file, chunk)) {
      const request = requestOf(line, state);
      if (!request || (wanted && !wanted.has(request.day))) continue;
      if (request.key !== undefined) {
        if (seen.has(request.key)) continue;
        seen.add(request.key);
      }
      addUsage((byDay[request.day] ??= emptyUsage()), request.usage);
    }
  }
  // To the micro-dollar: a snapshot keeps these.
  for (const usage of Object.values(byDay))
    usage.dollars = Math.round(usage.dollars * 1e6) / 1e6;
  return byDay;
}

/** A session's tokens on the days read, or why they cannot be read. */
export interface SessionTokens {
  role: string;
  /** The session's harness: `claude`, `codex`, `antigravity`, `devin` ... Absent in readings before 2026-12-10: Claude. */
  provider?: string;
  /** Read from the standalone runtime's records, not Paseo's; absent for Paseo's. */
  runtime?: 'standalone';
  /** Usage by UTC day; a day with no request is absent. */
  days?: Record<string, Usage>;
  /** Not readable: the harness with no usage record here (devin ...) or the record that is missing, and the days it was active. */
  unreadable?: { reason: string; days: string[] };
}

/** The harnesses whose own records of usage are read here. */
export const READ_PROVIDERS = ['claude', 'codex', 'antigravity'] as const;

/** Why a session of a read harness could not be read: its record is gone. */
export const MISSING: Record<(typeof READ_PROVIDERS)[number], string> = {
  claude: 'transcript missing',
  codex: 'rollout missing',
  antigravity: 'conversation missing',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The session's transcript and its subagents' transcripts, or null when there is none. */
function claudeFiles(
  record: Record<string, unknown>,
  projectsDir: string,
): string[] | null {
  const sessionId = harnessSession(record);
  if (!sessionId) return null;
  const main = claudeTranscriptPath(sessionId, record.cwd, projectsDir);
  if (!main) return null;
  const files = [main];
  let base: string;
  try {
    base = realpathSync(projectsDir);
  } catch {
    return files;
  }
  // Subagents, workflow agents (workflows/<run>/) and Claude Code's own
  // model calls (model-calls/) are all under <session>/subagents.
  const walk = (dir: string, depth: number) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((x, y) => x.name.localeCompare(y.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 3) walk(path, depth + 1);
      } else if (
        entry.name.endsWith('.jsonl') ||
        entry.name.endsWith('.jsonl.record')
      ) {
        const file = confinedTranscript(path, base);
        if (file) files.push(file);
      }
    }
  };
  walk(join(dirname(main), sessionId, 'subagents'), 0);
  return files;
}

// Codex. Codex writes one rollout per thread, under
// sessions/YYYY/MM/DD while it is live and archived_sessions/ once archived:
// each response is a `token_usage_record` line with its `response_id`, the
// thread's model is on its `turn_context` lines, and a subagent's thread (an
// approval review, a spawned agent) is its own rollout whose `session_meta`
// names the session it belongs to. Rollouts from before the records existed
// have only `token_count` lines, whose running total is read as differences.
// Codex counts cached and written input inside `input_tokens`.

/** Codex usage, priced on its UTC day: `input_tokens` holds the cached and written input too. */
function codexUsage(
  model: string,
  value: unknown,
  day: string,
): Usage | undefined {
  if (!value || typeof value !== 'object') return;
  const usage = value as Record<string, unknown>;
  const all = count(usage.input_tokens);
  const read = count(usage.cached_input_tokens);
  const write = count(usage.cache_write_input_tokens);
  const output = count(usage.output_tokens);
  if (all === null || read === null || write === null || output === null)
    return;
  const input = Math.max(0, all - read - write);
  const dollars = listPrice(
    model,
    { input, write5m: write, write1h: 0, read, output },
    day,
  );
  return {
    input,
    cacheWrite: write,
    cacheRead: read,
    output,
    dollars: dollars ?? 0,
    unpriced: dollars === null ? 1 : 0,
  };
}

type CodexLine = {
  timestamp?: unknown;
  type?: unknown;
  payload?: {
    type?: unknown;
    model?: unknown;
    response_id?: unknown;
    usage?: unknown;
    session_id?: unknown;
    info?: { total_token_usage?: unknown } | null;
  };
};

const TOTAL_KEYS = [
  'input_tokens',
  'cached_input_tokens',
  'cache_write_input_tokens',
  'output_tokens',
] as const;

type UnpricedRequest = (model: string, file: string, session: string) => void;

/** The usage in Codex rollouts on each of `days`, each response once. */
export function readCodexUsage(
  files: string[],
  days: string[] | null,
  chunk = CHUNK,
  onUnpriced?: (model: string, file: string) => void,
): Record<string, Usage> {
  const wanted = days && new Set(days);
  const seen = new Set<string>();
  const byDay: Record<string, Usage> = {};
  for (const file of files) {
    let model = '';
    const records: Request[] = [];
    const totals: Request[] = [];
    let previous: Record<string, number> | undefined;
    for (const line of fileLines(file, chunk)) {
      if (
        !line.startsWith('{') ||
        !(
          line.includes('"token_usage_record"') ||
          line.includes('"token_count"') ||
          line.includes('"turn_context"')
        )
      )
        continue;
      let parsed: CodexLine;
      try {
        parsed = JSON.parse(line) as CodexLine;
      } catch {
        continue;
      }
      const payload = parsed.payload;
      if (!payload || typeof payload !== 'object') continue;
      if (parsed.type === 'turn_context') {
        model = text(payload.model) || model;
        continue;
      }
      const timestamp = parsed.timestamp;
      if (typeof timestamp !== 'string' || !DAY.test(timestamp)) continue;
      const day = timestamp.slice(0, 10);
      if (parsed.type === 'token_usage_record') {
        const usage = codexUsage(model, payload.usage, day);
        if (usage)
          records.push({ key: keyOf(payload.response_id), day, usage, model });
      } else if (
        parsed.type === 'event_msg' &&
        payload.type === 'token_count' &&
        payload.info?.total_token_usage &&
        typeof payload.info.total_token_usage === 'object'
      ) {
        // A running total: each reading adds its difference from the last.
        const total = payload.info.total_token_usage as Record<string, unknown>;
        const now: Record<string, number> = {};
        for (const name of TOTAL_KEYS) now[name] = count(total[name]) ?? 0;
        const step = Object.fromEntries(
          TOTAL_KEYS.map((name) => [
            name,
            now[name]! - (previous?.[name] ?? 0),
          ]),
        );
        // A total that went down started again: the new total is the step.
        const fresh = TOTAL_KEYS.some((name) => step[name]! < 0);
        previous = now;
        const usage = codexUsage(model, fresh ? now : step, day);
        if (usage && usage.input + usage.cacheRead + usage.output > 0)
          totals.push({ key: undefined, day, usage, model });
      }
    }
    for (const request of records.length ? records : totals) {
      if (wanted && !wanted.has(request.day)) continue;
      if (request.key !== undefined) {
        if (seen.has(request.key)) continue;
        seen.add(request.key);
      }
      if (request.usage.unpriced) onUnpriced?.(request.model ?? '', file);
      addUsage((byDay[request.day] ??= emptyUsage()), request.usage);
    }
  }
  for (const usage of Object.values(byDay))
    usage.dollars = Math.round(usage.dollars * 1e6) / 1e6;
  return byDay;
}

/** The first line of a file, or '' when it cannot be read. */
function firstLine(file: string): string {
  try {
    for (const line of fileLines(file, 1024 * 1024)) return line;
  } catch {
    // Gone or unreadable: no line.
  }
  return '';
}

/** Files under `dir` to `depth` levels whose name passes `keep`, and their real paths under `base`. */
function filesUnder(
  dir: string,
  depth: number,
  keep: (name: string) => boolean,
): string[] {
  let base: string;
  try {
    base = realpathSync(dir);
  } catch {
    return [];
  }
  const found: string[] = [];
  const walk = (at: string, level: number) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((x, y) => x.name.localeCompare(y.name))) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        if (level < depth) walk(path, level + 1);
      } else if (keep(entry.name)) {
        const file = confinedTranscript(path, base);
        if (file) found.push(file);
      }
    }
  };
  walk(base, 0);
  return found;
}

/** A conversation database written since `from`: its log counts. */
const writtenSince = (file: string, from: number) =>
  modifiedSince(file, from) || modifiedSince(`${file}-wal`, from);

const modifiedSince = (file: string, from: number) => {
  try {
    return statSync(file).mtimeMs >= from;
  } catch {
    return false;
  }
};

/**
 * Each Codex session's rollouts written since `from`: its own, named by its
 * ID, and its subagents', whose `session_meta` names it.
 */
function codexRollouts(dirs: ContextDirs, from: number) {
  const bySession = new Map<string, string[]>();
  /** Sessions whose own rollout is here: without it, its subagents' are only part of it. */
  const own = new Set<string>();
  const rollout = (name: string) =>
    name.startsWith('rollout-') && name.endsWith('.jsonl');
  const files = [
    ...filesUnder(dirs.codexSessionsDir, 3, rollout),
    ...filesUnder(
      dirs.codexArchivedDir ??
        join(dirname(dirs.codexSessionsDir), 'archived_sessions'),
      0,
      rollout,
    ),
  ];
  for (const file of files) {
    let session = /-([0-9a-f-]{36})\.jsonl$/.exec(file)?.[1];
    if (session) own.add(session);
    // Only a rollout written since `from` is opened to see whose it is; an
    // older one is still its own thread's, read as holding nothing new.
    if (modifiedSince(file, from))
      try {
        const meta = JSON.parse(firstLine(file)) as CodexLine;
        if (meta.type === 'session_meta') {
          const owner = text(meta.payload?.session_id);
          if (UUID.test(owner)) session = owner;
        }
      } catch {
        // No session_meta: the thread is its own session.
      }
    if (session)
      bySession.set(session, [...(bySession.get(session) ?? []), file]);
  }
  return new Map([...bySession].filter(([session]) => own.has(session)));
}

// Antigravity. The Antigravity CLI keeps one SQLite database per
// conversation (a "cascade"), <cascade id>.db under ~/.gemini/antigravity-cli/
// conversations (the IDE's under ~/.gemini/antigravity/conversations). Each
// model call is a `gen_metadata` row, a protocol buffer: its field 1 holds the
// model (3, and 19 by name), the usage (4: 2 uncached input, 3 output with
// thinking, 4 cache writes, 5 cache reads) and a string map (20) with the
// request ID, the step it was made at and the root cascade. A step's
// metadata (field 1) is its creation time. A subagent is its own cascade whose
// root cascade is the session's. Databases are opened read-only; one with no
// write-ahead log open (an idle conversation) is opened immutable, so nothing
// is created beside it.

/**
 * The model IDs Antigravity's calls carried with a name, on 2026-12-10: a call
 * that names none is priced as its ID's model. A call names its model first.
 */
const ANTIGRAVITY_MODELS: [number, string][] = [
  [1401, 'claude-opus-5-5-medium'],
  [1402, 'claude-opus-5-5-high'],
  [1405, 'claude-sonnet-5-5-high'],
  [1427, 'gemini-4-carbon'],
  [1525, 'gemini-4-hydrogen'],
  [1532, 'gemini-4-neon'],
];

interface Generation {
  key: string;
  modelId: number | undefined;
  model: string;
  step: number | undefined;
  root: string;
  tokens: RequestTokens;
}

/** A `gen_metadata` row's model call, or undefined when it is not one. */
function generation(
  data: unknown,
  fallbackKey: string,
): Generation | undefined {
  if (!(data instanceof Uint8Array)) return;
  const call = nested(wire(data), 1);
  const usage = nested(call, 4);
  if (!call || !usage) return;
  const map: Record<string, string> = {};
  for (const entry of call.filter((one) => one.no === 20 && one.bytes)) {
    const pair = wire(entry.bytes!);
    const key = textOf(field(pair, 1)?.bytes);
    if (key) map[key] = textOf(field(pair, 2)?.bytes);
  }
  const step = Number(map.last_step_index);
  const tokens = (no: number) => field(usage, no)?.varint ?? 0;
  return {
    key: map.request_id || fallbackKey,
    modelId: field(call, 3)?.varint,
    model: textOf(field(call, 19)?.bytes),
    step: Number.isSafeInteger(step) && step >= 0 ? step : undefined,
    root: map.root_cascade_id ?? '',
    tokens: {
      input: tokens(2),
      write5m: tokens(4),
      write1h: 0,
      read: tokens(5),
      output: tokens(3),
    },
  };
}

/** A conversation's root cascade, from its first model call; '' when it has none. */
function rootOf(file: string): string {
  const db = openConversation(file);
  if (!db) return '';
  try {
    const row = db
      .prepare('SELECT idx, data FROM gen_metadata ORDER BY idx LIMIT 1')
      .get() as { idx?: unknown; data?: unknown } | undefined;
    return row ? (generation(row.data, '')?.root ?? '') : '';
  } catch {
    return '';
  } finally {
    db.close();
  }
}

/** The usage in Antigravity conversation databases on each of `days`, each request once. */
export function readAntigravityUsage(
  files: string[],
  days: string[] | null,
): Record<string, Usage> {
  const wanted = days && new Set(days);
  const seen = new Set<string>();
  const byDay: Record<string, Usage> = {};
  for (const file of files) {
    const db = openConversation(file);
    if (!db) continue;
    try {
      const stepTime = db.prepare('SELECT metadata FROM steps WHERE idx = ?');
      const dayOf = (step: number | undefined) => {
        if (step === undefined) return undefined;
        const row = stepTime.get(step) as { metadata?: unknown } | undefined;
        const metadata = row?.metadata;
        if (!(metadata instanceof Uint8Array)) return undefined;
        const seconds = field(nested(wire(metadata), 1), 1)?.varint;
        // A time with no UTC day (past year 9999) is no time at all.
        return seconds === undefined ? undefined : utcDayOf(seconds * 1000);
      };
      const calls = (
        db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all() as {
          idx?: unknown;
          data?: unknown;
        }[]
      ).flatMap((row) => {
        const one = generation(row.data, `${file}#${String(row.idx)}`);
        return one ? [one] : [];
      });
      // A call that does not name its model is priced as another call of the
      // same model ID that does.
      const names = new Map<number, string>(ANTIGRAVITY_MODELS);
      for (const call of calls)
        if (call.model && call.modelId !== undefined)
          names.set(call.modelId, call.model);
      let last: string | undefined;
      for (const call of calls) {
        // An undated call is on the day of the call before it.
        const day = dayOf(call.step) ?? last;
        last = day;
        if (!day || (wanted && !wanted.has(day)) || seen.has(call.key))
          continue;
        seen.add(call.key);
        const model =
          call.model ||
          (call.modelId !== undefined ? names.get(call.modelId) : undefined) ||
          `antigravity-model-${String(call.modelId)}`;
        const dollars = listPrice(model, call.tokens, day);
        addUsage((byDay[day] ??= emptyUsage()), {
          input: call.tokens.input,
          cacheWrite: call.tokens.write5m,
          cacheRead: call.tokens.read,
          output: call.tokens.output,
          dollars: dollars ?? 0,
          unpriced: dollars === null ? 1 : 0,
        });
      }
    } catch {
      // A database that cannot be read adds what it gave so far.
    } finally {
      db.close();
    }
  }
  for (const usage of Object.values(byDay))
    usage.dollars = Math.round(usage.dollars * 1e6) / 1e6;
  return byDay;
}

/**
 * Each Antigravity cascade's databases written since `from`: its own and its
 * subagents', whose model calls name it as their root cascade.
 */
function antigravityConversations(dirs: ContextDirs, from: number) {
  const byCascade = new Map<string, string[]>();
  /** Cascades whose own database is here: without it, its subagents' are only part of it. */
  const own = new Set<string>();
  for (const folder of dirs.antigravityDirs ?? []) {
    for (const file of filesUnder(folder, 0, (name) => name.endsWith('.db'))) {
      const self = /([0-9a-f-]{36})\.db$/.exec(file)?.[1];
      if (!self || !UUID.test(self)) continue;
      own.add(self);
      // Only a database written since `from` is opened to see whose it is.
      const root = writtenSince(file, from) ? rootOf(file) : '';
      const cascade = UUID.test(root) ? root : self;
      byCascade.set(cascade, [...(byCascade.get(cascade) ?? []), file]);
    }
  }
  return new Map([...byCascade].filter(([cascade]) => own.has(cascade)));
}

/** Share provider file discovery between sessions in a pass. Older sessions can widen the lookup. */
function sessionUsageReader(dirs: ContextDirs) {
  function cached(discover: typeof codexRollouts) {
    let fromMs = Infinity;
    let found: Map<string, string[]>;
    return (from: number, session: string) => {
      if (from < fromMs) {
        found = discover(dirs, from);
        fromMs = from;
      }
      return found.get(session);
    };
  }
  const codex = cached(codexRollouts);
  const antigravity = cached(antigravityConversations);
  return (
    record: Record<string, unknown>,
    from: number,
    days: string[] | null,
    onUnpriced?: UnpricedRequest,
  ): Record<string, Usage> | null => {
    if (record.provider === 'claude') {
      const files = claudeFiles(record, dirs.projectsDir);
      return files
        ? readUsage(
            days ? files.filter((file) => modifiedSince(file, from)) : files,
            days,
          )
        : null;
    }
    const session = harnessSession(record);
    if (!session) return null;
    if (record.provider === 'codex') {
      const files = codex(from, session);
      return files
        ? readCodexUsage(
            days ? files.filter((file) => modifiedSince(file, from)) : files,
            days,
            CHUNK,
            (model, file) => onUnpriced?.(model, file, session),
          )
        : null;
    }
    if (record.provider === 'antigravity') {
      const files = antigravity(from, session);
      return files
        ? readAntigravityUsage(
            days ? files.filter((file) => writtenSince(file, from)) : files,
            days,
          )
        : null;
    }
    return null;
  };
}

// The standalone runtime. Its supervisor keeps each session's tokens by
// billing class in the session's record, per UTC day of the turn that
// reported them and by model, from the CLI's own counts (its JSON output),
// with the CLI's list-price cost of them when it gave one; this prices the
// rest from the price table.

/** One model's tokens on a UTC day as Usage: the CLI's cost of them, or their list price that day. */
function modelUsage(model: string, totals: ModelTotals, day: string): Usage {
  const tokens = {
    input: totals.input,
    write5m: totals.cacheWrite5m,
    write1h: totals.cacheWrite1h,
    read: totals.cacheRead,
    output: totals.output,
  };
  // A day's sum of many requests: the standard card, as for a session total.
  const dollars = totals.costUsd ?? standardListPrice(model, tokens, day);
  return {
    input: totals.input,
    cacheWrite: totals.cacheWrite5m + totals.cacheWrite1h,
    cacheRead: totals.cacheRead,
    output: totals.output,
    dollars: dollars ?? 0,
    unpriced: dollars === null ? 1 : 0,
  };
}

/** A standalone session's tokens on each of `days` (UTC), or on every day it has with none given. */
export function standaloneUsage(
  record: Pick<SessionRecord, 'tokens'>,
  days: string[] | null,
): Record<string, Usage> {
  const byDay: Record<string, Usage> = {};
  for (const [day, models] of Object.entries(record.tokens ?? {})) {
    // A key that is no UTC date is no day a turn ran on, and has no price.
    if (!isUtcDay(day) || (days && !days.includes(day))) continue;
    const usage = emptyUsage();
    let read = 0;
    for (const [model, totals] of Object.entries(models ?? {}))
      // Counts the record does not hold whole are left out, not read as zero.
      if (wholeTotals(totals)) {
        addUsage(usage, modelUsage(model, totals, day));
        read++;
      }
    if (!read) continue;
    usage.dollars = Math.round(usage.dollars * 1e6) / 1e6;
    byDay[day] = usage;
  }
  return byDay;
}

/** The standalone runtime's session records in `home` that parse, archived ones included. */
function standaloneRecords(home: string | undefined): SessionRecord[] {
  if (!home) return [];
  const store = createSessionStore({ home });
  return store.ids().flatMap((id) => {
    try {
      return [store.read(id)];
    } catch {
      // Being written, or not a record.
      return [];
    }
  });
}

/** Why a standalone session that ran turns has no tokens: its turns predate their recording, reported none, or the record's are not whole. */
export const STANDALONE_MISSING = 'no readable token counts in its turns';

export type SessionCostResult =
  | {
      status: 'ok';
      amount: number;
      provider: string;
      /** True when priced from local transcripts at list price for a non-Claude Paseo session. */
      estimated: boolean;
      model?: string;
      created?: string;
      unpriced: number;
    }
  | {
      status: 'unavailable';
      reason: string;
      /** True when a flushing transcript, WAL, or finishing turn may still supply the cost on a later retry. */
      retryable: boolean;
    };

const SAFE_REASON = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

const ONE_TOKEN: RequestTokens = {
  input: 1,
  write5m: 0,
  write1h: 0,
  read: 0,
  output: 0,
};

/**
 * Read one session's lifetime cost from the standalone session store or Paseo's
 * stored record and provider transcript/rollout/conversation database.
 * Distinguishes retryable flush races from permanently unpriced or unsupported
 * sessions so callers can retry safely without leaking slots.
 */
export function sessionCostReader(dirs: ContextDirs, team: string) {
  const read = sessionUsageReader(dirs);
  const standalone = dirs.standaloneHome
    ? createSessionStore({ home: dirs.standaloneHome })
    : null;
  return (id: string, createdMs?: number): SessionCostResult => {
    if (!UUID.test(id))
      return {
        status: 'unavailable',
        reason: 'invalid-session',
        retryable: false,
      };
    if (standalone?.exists(id)) {
      let own: SessionRecord;
      try {
        own = standalone.read(id);
      } catch {
        return {
          status: 'unavailable',
          reason: 'session-unreadable',
          retryable: true,
        };
      }
      if (own.labels.team !== team)
        return {
          status: 'unavailable',
          reason: 'team-mismatch',
          retryable: false,
        };
      const model = own.entry.model;
      const days = Object.values(standaloneUsage(own, null));
      const usage = days.length ? days.reduce(addUsage, emptyUsage()) : null;
      if (usage && usage.unpriced > 0)
        return {
          status: 'unavailable',
          reason: 'unpriced-model',
          retryable: false,
        };
      if (
        typeof own.costUsd === 'number' &&
        Number.isFinite(own.costUsd) &&
        own.costUsd > 0
      )
        return {
          status: 'ok',
          amount: Math.round(own.costUsd * 1e6) / 1e6,
          provider: own.entry.provider,
          estimated: false,
          ...(model ? { model } : {}),
          created: own.createdAt,
          unpriced: 0,
        };
      if (usage && usage.dollars > 0)
        return {
          status: 'ok',
          amount: Math.round(usage.dollars * 1e6) / 1e6,
          provider: own.entry.provider,
          estimated: false,
          ...(model ? { model } : {}),
          created: own.createdAt,
          unpriced: 0,
        };
      if (own.turn || own.turns === 0)
        return {
          status: 'unavailable',
          reason: 'turn-in-progress',
          retryable: true,
        };
      const endedDay = (own.lastTurn?.endedAt ?? own.lastActivityAt).slice(
        0,
        10,
      );
      if (
        model &&
        isUtcDay(endedDay) &&
        standardListPrice(model, ONE_TOKEN, endedDay) === null
      )
        return {
          status: 'unavailable',
          reason: 'unpriced-model',
          retryable: false,
        };
      return {
        status: 'unavailable',
        reason: 'no-usage-recorded',
        retryable: true,
      };
    }
    const dir = installationAgents(dirs.agentsDir, dirs.standaloneHome);
    if (!dir || !hasPaseoStore(dir))
      return {
        status: 'unavailable',
        reason: 'store-unavailable',
        retryable: false,
      };
    let record: Record<string, unknown> | null;
    try {
      record = agentRecord(id, dir);
    } catch {
      return {
        status: 'unavailable',
        reason: 'store-unreadable',
        retryable: true,
      };
    }
    if (!record || record.id !== id)
      return {
        status: 'unavailable',
        reason: 'session-record-missing',
        retryable: true,
      };
    if ((record.labels as { team?: unknown } | undefined)?.team !== team)
      return {
        status: 'unavailable',
        reason: 'team-mismatch',
        retryable: false,
      };
    const provider = text(record.provider);
    if (!(READ_PROVIDERS as readonly string[]).includes(provider)) {
      const suffix = SAFE_REASON(provider);
      return {
        status: 'unavailable',
        reason: suffix
          ? `unsupported-provider-${suffix}`
          : 'unsupported-provider',
        retryable: false,
      };
    }
    const recordCreated = Date.parse(text(record.createdAt));
    const anchor =
      createdMs !== undefined && Number.isFinite(createdMs)
        ? createdMs
        : Number.isFinite(recordCreated)
          ? recordCreated
          : 0;
    const from = Math.max(0, anchor - 60_000);
    let unpricedReviews = 0;
    let byDay: Record<string, Usage> | null;
    try {
      byDay = read(record, from, null, (model, file, session) => {
        if (
          model === 'codex-auto-review' &&
          !file.endsWith(`-${session}.jsonl`)
        )
          unpricedReviews++;
      });
    } catch {
      return {
        status: 'unavailable',
        reason: 'transcript-unreadable',
        retryable: true,
      };
    }
    if (!byDay)
      return {
        status: 'unavailable',
        reason: 'transcript-missing',
        retryable: true,
      };
    const days = Object.values(byDay);
    const total = days.length ? days.reduce(addUsage, emptyUsage()) : null;
    if (
      total &&
      total.unpriced > 0 &&
      (total.dollars <= 0 || total.unpriced !== unpricedReviews)
    )
      return {
        status: 'unavailable',
        reason: 'unpriced-model',
        retryable: false,
      };
    if (total && total.dollars > 0) {
      const configModel = text(
        (record.config as { model?: unknown } | undefined)?.model,
      );
      const model = configModel || text(record.model) || undefined;
      const created = text(record.createdAt) || undefined;
      return {
        status: 'ok',
        amount: Math.round(total.dollars * 1e6) / 1e6,
        provider,
        estimated: provider !== 'claude',
        ...(model ? { model } : {}),
        ...(created ? { created } : {}),
        unpriced: total.unpriced,
      };
    }
    return {
      status: 'unavailable',
      reason: 'no-usage-recorded',
      retryable: true,
    };
  };
}

/** A single task's lifetime usage, with the same accounting as the cost report. */
export function taskUsageReader(dirs: ContextDirs, team: string) {
  const read = sessionUsageReader(dirs);
  const standalone = dirs.standaloneHome
    ? createSessionStore({ home: dirs.standaloneHome })
    : null;
  return (
    id: string,
    provider: string | null,
    created: number,
  ): Usage | null => {
    if (!UUID.test(id) || !Number.isFinite(created)) return null;
    if (standalone?.exists(id)) {
      try {
        const own = standalone.read(id);
        if (own.labels.team !== team || own.entry.provider !== provider)
          return null;
        const usage = Object.values(standaloneUsage(own, null));
        return usage.length ? usage.reduce(addUsage, emptyUsage()) : null;
      } catch {
        return null;
      }
    }
    const record = agentRecord(id, dirs.agentsDir);
    if (
      !record ||
      record.id !== id ||
      record.provider !== provider ||
      (record.labels as { team?: unknown } | undefined)?.team !== team
    )
      return null;
    try {
      const days = read(record, created, null);
      const usage = days && Object.values(days);
      return usage?.length ? usage.reduce(addUsage, emptyUsage()) : null;
    } catch {
      // A rollout can move or disappear while the reader has its old name.
      return null;
    }
  };
}

/**
 * Every session of `team` (its `team` label) active on any of `days` (UTC, in
 * any order), from Paseo's stored agent records and the standalone runtime's
 * session records, with its tokens on those days, or why they cannot be read. Claude Code's transcripts, Codex's rollouts and
 * Antigravity's conversation databases are read; any other harness is listed
 * as unreadable by its name. A readable session with no request on those days
 * is left out. Keyed by agent ID.
 */
export function readSessionTokens(
  dirs: ContextDirs,
  days: string[],
  team: string,
  records?: Record<string, unknown>[],
): Record<string, SessionTokens> {
  const sessions: Record<string, SessionTokens> = {};
  if (!days.length) return sessions;
  const ordered = [...new Set(days)].sort();
  const from = Date.parse(`${ordered[0]}T00:00:00Z`);
  const read = sessionUsageReader(dirs);
  const dir = installationAgents(dirs.agentsDir, dirs.standaloneHome);
  const paseo = records ?? (dir ? agentRecords(dir) : []);
  for (const record of paseo) {
    const id = text(record.id);
    const labels = (record.labels ?? {}) as Record<string, unknown>;
    if (!UUID.test(id) || labels.team !== team) continue;
    const created = Date.parse(text(record.createdAt)) || 0;
    const active =
      Date.parse(text(record.lastActivityAt) || text(record.updatedAt)) ||
      Infinity;
    const activeDays = ordered.filter((day) => {
      const start = Date.parse(`${day}T00:00:00Z`);
      return created < start + 86_400_000 && active >= start;
    });
    if (!activeDays.length) continue;
    const role = text(labels.role) || 'unlabelled';
    const provider = text(record.provider) || 'unknown harness';
    const usage = read(record, from, ordered);
    if (!usage) {
      sessions[id] = {
        role,
        provider,
        unreadable: {
          reason: Object.hasOwn(MISSING, provider)
            ? MISSING[provider as keyof typeof MISSING]
            : provider,
          days: activeDays,
        },
      };
      continue;
    }
    // A session that made no request on those days adds nothing: left out.
    if (Object.keys(usage).length)
      sessions[id] = { role, provider, days: usage };
  }
  for (const record of standaloneRecords(dirs.standaloneHome)) {
    if (record.labels.team !== team || !record.turns) continue;
    const created = Date.parse(record.createdAt) || 0;
    const active = Date.parse(record.lastActivityAt) || Infinity;
    const activeDays = ordered.filter((day) => {
      const start = Date.parse(`${day}T00:00:00Z`);
      return created < start + 86_400_000 && active >= start;
    });
    if (!activeDays.length) continue;
    const role = record.labels.role || 'unlabelled';
    const provider = record.entry.provider;
    const usage = standaloneUsage(record, ordered);
    if (Object.keys(usage).length)
      sessions[record.id] = {
        role,
        provider,
        runtime: 'standalone',
        days: usage,
      };
    // No counts kept, or none whole on a day it was active: unknown, not zero.
    else if (
      !record.tokens ||
      activeDays.some((day) => Object.hasOwn(record.tokens!, day))
    )
      sessions[record.id] = {
        role,
        provider,
        runtime: 'standalone',
        unreadable: { reason: STANDALONE_MISSING, days: activeDays },
      };
  }
  return sessions;
}
