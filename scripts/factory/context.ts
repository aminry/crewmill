// The size of an agent's context window, read from its own transcript.
//
// `paseo inspect --json` has no context size (its LastUsage holds cumulative
// token counts), and no Paseo command prints the daemon's
// `contextWindowUsedTokens`. The transcript Claude Code writes is local and
// carries the last request's input, cache read and cache creation counts.
// Codex records the last request's input count, including cached input.
//
// Read-only, and every path is built from validated parts: the agent ID and the
// session ID must be UUIDs, and the file's real path must sit under the
// provider's transcript directory.
// Anything missing or odd gives null: the caller says "unmeasured", it never
// guesses.
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** How much of the transcript's end is read: the last assistant line is near it. */
export const TAIL_BYTES = 1024 * 1024;
/**
 * The most that is read when the tail holds no context: the window grows by 4
 * until one is found, up to this. Past it the context is unmeasured (null).
 */
export const MAX_TAIL_BYTES = 16 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ContextDirs {
  /** ~/.paseo/agents: one folder per working directory, one <agent id>.json per agent. */
  agentsDir: string;
  /** ~/.claude/projects: one folder per working directory, one <session id>.jsonl per session. */
  projectsDir: string;
  /** $CODEX_HOME/sessions (or ~/.codex/sessions): dated rollout files. */
  codexSessionsDir: string;
  /** Where Codex moves an archived thread's rollout; beside `codexSessionsDir` when absent. */
  codexArchivedDir?: string;
  /** Antigravity's conversation databases, one <cascade id>.db each; none read when absent. */
  antigravityDirs?: string[];
  /** The installation home whose standalone runtime session records are read; none when absent. */
  standaloneHome?: string;
}

export function defaultContextDirs(home = homedir()): ContextDirs {
  const codex = process.env.CODEX_HOME || join(home, '.codex');
  return {
    agentsDir: join(home, '.paseo', 'agents'),
    projectsDir: join(home, '.claude', 'projects'),
    codexSessionsDir: join(codex, 'sessions'),
    codexArchivedDir: join(codex, 'archived_sessions'),
    // The CLI's (what Paseo runs), then the editor's.
    antigravityDirs: [
      join(home, '.gemini', 'antigravity-cli', 'conversations'),
      join(home, '.gemini', 'antigravity', 'conversations'),
    ],
  };
}

function names(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** The agent's stored record, by ID, from whichever folder holds it. */
export function agentRecord(
  agentId: string,
  agentsDir: string,
): Record<string, unknown> | null {
  for (const folder of names(agentsDir)) {
    const file = join(agentsDir, folder, `${agentId}.json`);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Every stored agent record, from every folder: the records that parse. */
export function agentRecords(agentsDir: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const folder of names(agentsDir))
    for (const name of names(join(agentsDir, folder))) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(
          readFileSync(join(agentsDir, folder, name), 'utf8'),
        ) as unknown;
        if (parsed && typeof parsed === 'object')
          records.push(parsed as Record<string, unknown>);
      } catch {
        // A record being rewritten, or not a record: not one.
      }
    }
  return records;
}

/** The ID a harness keeps a Paseo session under. */
export function harnessSession(record: Record<string, unknown>): string {
  const persistence = (record.persistence ?? {}) as {
    sessionId?: unknown;
    metadata?: {
      pluginProviderPersistence?: { data?: { sessionId?: unknown } };
    };
  };
  const plugin =
    persistence.metadata?.pluginProviderPersistence?.data?.sessionId;
  if (typeof plugin === 'string' && UUID.test(plugin)) return plugin;
  const own = persistence.sessionId;
  return typeof own === 'string' && UUID.test(own) ? own : '';
}

/** The file's real path when it is a file under `base`, else null. */
export function confinedTranscript(file: string, base: string): string | null {
  try {
    const real = realpathSync(file);
    const realBase = realpathSync(base);
    return real.startsWith(`${realBase}/`) && statSync(real).isFile()
      ? real
      : null;
  } catch {
    return null;
  }
}

/** Claude writes one transcript in the project folder for the working directory. */
export function claudeTranscriptPath(
  sessionId: string,
  cwd: unknown,
  projectsDir: string,
): string | null {
  let base: string;
  try {
    base = realpathSync(projectsDir);
  } catch {
    return null;
  }
  const folders: string[] = [];
  // Claude Code names the folder after the working directory, every
  // non-alphanumeric character replaced by a dash; the readdir search below
  // covers any other spelling.
  if (typeof cwd === 'string') folders.push(cwd.replace(/[^A-Za-z0-9]/g, '-'));
  for (const folder of names(projectsDir))
    if (!folders.includes(folder)) folders.push(folder);
  for (const folder of folders) {
    const file = confinedTranscript(
      join(base, folder, `${sessionId}.jsonl`),
      base,
    );
    if (file) return file;
  }
  return null;
}

function dateDirectories(dir: string, pattern: RegExp): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

/** Codex writes rollout-<timestamp>-<session id>.jsonl under YYYY/MM/DD. */
function codexTranscriptPath(
  sessionId: string,
  sessionsDir: string,
): string | null {
  let base: string;
  try {
    base = realpathSync(sessionsDir);
  } catch {
    return null;
  }
  const days = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/].reduce(
    (folders, pattern) =>
      folders.flatMap((dir) => dateDirectories(dir, pattern)),
    [base],
  );
  for (const day of days) {
    for (const name of names(day)) {
      if (!name.startsWith('rollout-') || !name.endsWith(`-${sessionId}.jsonl`))
        continue;
      const file = confinedTranscript(join(day, name), base);
      if (file) return file;
    }
  }
  return null;
}

/** The last `bytes` of a file, from a line start; `whole` when that is all of it. */
function tail(
  file: string,
  bytes: number,
): { lines: string[]; whole: boolean } {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const got = readSync(
        fd,
        buffer,
        read,
        buffer.length - read,
        start + read,
      );
      if (got <= 0) break;
      read += got;
    }
    const lines = buffer.subarray(0, read).toString('utf8').split('\n');
    // A cut tail starts mid-line: that first piece is never a whole record.
    return { lines: start > 0 ? lines.slice(1) : lines, whole: start === 0 };
  } finally {
    closeSync(fd);
  }
}

/** A token count: a non-negative safe integer, 0 when absent, null when odd. */
export const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : value === undefined
      ? 0
      : null;

/** The input used by the Claude request that produced this assistant message. */
function claudeLineContext(line: string): number | undefined {
  if (!line.startsWith('{')) return;
  let parsed: {
    isSidechain?: unknown;
    message?: { role?: unknown; model?: unknown; usage?: unknown };
  };
  try {
    parsed = JSON.parse(line) as typeof parsed;
  } catch {
    return;
  }
  const message = parsed.message;
  if (
    parsed.isSidechain === true ||
    message?.role !== 'assistant' ||
    message.model === '<synthetic>' ||
    !message.usage ||
    typeof message.usage !== 'object'
  )
    return;
  const usage = message.usage as Record<string, unknown>;
  const parts = [
    count(usage.input_tokens),
    count(usage.cache_read_input_tokens),
    count(usage.cache_creation_input_tokens),
  ];
  if (parts.some((part) => part === null)) return;
  const total = (parts as number[]).reduce((sum, part) => sum + part, 0);
  return total > 0 ? total : undefined;
}

/** A Codex request's input, or null after compaction until a fresh request measures it. */
function codexLineContext(line: string): number | null | undefined {
  if (!line.startsWith('{')) return;
  let event: {
    type?: unknown;
    payload?: {
      type?: unknown;
      info?: { last_token_usage?: { input_tokens?: unknown } };
    };
  };
  try {
    event = JSON.parse(line) as typeof event;
  } catch {
    return;
  }
  if (event.type === 'compacted') return null;
  if (event.type !== 'event_msg' || event.payload?.type !== 'token_count')
    return;
  const input = count(event.payload.info?.last_token_usage?.input_tokens);
  return input !== null && input > 0 ? input : undefined;
}

/** The agent's context size in tokens, or null when it cannot be read. */
export function transcriptContext(
  agentId: string,
  dirs: ContextDirs = defaultContextDirs(),
): number | null {
  if (!UUID.test(agentId)) return null;
  const record = agentRecord(agentId, dirs.agentsDir);
  if (!record || (record.provider !== 'claude' && record.provider !== 'codex'))
    return null;
  const persistence = record.persistence as
    { sessionId?: unknown } | null | undefined;
  const sessionId = persistence?.sessionId;
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return null;
  const codex = record.provider === 'codex';
  const file = codex
    ? codexTranscriptPath(sessionId, dirs.codexSessionsDir)
    : claudeTranscriptPath(sessionId, record.cwd, dirs.projectsDir);
  const readLine = codex ? codexLineContext : claudeLineContext;
  if (!file) return null;
  try {
    // The newest context in the end of the file. A large last line, or a large
    // tool result with short hook and snapshot lines after it, can leave none
    // in the tail: read more of the end, 4x at a time, up to MAX_TAIL_BYTES.
    // The window always ends at the end of the file, so the first assistant
    // line found, from the end, is the newest one in it.
    for (let bytes = TAIL_BYTES; bytes <= MAX_TAIL_BYTES; bytes *= 4) {
      const { lines, whole } = tail(file, bytes);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const context = readLine(lines[index]!);
        if (context !== undefined) return context;
      }
      if (whole) break;
    }
  } catch {
    return null;
  }
  return null;
}
