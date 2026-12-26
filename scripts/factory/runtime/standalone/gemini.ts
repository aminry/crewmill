// The standalone runtime's Gemini CLI adapter (docs/plans/easy-setup-and-runtimes.md,
// "Turns"): Google's Gemini CLI, `gemini`, which is not Antigravity's `agy`. A
// turn is `gemini --output-format stream-json`, its prompt on standard input
// (a CLI whose standard input and output are not a terminal runs headless);
// the runtime fixes the session with `--session-id` on the first turn and
// resumes it with `--resume <id>` after it, as Claude Code's adapter does.
//
// - An entry's mode is the CLI's own approval mode, by the IDs its ACP mode
//   list (and so Paseo) uses: `default`, `autoEdit`, `yolo` and `plan`, each
//   passed as `--approval-mode`. Headless, a tool that would ask for approval
//   is refused, so `default` and `plan` run no shell command unless a policy
//   allows it: since `--skip-trust` trusts the worktree, the workspace's own
//   Gemini CLI settings and policies apply to the turn and can allow one.
// - `--skip-trust` trusts the session's worktree for the turn: in a folder it
//   does not trust, the CLI runs no headless turn at all, starts no MCP
//   server, and holds every approval mode at `default`.
// - A role gets exactly its own MCP servers. `--extensions none` loads no
//   extension (each may bring servers of its own), `--allowed-mcp-server-names`
//   names only the role's servers (`""` names none: the CLI then starts no
//   server), and the CLI's system settings, which take precedence over the
//   operator's user and the workspace's settings, are the session's role file
//   (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`), so a server the operator names the
//   same is the role's. That file replaces the operator's own system settings
//   and system defaults for the turn, so the adapter runs no turn while the
//   operator has either.
// - `--policy <turn folder>` loads the turn's folder as a policy folder, which
//   holds no `.toml` file and so adds no rule; its path on the command line
//   marks the process as the session's turn.
// - The CLI takes no effort per turn: its chat models think at their own
//   default (`thinkingLevel` HIGH on Gemini 3), so an entry may name `high` or
//   no effort, and another is refused rather than run at a different one.
// - The Gemini CLI reports tokens, not dollars: a turn's cost is its `result`
//   stats (that process's own, which a resumed headless turn does not carry
//   over) at list price, per model. A turn stopped by a signal still ends with
//   a `result` that carries its stats.
import { statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { SessionEntrySpec } from '../runtime.ts';
import { standardListPrice } from '../../prices.ts';
import {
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

/** Each approval mode, by its ACP ID, as the CLI's `--approval-mode` value. */
const MODES: Record<string, string> = {
  default: 'default',
  autoEdit: 'auto_edit',
  yolo: 'yolo',
  plan: 'plan',
};

/** The only effort the CLI's chat models run at. */
const EFFORT = 'high';

/** Why the Gemini CLI cannot run an entry, or null when it can. */
export function geminiEntryRefusal(entry: SessionEntrySpec): string | null {
  if (entry.provider !== 'gemini')
    return `the Gemini CLI adapter does not run provider ${entry.provider}`;
  if (entry.model !== undefined && !MODEL.test(entry.model))
    return `invalid model ${JSON.stringify(entry.model)}`;
  if (entry.thinking !== undefined && entry.thinking !== EFFORT)
    return `the Gemini CLI takes no effort per turn and runs its models at ${EFFORT}, so it cannot run effort ${JSON.stringify(entry.thinking)}`;
  if (entry.mode !== undefined && !Object.hasOwn(MODES, entry.mode))
    return `the Gemini CLI has no approval mode ${JSON.stringify(entry.mode)} (${Object.keys(MODES).join(', ')})`;
  return null;
}

const stringMap = (value: unknown) =>
  isObject(value) && Object.values(value).every((v) => typeof v === 'string');

/**
 * Why the CLI cannot take one MCP server from the roles file's Claude Code
 * shape as it is, or null: the role file is the CLI's system settings file, so
 * every key must be one the CLI's own server settings take the same way.
 */
function serverRefusal(
  name: string,
  config: Record<string, unknown>,
): string | null {
  // `mcp.serverCommand` in the operator's settings names a server `mcp`.
  if (name === 'mcp')
    return 'MCP server mcp has the name the Gemini CLI gives the operator’s mcp.serverCommand; give it another name';
  for (const [key, value] of Object.entries(config)) {
    const odd = `the Gemini CLI cannot take MCP server ${name}’s ${key}`;
    switch (key) {
      case 'type':
        if (value !== 'stdio' && value !== 'http' && value !== 'sse')
          return `MCP server ${name} is ${JSON.stringify(value)}; the Gemini CLI takes stdio, http and sse servers`;
        break;
      case 'command':
      case 'url':
        if (typeof value !== 'string') return odd;
        break;
      case 'args':
        if (
          !Array.isArray(value) ||
          value.some((item) => typeof item !== 'string')
        )
          return odd;
        break;
      case 'env':
      case 'headers':
        if (!stringMap(value)) return odd;
        break;
      default:
        return odd;
    }
  }
  return null;
}

/** Why the Gemini CLI cannot give a role its configuration, or null when it can. */
export function geminiRoleRefusal(role: RoleConfig): string | null {
  const tools = toolListRefusal('the Gemini CLI', role);
  if (tools) return tools;
  for (const [name, config] of Object.entries(role.mcpServers)) {
    const refusal = serverRefusal(name, config);
    if (refusal) return refusal;
  }
  return null;
}

/** The exact argument list of one Gemini CLI turn; the prompt goes on standard input. */
export function geminiTurnArgs(input: TurnInput): string[] {
  const refusal =
    geminiEntryRefusal(input.entry) ?? geminiRoleRefusal(input.role);
  if (refusal) refuse(refusal);
  const id = input.providerSessionId;
  if ((input.resume || id) && !UUID.test(id))
    refuse('the Gemini CLI session ID must be a UUID');
  const { entry } = input;
  return [
    '--output-format',
    'stream-json',
    '--skip-trust',
    '--extensions',
    'none',
    '--allowed-mcp-server-names',
    Object.keys(input.role.mcpServers).join(','),
    ...(entry.model === undefined ? [] : ['--model', entry.model]),
    ...(entry.mode === undefined
      ? []
      : ['--approval-mode', MODES[entry.mode]!]),
    // A session whose ID was forgotten (`sessionUnknown`) starts a new one,
    // and its first turn's `init` event names it.
    ...(input.resume ? ['--resume', id] : id ? ['--session-id', id] : []),
    '--policy',
    input.turnFolder,
  ];
}

/** The turn's own variables: the role's servers as the CLI's system settings. */
export const geminiTurnVariables = (input: TurnInput) => ({
  GEMINI_CLI_SYSTEM_SETTINGS_PATH: input.mcpConfigPath,
});

/**
 * A turn's environment: the supervisor's and the session's, without nesting,
 * and without the variable that would decide the worktree's trust in place of
 * `--skip-trust`. The operator's own system settings path stays for the host
 * check; the turn's own variable replaces it (`geminiTurnVariables`).
 */
export function geminiTurnEnv(
  base: NodeJS.ProcessEnv,
  session: Record<string, string>,
): NodeJS.ProcessEnv {
  const env = withoutNesting(base, session);
  delete env.GEMINI_CLI_TRUST_WORKSPACE;
  return env;
}

/**
 * The operator's system files a turn would drop: the system settings, which the
 * role's file replaces, and the system defaults when the CLI finds them beside
 * the system settings (`GEMINI_CLI_SYSTEM_DEFAULTS_PATH` set keeps them).
 */
export function geminiSystemFiles(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const settings =
    env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ||
    (platform === 'darwin'
      ? '/Library/Application Support/GeminiCli/settings.json'
      : platform === 'win32'
        ? 'C:\\ProgramData\\gemini-cli\\settings.json'
        : '/etc/gemini-cli/settings.json');
  return env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH
    ? [settings]
    : [settings, join(dirname(settings), 'system-defaults.json')];
}

/**
 * Why no Gemini CLI turn may run here: a turn's system settings are its role's
 * file, which would replace the operator's own system settings or defaults
 * (an administrator's choices among them). It fails closed: a path it cannot
 * check refuses as one that is there.
 */
export function geminiSystemFilesRefusal(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const found = geminiSystemFiles(env, platform).filter((path) => {
    try {
      statSync(path);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  });
  return found.length
    ? `the Gemini CLI's system settings (${found.join(', ')}) would be left out of each turn, whose system settings are its role's; the standalone runtime runs no Gemini CLI turn while they are there`
    : null;
}

function nonEmptyFile(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size > 2;
  } catch {
    return false;
  }
}

/**
 * Whether the Gemini CLI has a sign-in in this home: an API key in the
 * environment, or its Google sign-in files under `GEMINI_CLI_HOME` (the
 * CLI's own home, when set) or `home`.
 */
export function hasGeminiLogin(
  env: NodeJS.ProcessEnv,
  home: string | undefined,
): 'api-key' | 'google' | null {
  if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim())
    return 'api-key';
  const root = env.GEMINI_CLI_HOME || home;
  if (!root) return null;
  return nonEmptyFile(join(root, '.gemini', 'oauth_creds.json')) ||
    nonEmptyFile(join(root, '.gemini', 'google_accounts.json'))
    ? 'google'
    : null;
}

/**
 * One model's stats at list price on the turn's UTC day. `input_tokens` is the prompt with its
 * cached part, and the output the CLI reports leaves out the thinking, which
 * Google bills as output: the total less the prompt is the output billed (with
 * any tool-use prompt, priced as output here).
 */
function modelPrice(model: string, stats: unknown, day: string): number {
  if (!isObject(stats)) return 0;
  const prompt = tokens(stats.input_tokens);
  const read = Math.min(tokens(stats.cached), prompt);
  const output = Math.max(
    tokens(stats.output_tokens),
    tokens(stats.total_tokens) - prompt,
  );
  return (
    standardListPrice(
      model,
      { input: prompt - read, write5m: 0, write1h: 0, read, output },
      day,
    ) ?? 0
  );
}

/** A `result` event's stats at list price on the turn's UTC day, by the models it names. */
function statsPrice(stats: unknown, day: string): number | undefined {
  if (!isObject(stats) || !isObject(stats.models)) return undefined;
  return Object.entries(stats.models).reduce(
    (sum, [model, one]) => sum + modelPrice(model, one, day),
    0,
  );
}

/**
 * Read a turn's stream-json output, its tokens priced on `day`, the UTC day
 * the turn ended; a line that is not JSON is skipped.
 */
export function readGeminiOutput(text: string, day: string): TurnReading {
  const reading: TurnReading = { sawInit: false, texts: [] };
  // The assistant's text comes in deltas until a tool call or the result.
  let said = '';
  const flush = () => {
    if (said.trim()) reading.texts.push(said.trim());
    said = '';
  };
  const errors: string[] = [];
  for (const event of jsonLines(text)) {
    if (event.type === 'init') {
      if (typeof event.session_id === 'string' && UUID.test(event.session_id)) {
        reading.sawInit = true;
        reading.providerSessionId = event.session_id;
      }
    } else if (event.type === 'message') {
      if (event.role === 'assistant' && typeof event.content === 'string')
        said += event.content;
    } else if (event.type === 'tool_use') {
      flush();
    } else if (event.type === 'error') {
      if (
        event.severity === 'error' &&
        typeof event.message === 'string' &&
        event.message
      )
        errors.push(event.message);
    } else if (event.type === 'result') {
      flush();
      const failed = event.status !== 'success';
      const message =
        isObject(event.error) && typeof event.error.message === 'string'
          ? event.error.message
          : '';
      reading.result = {
        isError: failed,
        ...(typeof event.status === 'string' ? { subtype: event.status } : {}),
        ...(reading.texts.length ? { text: reading.texts.at(-1)! } : {}),
        errors: failed ? [...errors, ...(message ? [message] : [])] : [],
      };
      const cost = statsPrice(event.stats, day);
      if (cost !== undefined) reading.turnCostUsd = cost;
    }
  }
  // A response cut off before its result still said what it said.
  flush();
  return reading;
}

/** The keys of a Gemini CLI tool call that say what it is about, in order. */
const GEMINI_DETAIL = [
  'command',
  'file_path',
  'dir_path',
  'path',
  'pattern',
  'query',
  'url',
];

/**
 * A reader of a Gemini CLI turn's stream-json events as they stream: the
 * assistant's text once a tool call or the result ends it (it comes in
 * deltas), and each tool call by its tool's name as it starts.
 */
export function geminiFeedReader(): FeedReader {
  let said = '';
  const flush = (): FeedItem[] => {
    const text = said.trim();
    said = '';
    return text ? [{ kind: 'text', text }] : [];
  };
  return (line) => {
    const event = jsonLine(line);
    if (!event) return [];
    if (event.type === 'message') {
      if (event.role === 'assistant' && typeof event.content === 'string')
        said += event.content;
      return [];
    }
    if (event.type === 'result') return flush();
    if (event.type !== 'tool_use') return [];
    const name = typeof event.tool_name === 'string' ? event.tool_name : 'tool';
    const detail = detailOf(event.parameters, GEMINI_DETAIL);
    return [...flush(), { kind: 'tool', name, ...(detail ? { detail } : {}) }];
  };
}

export const geminiAdapter: ProviderAdapter = {
  provider: 'gemini',
  command: 'gemini',
  version: versionIn,
  // No version has passed the CLI contract test yet, so the doctor reports
  // every installed one as a version the adapter does not know.
  knownVersions: [],
  fixesSessionId: true,
  entryRefusal: geminiEntryRefusal,
  roleRefusal: geminiRoleRefusal,
  hostRefusal: (env) => geminiSystemFilesRefusal(env),
  sessionUnknown: (errors, sessionId) =>
    errors.includes(`Invalid session identifier "${sessionId}"`) ||
    errors.includes('Error resuming session: No previous sessions found'),
  turnArgs: geminiTurnArgs,
  turnVariables: geminiTurnVariables,
  turnInput: (prompt) => prompt,
  readOutput: (text, _entry, day) => readGeminiOutput(text, day),
  feedReader: geminiFeedReader,
  turnEnv: geminiTurnEnv,
  available(run, env) {
    const refusal = geminiSystemFilesRefusal(env);
    if (refusal) return { available: false, reason: refusal };
    const result = run('gemini', ['--version'], { timeoutMs: 30_000 });
    if (result.code === 127 || /ENOENT|command not found/i.test(result.stderr))
      return { available: false, reason: 'the gemini CLI is not installed' };
    if (result.code !== 0)
      return {
        available: false,
        reason: `gemini --version failed (exit ${result.code})`,
      };
    return hasGeminiLogin(env, env.HOME || userInfo().homedir)
      ? { available: true }
      : {
          available: false,
          reason:
            'the gemini CLI is not signed in (run gemini to sign in, or set GEMINI_API_KEY)',
        };
  },
};
