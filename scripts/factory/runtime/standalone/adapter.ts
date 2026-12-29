// What the standalone runtime's supervisor needs from one provider CLI
// (docs/plans/easy-setup-and-runtimes.md, "Turns"): the argument list and
// standard input of one turn, what the turn's output says happened, the
// environment it runs in, whether the CLI can run on this Mac, and the CLI
// versions the adapter was checked against (its contract test).
import type { Runner } from '../../runner.ts';
import { RuntimeError, type SessionEntrySpec } from '../runtime.ts';
import type { RoleConfig } from './roles.ts';
import type { ModelTotals, QuotaReading } from './usage.ts';

// Passed on every process launch, including Paseo's provider commands.
export const CODEX_QUESTIONS_OFF =
  'tools.experimental_request_user_input.enabled=false';
export const CLAUDE_QUESTION = 'AskUserQuestion';

export interface TurnInput {
  /**
   * The provider's session ID: fixed by the runtime when the session starts
   * for a CLI that takes one (`fixesSessionId`), and otherwise read from the
   * first turn's output; '' until then.
   */
  providerSessionId: string;
  /** Whether the CLI has recorded the session, so the turn resumes it. */
  resume: boolean;
  /** Factory builders and reviewers have nobody to answer a dialog, even on resume. */
  unattended?: boolean;
  entry: SessionEntrySpec;
  title?: string;
  /** The role's `--mcp-config` file (Claude Code's shape), in the session folder. */
  mcpConfigPath: string;
  /**
   * The turn's own folder, in the session folder: a CLI that writes a file of
   * its own for the turn writes it here, and the path on its command line
   * marks the process as the session's.
   */
  turnFolder: string;
  role: RoleConfig;
  /** Private allow-list sentinel for a Gemini turn with no servers. */
  geminiServerPrefix?: string;
}

export interface TurnResult {
  isError: boolean;
  /**
   * The provider session's cost so far, for a CLI that reports one (Claude
   * Code's `total_cost_usd`): after a resume it counts every earlier turn too,
   * a stopped one's included. Absent for a CLI that reports its turn's tokens.
   */
  sessionCostUsd?: number;
  /**
   * The provider session's tokens so far by model, by billing class, for a
   * CLI that reports them (Claude Code's `modelUsage`): like the session's
   * cost, they count every earlier turn after a resume.
   */
  modelUsage?: Record<string, ModelTotals>;
  subtype?: string;
  text?: string;
  errors: string[];
}

/** What a turn's output says, read from its stream of JSON lines. */
export interface TurnReading {
  /** The CLI started the session (its first event), so it has recorded it. */
  sawInit: boolean;
  providerSessionId?: string;
  /** The MCP servers the CLI loaded, by name, when its output says. */
  mcpServers?: string[];
  /** The turn's end event, or none when the CLI ended before it. */
  result?: TurnResult;
  /**
   * The turn's own cost, for a CLI that reports tokens and no dollars: its
   * tokens at list price (prices.ts). Absent when the output says nothing of it.
   */
  turnCostUsd?: number;
  /** The assistant's text, in order. */
  texts: string[];
  /** The turn's last quota reading, when the CLI gave one (Claude Code's `rate_limit_event`). */
  quota?: QuotaReading;
}

/** What a person following a session sees of a turn's output (`crewmill chat`). */
export type FeedItem =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; detail?: string };

/**
 * Reads one turn's output a complete line at a time, in order, into what it
 * shows as it streams; a fresh reader per turn, since a CLI may spread one
 * text over several lines.
 */
export type FeedReader = (line: string) => FeedItem[];

/** An input's first nonblank string among `keys`: what a tool call is about. */
export function detailOf(
  input: unknown,
  keys: readonly string[],
): string | undefined {
  if (!isObject(input)) return undefined;
  return keys
    .map((key) => input[key])
    .find(
      (value): value is string => typeof value === 'string' && !!value.trim(),
    );
}

/** A line as JSON, or null when it is not an object. */
export function jsonLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export interface Availability {
  available: boolean;
  reason?: string;
}

/** One provider CLI as the supervisor runs it. */
export interface ProviderAdapter {
  /** The provider of the reviewed entries this adapter runs (`entry.provider`). */
  readonly provider: string;
  readonly command: string;
  /** What `--version` prints, read as `major.minor.patch`, or null. */
  version(text: string): string | null;
  /**
   * The `major.minor` lines of the CLI this adapter was checked against with
   * the CLI contract test; the doctor reports an installed version outside them.
   */
  readonly knownVersions: readonly string[];
  /**
   * Whether the runtime fixes the provider's session ID before the first turn
   * (a CLI that takes one); otherwise the first turn's output names it.
   */
  readonly fixesSessionId: boolean;
  /** Why this CLI cannot run an entry, or null when it can. */
  entryRefusal(entry: SessionEntrySpec): string | null;
  /** Why this CLI cannot give a role what the roles file says, or null when it can. */
  roleRefusal(role: RoleConfig): string | null;
  /**
   * Why this CLI cannot run any turn on this Mac, from what it would load
   * beyond the role's own configuration, or null when it can. It runs before
   * `available`'s login check and before every turn.
   */
  hostRefusal(env: NodeJS.ProcessEnv): string | null;
  /**
   * Whether a resumed turn's errors say the CLI has no record of this provider
   * session (a thread named before it was ever written), so resuming it again
   * cannot work; absent for a CLI whose session ID the runtime fixes.
   */
  sessionUnknown?(errors: string, sessionId: string): boolean;
  turnArgs(input: TurnInput): string[];
  /**
   * Variables the turn's CLI gets beyond `turnEnv`'s, from the turn itself (a
   * file of the session's that the CLI reads through a variable, not a flag).
   * Absent for a CLI that needs none.
   */
  turnVariables?(input: TurnInput): Record<string, string>;
  /** The turn's standard input, from its prompt. */
  turnInput(prompt: string): string;
  /**
   * Read a turn's output; `day` is the UTC day (`YYYY-MM-DD`) the turn ended,
   * which prices its tokens and keeps them in the session record.
   */
  readOutput(text: string, entry: SessionEntrySpec, day: string): TurnReading;
  /** A reader of one turn's output for a person following it. */
  feedReader(): FeedReader;
  /** The environment of a turn, from the supervisor's own and the session's. */
  turnEnv(
    base: NodeJS.ProcessEnv,
    session: Record<string, string>,
  ): NodeJS.ProcessEnv;
  available(run: Runner, env: NodeJS.ProcessEnv): Availability;
}

export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,99}$/;
export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Variables that tell a provider CLI it runs inside another agent's session (a
 * supervisor started from a Claude Code, Codex or Gemini CLI shell has them); no turn
 * passes them on, whatever CLI it runs.
 */
export const NESTING = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_THREAD_ID',
  'GEMINI_CLI_IN_SHELL',
  'GEMINI_CLI_NESTED_SESSION',
];

/** A turn's environment: the supervisor's and the session's, without nesting. */
export function withoutNesting(
  base: NodeJS.ProcessEnv,
  session: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...session };
  for (const name of NESTING) delete env[name];
  return env;
}

export function refuse(message: string): never {
  throw new RuntimeError(message, { reason: 'invalid-shape' });
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Each line of a CLI's JSON-lines output that is a JSON object; other lines are skipped. */
export function jsonLines(text: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (isObject(event)) events.push(event);
  }
  return events;
}

/** The first `major.minor.patch` in a `--version` output, or null. */
export function versionIn(text: string): string | null {
  return /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1] ?? null;
}

/** Whether a version is on one of an adapter's known `major.minor` lines. */
export function knownVersion(
  adapter: Pick<ProviderAdapter, 'knownVersions'>,
  version: string,
): boolean {
  const line = /^(\d+\.\d+)\./.exec(version)?.[1];
  return line !== undefined && adapter.knownVersions.includes(line);
}

/** A turn's tool lists are Claude Code's tool names; another CLI cannot honour them. */
export function toolListRefusal(cli: string, role: RoleConfig): string | null {
  return role.allowedTools.length || role.disallowedTools.length
    ? `${cli} takes no allowedTools or disallowedTools list (they name Claude Code's tools); give the role none to run it on ${cli}`
    : null;
}

/** A whole number of tokens, or 0. */
export const tokens = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
