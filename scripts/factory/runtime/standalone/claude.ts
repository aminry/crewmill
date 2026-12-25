// The standalone runtime's Claude Code adapter (docs/plans/easy-setup-and-runtimes.md,
// "Turns"): the argument list of one turn, and what the turn's streamed JSON
// output says happened. A turn is `claude -p --output-format stream-json`,
// the prompt on standard input, the provider session fixed with
// `--session-id` on the first turn and resumed with `--resume` after it, and
// only the role's MCP servers (`--strict-mcp-config --mcp-config <file>`).
import type { Runner } from '../../runner.ts';
import { RuntimeError, type SessionEntrySpec } from '../runtime.ts';
import type { RoleConfig } from './roles.ts';

export interface TurnInput {
  /** The provider's session ID, fixed by the runtime when the session starts. */
  providerSessionId: string;
  /** Whether the CLI has recorded the session, so the turn resumes it. */
  resume: boolean;
  entry: SessionEntrySpec;
  title?: string;
  /** The role's `--mcp-config` file. */
  mcpConfigPath: string;
  role: RoleConfig;
}

export interface TurnResult {
  isError: boolean;
  /**
   * The provider session's cost so far (`total_cost_usd`): after `--resume`
   * it counts every earlier turn too, a stopped one's included.
   */
  sessionCostUsd: number;
  subtype?: string;
  text?: string;
  errors: string[];
}

/** What a turn's output says, read from its stream of JSON lines. */
export interface TurnReading {
  /** The CLI started the session (its `init` event), so it has recorded it. */
  sawInit: boolean;
  providerSessionId?: string;
  /** The MCP servers the CLI loaded, by name, from its `init` event. */
  mcpServers?: string[];
  /** The turn's `result` event, or none when the CLI ended before it. */
  result?: TurnResult;
  /** The assistant's text, in order. */
  texts: string[];
}

/** What one line of a turn's output shows a person following the session. */
export type FeedItem =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; detail?: string };

export interface Availability {
  available: boolean;
  reason?: string;
}

/** One provider CLI as the supervisor runs it. */
export interface ProviderAdapter {
  readonly provider: string;
  readonly command: string;
  /** Why this CLI cannot run an entry, or null when it can. */
  entryRefusal(entry: SessionEntrySpec): string | null;
  turnArgs(input: TurnInput): string[];
  readOutput(text: string): TurnReading;
  /** What one complete output line shows as it streams (`crewmill chat`). */
  feedItems(line: string): FeedItem[];
  /** The environment of a turn, from the supervisor's own and the session's. */
  turnEnv(
    base: NodeJS.ProcessEnv,
    session: Record<string, string>,
  ): NodeJS.ProcessEnv;
  available(run: Runner): Availability;
}

/** Claude Code's `--permission-mode` choices, and the old name of `manual`. */
const PERMISSION_MODES: Record<string, string> = {
  acceptEdits: 'acceptEdits',
  auto: 'auto',
  bypassPermissions: 'bypassPermissions',
  default: 'manual',
  dontAsk: 'dontAsk',
  manual: 'manual',
  plan: 'plan',
};

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,99}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Variables that tell a Claude Code process it runs inside another one; a
 * supervisor started from a Claude Code shell must not pass them on.
 */
const NESTING = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
];

function refuse(message: string): never {
  throw new RuntimeError(message, { reason: 'invalid-shape' });
}

/** Why Claude Code cannot run an entry, or null when it can. */
export function claudeEntryRefusal(entry: SessionEntrySpec): string | null {
  if (entry.provider !== 'claude')
    return `the Claude Code adapter does not run provider ${entry.provider}`;
  if (entry.model !== undefined && !MODEL.test(entry.model))
    return `invalid model ${JSON.stringify(entry.model)}`;
  if (entry.thinking !== undefined && !EFFORTS.includes(entry.thinking))
    return `Claude Code has no effort ${JSON.stringify(entry.thinking)} (${EFFORTS.join(', ')})`;
  if (entry.mode !== undefined && !Object.hasOwn(PERMISSION_MODES, entry.mode))
    return `Claude Code has no permission mode ${JSON.stringify(entry.mode)}`;
  return null;
}

/** The exact argument list of one Claude Code turn; the prompt goes on standard input. */
export function claudeTurnArgs(input: TurnInput): string[] {
  const refusal = claudeEntryRefusal(input.entry);
  if (refusal) refuse(refusal);
  if (!UUID.test(input.providerSessionId))
    refuse('the provider session ID must be a UUID');
  const { entry, role } = input;
  const tools = (flag: string, list: string[]) =>
    list.length ? [flag, ...list] : [];
  return [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    ...(input.resume
      ? ['--resume', input.providerSessionId]
      : ['--session-id', input.providerSessionId]),
    ...(entry.model === undefined ? [] : ['--model', entry.model]),
    ...(entry.thinking === undefined ? [] : ['--effort', entry.thinking]),
    ...(entry.mode === undefined
      ? []
      : ['--permission-mode', PERMISSION_MODES[entry.mode]!]),
    ...(input.title && !input.resume && !/[\n\r]/.test(input.title)
      ? ['--name', input.title]
      : []),
    '--strict-mcp-config',
    '--mcp-config',
    input.mcpConfigPath,
    ...tools('--allowed-tools', role.allowedTools),
    ...tools('--disallowed-tools', role.disallowedTools),
  ];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read a turn's stream-json output; a line that is not JSON is skipped. */
export function readClaudeOutput(text: string): TurnReading {
  const reading: TurnReading = { sawInit: false, texts: [] };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(event)) continue;
    if (event.type === 'system' && event.subtype === 'init') {
      reading.sawInit = true;
      if (typeof event.session_id === 'string')
        reading.providerSessionId = event.session_id;
      if (Array.isArray(event.mcp_servers))
        reading.mcpServers = event.mcp_servers.flatMap((server: unknown) =>
          isObject(server) && typeof server.name === 'string'
            ? [server.name]
            : [],
        );
    } else if (event.type === 'assistant' && isObject(event.message)) {
      const content = event.message.content;
      if (Array.isArray(content))
        for (const block of content)
          if (
            isObject(block) &&
            block.type === 'text' &&
            typeof block.text === 'string' &&
            block.text.trim()
          )
            reading.texts.push(block.text);
    } else if (event.type === 'result') {
      if (typeof event.session_id === 'string' && reading.sawInit)
        reading.providerSessionId = event.session_id;
      const cost = event.total_cost_usd;
      reading.result = {
        isError: event.is_error === true,
        sessionCostUsd:
          typeof cost === 'number' && Number.isFinite(cost) ? cost : 0,
        ...(typeof event.subtype === 'string'
          ? { subtype: event.subtype }
          : {}),
        ...(typeof event.result === 'string' ? { text: event.result } : {}),
        errors: Array.isArray(event.errors)
          ? event.errors.filter(
              (error: unknown): error is string => typeof error === 'string',
            )
          : [],
      };
    }
  }
  return reading;
}

/** The input field a tool call is best named by, in order. */
const TOOL_DETAIL = ['command', 'file_path', 'path', 'pattern', 'url', 'query'];

/**
 * What one stream-json line shows as it streams: each assistant text block,
 * and each tool call by its name and its main input (a Bash command, a file).
 */
export function claudeFeedItems(line: string): FeedItem[] {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return [];
  }
  if (
    !isObject(event) ||
    event.type !== 'assistant' ||
    !isObject(event.message) ||
    !Array.isArray(event.message.content)
  )
    return [];
  return event.message.content.flatMap((block: unknown): FeedItem[] => {
    if (!isObject(block)) return [];
    if (
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.trim()
    )
      return [{ kind: 'text', text: block.text }];
    if (block.type !== 'tool_use' || typeof block.name !== 'string') return [];
    const input = isObject(block.input) ? block.input : {};
    const detail = TOOL_DETAIL.map((key) => input[key]).find(
      (value): value is string => typeof value === 'string' && !!value.trim(),
    );
    return [
      { kind: 'tool', name: block.name, ...(detail ? { detail } : {}) },
    ];
  });
}

export const claudeAdapter: ProviderAdapter = {
  provider: 'claude',
  command: 'claude',
  entryRefusal: claudeEntryRefusal,
  turnArgs: claudeTurnArgs,
  readOutput: readClaudeOutput,
  feedItems: claudeFeedItems,
  turnEnv(base, session) {
    const env: NodeJS.ProcessEnv = { ...base, ...session };
    for (const name of NESTING) delete env[name];
    return env;
  },
  available(run) {
    const result = run('claude', ['auth', 'status'], { timeoutMs: 30_000 });
    if (result.code !== 0 && !result.stdout.trim())
      return {
        available: false,
        reason:
          result.code === 127 || /ENOENT|not found/i.test(result.stderr)
            ? 'the claude CLI is not installed'
            : `claude auth status failed (exit ${result.code})`,
      };
    let status: unknown;
    try {
      status = JSON.parse(result.stdout);
    } catch {
      return { available: false, reason: 'claude auth status was not JSON' };
    }
    return isObject(status) && status.loggedIn === true
      ? { available: true }
      : { available: false, reason: 'the claude CLI is not logged in' };
  },
};
