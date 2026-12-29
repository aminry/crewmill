// The standalone runtime's Codex adapter (docs/plans/easy-setup-and-runtimes.md,
// "Turns"). A turn is `codex exec --json`, its prompt on standard input (`-`);
// the first turn's `thread.started` event names the thread, and every later
// turn is `codex exec resume --json <thread>`. Codex takes no session ID up
// front, so the record holds the thread's ID only once a turn has started it.
//
// - `--ignore-user-config` leaves out the operator's own `config.toml` (its MCP
//   servers, profiles and model), so a turn gets only its role's MCP servers,
//   passed as one `-c mcp_servers={...}` table; the login stays in CODEX_HOME.
// - An entry's mode maps to Codex's sandbox and approval settings, as `-c`
//   values since `exec resume` takes no `--sandbox` flag. Paseo's mode IDs:
//   `auto` runs in the workspace-write sandbox and asks for no approval (no one
//   answers one in a turn); `auto-review` routes approval requests through
//   Codex's own reviewer, as `--approve-for-me` does; `full-access` runs with
//   no sandbox and no approvals.
// - `-o <turn folder>/last-message.txt` keeps the turn's last message, and its
//   path on the command line marks the process as the session's turn.
// - Codex reports tokens, not dollars: a turn's cost is its `turn.completed`
//   usage (that turn's own) at list price; a stopped turn has none.
import { join } from 'node:path';
import type { SessionEntrySpec } from '../runtime.ts';
import { standardListPrice } from '../../prices.ts';
import {
  CODEX_QUESTIONS_OFF,
  detailOf,
  isObject,
  jsonLine,
  jsonLines,
  MODEL,
  refuse,
  tokens,
  toolListRefusal,
  UUID,
  versionIn,
  withoutNesting,
  type FeedItem,
  type FeedReader,
  type ProviderAdapter,
  type TurnInput,
  type TurnReading,
} from './adapter.ts';
import type { RoleConfig } from './roles.ts';

const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];

/** Each Paseo Codex mode as Codex's own flags and settings. */
const MODES: Record<string, string[]> = {
  auto: [
    '-c',
    'sandbox_mode="workspace-write"',
    '-c',
    'approval_policy="never"',
  ],
  'auto-review': [
    '-c',
    'sandbox_mode="workspace-write"',
    '-c',
    'approval_policy="on-request"',
    '-c',
    'approvals_reviewer="auto_review"',
  ],
  'full-access': ['--dangerously-bypass-approvals-and-sandbox'],
};

/** Why Codex cannot run an entry, or null when it can. */
export function codexEntryRefusal(entry: SessionEntrySpec): string | null {
  if (entry.provider !== 'codex')
    return `the Codex adapter does not run provider ${entry.provider}`;
  if (entry.model !== undefined && !MODEL.test(entry.model))
    return `invalid model ${JSON.stringify(entry.model)}`;
  if (entry.thinking !== undefined && !EFFORTS.includes(entry.thinking))
    return `Codex has no reasoning effort ${JSON.stringify(entry.thinking)} (${EFFORTS.join(', ')})`;
  if (entry.mode !== undefined && !Object.hasOwn(MODES, entry.mode))
    return `Codex has no mode ${JSON.stringify(entry.mode)} (${Object.keys(MODES).join(', ')})`;
  return null;
}

/** A TOML basic string (JSON's escapes are TOML's). */
const tomlString = (value: string) => JSON.stringify(value);

function stringTable(value: unknown): string | null {
  if (!isObject(value)) return null;
  const pairs: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return null;
    pairs.push(`${tomlString(key)}=${tomlString(item)}`);
  }
  return `{${pairs.join(',')}}`;
}

/**
 * One MCP server, from the roles file's Claude Code shape, as a Codex
 * `mcp_servers` entry in TOML, or the reason Codex cannot take it.
 */
function codexServer(
  name: string,
  config: Record<string, unknown>,
): { toml: string } | { refusal: string } {
  const fields: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    const odd = () => ({
      refusal: `MCP server ${name} has a ${key} Codex cannot take`,
    });
    switch (key) {
      case 'type':
        if (value !== 'stdio' && value !== 'http')
          return {
            refusal: `MCP server ${name} is ${JSON.stringify(value)}; Codex takes stdio and http servers`,
          };
        break;
      case 'command':
      case 'url':
        if (typeof value !== 'string') return odd();
        fields.push(`${key}=${tomlString(value)}`);
        break;
      case 'args':
        if (
          !Array.isArray(value) ||
          value.some((item) => typeof item !== 'string')
        )
          return odd();
        fields.push(`args=[${(value as string[]).map(tomlString).join(',')}]`);
        break;
      case 'env':
      case 'headers': {
        const table = stringTable(value);
        if (table === null) return odd();
        fields.push(`${key === 'headers' ? 'http_headers' : 'env'}=${table}`);
        break;
      }
      default:
        return odd();
    }
  }
  return { toml: `${name}={${fields.join(',')}}` };
}

/** The role's MCP servers as one `mcp_servers` TOML table, or the reason Codex cannot take one. */
export function codexMcpServers(
  role: RoleConfig,
): { toml: string } | { refusal: string } {
  const servers: string[] = [];
  for (const [name, config] of Object.entries(role.mcpServers)) {
    const server = codexServer(name, config);
    if ('refusal' in server) return server;
    servers.push(server.toml);
  }
  return { toml: `mcp_servers={${servers.join(',')}}` };
}

/** Why Codex cannot give a role its configuration, or null when it can. */
export function codexRoleRefusal(role: RoleConfig): string | null {
  const servers = codexMcpServers(role);
  return (
    toolListRefusal('Codex', role) ??
    ('refusal' in servers ? servers.refusal : null)
  );
}

/** The exact argument list of one Codex turn; the prompt goes on standard input. */
export function codexTurnArgs(input: TurnInput): string[] {
  const refusal =
    codexEntryRefusal(input.entry) ?? codexRoleRefusal(input.role);
  if (refusal) refuse(refusal);
  if (input.resume && !UUID.test(input.providerSessionId))
    refuse('the Codex thread ID must be a UUID');
  const { entry } = input;
  const servers = codexMcpServers(input.role) as { toml: string };
  return [
    'exec',
    ...(input.resume ? ['resume'] : []),
    '--json',
    '--ignore-user-config',
    ...(input.unattended ? ['-c', CODEX_QUESTIONS_OFF] : []),
    '--skip-git-repo-check',
    ...(entry.model === undefined ? [] : ['-m', entry.model]),
    ...(entry.thinking === undefined
      ? []
      : ['-c', `model_reasoning_effort=${tomlString(entry.thinking)}`]),
    ...(entry.mode === undefined ? [] : MODES[entry.mode]!),
    '-c',
    servers.toml,
    '-o',
    join(input.turnFolder, 'last-message.txt'),
    ...(input.resume ? [input.providerSessionId] : []),
    '-',
  ];
}

/**
 * A turn's usage at list price on its UTC day. Codex counts cached and written
 * input inside `input_tokens` (tokens.ts), and its turn's usage is that turn's
 * own.
 */
function usagePrice(
  model: string | undefined,
  usage: unknown,
  day: string,
): number {
  if (!model || !isObject(usage)) return 0;
  const all = tokens(usage.input_tokens);
  const read = tokens(usage.cached_input_tokens);
  const write = tokens(usage.cache_write_input_tokens);
  return (
    standardListPrice(
      model,
      {
        input: Math.max(0, all - read - write),
        write5m: write,
        write1h: 0,
        read,
        output: tokens(usage.output_tokens),
      },
      day,
    ) ?? 0
  );
}

/** Read a turn's `--json` output; a line that is not JSON is skipped. */
export function readCodexOutput(
  text: string,
  entry: SessionEntrySpec,
  day: string,
): TurnReading {
  const reading: TurnReading = { sawInit: false, texts: [] };
  for (const event of jsonLines(text)) {
    if (event.type === 'thread.started') {
      if (typeof event.thread_id === 'string' && UUID.test(event.thread_id)) {
        reading.sawInit = true;
        reading.providerSessionId = event.thread_id;
      }
    } else if (event.type === 'item.completed' && isObject(event.item)) {
      const { item } = event;
      if (
        item.type === 'agent_message' &&
        typeof item.text === 'string' &&
        item.text.trim()
      )
        reading.texts.push(item.text);
    } else if (event.type === 'turn.completed') {
      reading.turnCostUsd =
        (reading.turnCostUsd ?? 0) + usagePrice(entry.model, event.usage, day);
      reading.result = {
        isError: false,
        errors: [],
        ...(reading.texts.length ? { text: reading.texts.at(-1)! } : {}),
      };
    } else if (event.type === 'turn.failed') {
      const message =
        isObject(event.error) && typeof event.error.message === 'string'
          ? event.error.message
          : '';
      reading.result = {
        isError: true,
        subtype: 'turn.failed',
        errors: message ? [message] : [],
      };
    }
  }
  return reading;
}

/** The keys of a Codex tool item that say what it is about, in order. */
const CODEX_DETAIL = ['command', 'query', 'path'];

/**
 * A reader of a Codex turn's `--json` events as they stream: each agent
 * message once complete, and each command, file change, MCP tool call or
 * web search as it starts (or, for one seen only complete, then).
 */
export function codexFeedReader(): FeedReader {
  const shown = new Set<string>();
  return (line) => {
    const event = jsonLine(line);
    if (
      !event ||
      (event.type !== 'item.started' && event.type !== 'item.completed') ||
      !isObject(event.item)
    )
      return [];
    const { item } = event;
    if (item.type === 'agent_message')
      return event.type === 'item.completed' &&
        typeof item.text === 'string' &&
        item.text.trim()
        ? [{ kind: 'text', text: item.text }]
        : [];
    // Reasoning is not shown, and an error item is a warning the turn's own
    // result reports when it matters.
    if (
      item.type === 'reasoning' ||
      item.type === 'error' ||
      typeof item.type !== 'string'
    )
      return [];
    const id = typeof item.id === 'string' ? item.id : undefined;
    if (id && shown.has(id)) return [];
    if (id) shown.add(id);
    const name =
      item.type === 'mcp_tool_call' &&
      typeof item.server === 'string' &&
      typeof item.tool === 'string'
        ? `${item.server}.${item.tool}`
        : item.type;
    const changed = Array.isArray(item.changes)
      ? item.changes
          .map((change) => (isObject(change) ? change.path : undefined))
          .filter((path): path is string => typeof path === 'string')
          .join(', ')
      : '';
    const detail = detailOf(item, CODEX_DETAIL) ?? (changed || undefined);
    const shownItem: FeedItem = {
      kind: 'tool',
      name,
      ...(detail ? { detail } : {}),
    };
    return [shownItem];
  };
}

export const codexAdapter: ProviderAdapter = {
  provider: 'codex',
  command: 'codex',
  version: versionIn,
  knownVersions: ['0.171'],
  fixesSessionId: false,
  entryRefusal: codexEntryRefusal,
  roleRefusal: codexRoleRefusal,
  hostRefusal: () => null,
  sessionUnknown: (errors, sessionId) =>
    errors.includes(`no rollout found for thread id ${sessionId}`),
  turnArgs: codexTurnArgs,
  turnInput: (prompt) => prompt,
  readOutput: readCodexOutput,
  feedReader: codexFeedReader,
  turnEnv: withoutNesting,
  available(run) {
    const result = run('codex', ['login', 'status'], { timeoutMs: 30_000 });
    const said = `${result.stdout}\n${result.stderr}`;
    if (result.code === 127 || /ENOENT|command not found/i.test(result.stderr))
      return { available: false, reason: 'the codex CLI is not installed' };
    return result.code === 0 &&
      /\blogged in\b/i.test(said) &&
      !/\bnot logged in\b/i.test(said)
      ? { available: true }
      : { available: false, reason: 'the codex CLI is not logged in' };
  },
};
