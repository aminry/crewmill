// The standalone runtime's Antigravity adapter (docs/plans/easy-setup-and-runtimes.md,
// "Turns"): the factory's Gemini route (and its Antigravity Claude one) runs on
// Google's Antigravity CLI, `agy`. A turn is `agy -p= --input-format
// stream-json --output-format stream-json`, its prompt one `user` message on
// standard input; the first turn's `init` event names the conversation, and
// every later turn resumes it with `--conversation <id>`. Antigravity takes no
// conversation ID up front, so the record holds it only once a turn started it.
//
// - `--no-server` runs the turn in its own process (an embedded language
//   server), never in a shared CLI server outside the turn's process group.
// - An entry's mode is Paseo's Antigravity mode: `accept-edits`, `auto` and
//   `plan` are `--mode`, and `full-access` is `--dangerously-skip-permissions`.
//   Only the agent's mode changes: in print mode the permission mode stays
//   `request-review` with no one to ask, and a shell command still ran in
//   every mode, so none of them restricts what a turn runs.
// - `--log-file <turn folder>/cli.log` keeps the CLI's own log with the turn,
//   and its path on the command line marks the process as the session's turn.
// - Antigravity reads MCP servers only from the operator's own configuration
//   (the global `~/.gemini/config/mcp_config.json` and each plugin's), with no
//   flag to replace them for one turn. So it runs no turn while that
//   configuration names any server, which a turn would load with the
//   operator's credentials, and it refuses a role that names its own servers
//   (or Claude Code tool lists) instead of running it without them.
// - Antigravity reports tokens, not dollars: a turn's cost is its usage (that
//   turn's own; `input_tokens` holds the cache reads) at list price. A turn
//   stopped by a signal still ends with a `result` that carries its usage.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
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

const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Each Paseo Antigravity mode as `agy`'s flags. */
const MODES: Record<string, string[]> = {
  default: [],
  'accept-edits': ['--mode', 'accept-edits'],
  auto: ['--mode', 'auto'],
  plan: ['--mode', 'plan'],
  'full-access': ['--dangerously-skip-permissions'],
};

/** Why Antigravity cannot run an entry, or null when it can. */
export function antigravityEntryRefusal(
  entry: SessionEntrySpec,
): string | null {
  if (entry.provider !== 'antigravity')
    return `the Antigravity adapter does not run provider ${entry.provider}`;
  if (entry.model !== undefined && !MODEL.test(entry.model))
    return `invalid model ${JSON.stringify(entry.model)}`;
  if (entry.thinking !== undefined && !EFFORTS.includes(entry.thinking))
    return `Antigravity has no effort ${JSON.stringify(entry.thinking)} (${EFFORTS.join(', ')})`;
  if (entry.mode !== undefined && !Object.hasOwn(MODES, entry.mode))
    return `Antigravity has no mode ${JSON.stringify(entry.mode)} (${Object.keys(MODES).join(', ')})`;
  return null;
}

/** Why Antigravity cannot give a role its configuration, or null when it can. */
export function antigravityRoleRefusal(role: RoleConfig): string | null {
  if (Object.keys(role.mcpServers).length)
    return 'Antigravity takes MCP servers only from the operator’s own mcp_config.json, not a role’s; give the role no mcpServers to run it on Antigravity';
  return toolListRefusal('Antigravity', role);
}

/** The exact argument list of one Antigravity turn; the prompt goes on standard input. */
export function antigravityTurnArgs(input: TurnInput): string[] {
  const refusal =
    antigravityEntryRefusal(input.entry) ?? antigravityRoleRefusal(input.role);
  if (refusal) refuse(refusal);
  if (input.resume && !UUID.test(input.providerSessionId))
    refuse('the Antigravity conversation ID must be a UUID');
  const { entry } = input;
  return [
    '--no-server',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    ...(entry.model === undefined ? [] : ['--model', entry.model]),
    ...(entry.thinking === undefined ? [] : ['--effort', entry.thinking]),
    ...(entry.mode === undefined ? [] : MODES[entry.mode]!),
    ...(input.resume ? ['--conversation', input.providerSessionId] : []),
    '--log-file',
    join(input.turnFolder, 'cli.log'),
    // Print mode with no prompt of its own: the turn is the message on stdin.
    '-p=',
  ];
}

/** The turn's standard input: its prompt as one stream-json `user` message. */
export const antigravityTurnInput = (prompt: string) =>
  `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`;

/** A turn's (or a step's) usage at list price on its UTC day; `input_tokens` holds the cache reads. */
function usagePrice(
  model: string | undefined,
  usage: unknown,
  day: string,
): number {
  if (!model || !isObject(usage)) return 0;
  const read = tokens(usage.cache_read_tokens);
  return (
    standardListPrice(
      model,
      {
        input: Math.max(0, tokens(usage.input_tokens) - read),
        write5m: 0,
        write1h: 0,
        read,
        // Output counts the thinking (total = input + output).
        output: tokens(usage.output_tokens),
      },
      day,
    ) ?? 0
  );
}

/** Read a turn's stream-json output; a line that is not JSON is skipped. */
export function readAntigravityOutput(
  text: string,
  entry: SessionEntrySpec,
  day: string,
): TurnReading {
  const reading: TurnReading = { sawInit: false, texts: [] };
  // Each agent response's text, by step, until the step is done.
  const pending = new Map<number, string>();
  let stepsCost: number | undefined;
  for (const event of jsonLines(text)) {
    if (event.event === 'init') {
      if (
        typeof event.conversation_id === 'string' &&
        UUID.test(event.conversation_id)
      ) {
        reading.sawInit = true;
        reading.providerSessionId = event.conversation_id;
      }
    } else if (event.event === 'step_update' && isObject(event.step_update)) {
      const step = event.step_update;
      const index = typeof step.step_index === 'number' ? step.step_index : -1;
      if (step.step_type === 'agent_response') {
        if (typeof step.text_delta === 'string')
          pending.set(index, (pending.get(index) ?? '') + step.text_delta);
        if (step.state === 'DONE') {
          const said = pending.get(index)?.trim();
          if (said) reading.texts.push(said);
          pending.delete(index);
        }
      }
      if (step.state === 'DONE' && isObject(step.usage))
        stepsCost = (stepsCost ?? 0) + usagePrice(entry.model, step.usage, day);
    } else if (event.event === 'result' && isObject(event.result)) {
      const result = event.result;
      const failed = result.status !== 'SUCCESS';
      reading.result = {
        isError: failed,
        ...(typeof result.status === 'string'
          ? { subtype: result.status.toLowerCase() }
          : {}),
        ...(typeof result.response === 'string' && result.response.trim()
          ? { text: result.response.trim() }
          : {}),
        errors:
          failed && typeof result.error === 'string' && result.error
            ? [result.error]
            : [],
      };
      if (isObject(result.usage))
        reading.turnCostUsd = usagePrice(entry.model, result.usage, day);
    }
  }
  // A response cut off by a signal still said what it said.
  for (const said of pending.values())
    if (said.trim()) reading.texts.push(said.trim());
  if (reading.turnCostUsd === undefined && stepsCost !== undefined)
    reading.turnCostUsd = stepsCost;
  return reading;
}

/** The MCP server names in one Antigravity `mcp_config.json`, or why it cannot be read. */
function configuredServers(path: string): string[] | { unreadable: string } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    // No file, or a plugin entry that is a file rather than a folder (such as
    // `.DS_Store`), names no server.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    return { unreadable: (error as NodeJS.ErrnoException).code ?? 'error' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { unreadable: 'not valid JSON' };
  }
  if (!isObject(parsed)) return { unreadable: 'not a JSON object' };
  const servers = parsed.mcpServers;
  if (servers === undefined) return [];
  if (!isObject(servers)) return { unreadable: 'mcpServers is not an object' };
  return Object.keys(servers);
}

/**
 * Why no Antigravity turn may run in this home: the operator's own MCP
 * configuration names servers (or cannot be read), and every turn would load
 * them. It fails closed: a file it cannot read refuses as one with servers.
 */
export function antigravityServersRefusal(
  home: string | undefined,
  accountHome: () => string = () => userInfo().homedir,
): string | null {
  // With no HOME, agy finds its configuration in the account's own home.
  const config = join(home || accountHome(), '.gemini', 'config');
  const files = [join(config, 'mcp_config.json')];
  let plugins: string[] = [];
  try {
    plugins = readdirSync(join(config, 'plugins'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      return `Antigravity's plugin folder ${join(config, 'plugins')} cannot be read, so the MCP servers its turns would load are unknown`;
  }
  for (const plugin of plugins.sort())
    files.push(join(config, 'plugins', plugin, 'mcp_config.json'));
  const found: string[] = [];
  for (const file of files) {
    const servers = configuredServers(file);
    if (!Array.isArray(servers))
      return `Antigravity's ${file} cannot be read (${servers.unreadable}), so the MCP servers its turns would load are unknown`;
    if (servers.length) found.push(`${file}: ${servers.join(', ')}`);
  }
  return found.length
    ? `Antigravity would load the operator's own MCP servers into every turn (${found.join('; ')}); the standalone runtime runs no Antigravity turn until they are removed (agy mcp remove <name>)`
    : null;
}

/**
 * Whether Antigravity has a sign-in in this home: its token file. Any `agy`
 * command but `--version` writes its state folders into an empty home, so
 * nothing runs it in a home with no sign-in.
 */
export function hasAntigravityLogin(home: string | undefined): boolean {
  if (!home) return false;
  try {
    const token = statSync(
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    );
    return token.isFile() && token.size > 0;
  } catch {
    return false;
  }
}

/**
 * A reader of an Antigravity turn's stream-json events as they stream: each
 * agent response once its step is done (its text comes in deltas), and each
 * tool step by its tool's name as it starts.
 */
export function antigravityFeedReader(): FeedReader {
  const pending = new Map<number, string>();
  const tools = new Set<number>();
  return (line) => {
    const event = jsonLine(line);
    if (!event || event.event !== 'step_update' || !isObject(event.step_update))
      return [];
    const step = event.step_update;
    const index = typeof step.step_index === 'number' ? step.step_index : -1;
    if (step.step_type === 'agent_response') {
      if (typeof step.text_delta === 'string')
        pending.set(index, (pending.get(index) ?? '') + step.text_delta);
      if (step.state !== 'DONE') return [];
      const said = pending.get(index)?.trim();
      pending.delete(index);
      return said ? [{ kind: 'text', text: said }] : [];
    }
    if (step.step_type !== 'tool' || tools.has(index)) return [];
    tools.add(index);
    const name = typeof step.tool_name === 'string' ? step.tool_name : 'tool';
    const detail = detailOf(step, ['command', 'path', 'query']);
    const item: FeedItem = {
      kind: 'tool',
      name,
      ...(detail ? { detail } : {}),
    };
    return [item];
  };
}

export const antigravityAdapter: ProviderAdapter = {
  provider: 'antigravity',
  command: 'agy',
  version: versionIn,
  knownVersions: ['1.6'],
  fixesSessionId: false,
  entryRefusal: antigravityEntryRefusal,
  roleRefusal: antigravityRoleRefusal,
  hostRefusal: (env) => antigravityServersRefusal(env.HOME),
  sessionUnknown: (errors, sessionId) =>
    errors.includes(`conversation "${sessionId}" not found`),
  turnArgs: antigravityTurnArgs,
  turnInput: antigravityTurnInput,
  readOutput: readAntigravityOutput,
  feedReader: antigravityFeedReader,
  turnEnv: withoutNesting,
  available(run, env) {
    const refusal = antigravityServersRefusal(env.HOME);
    if (refusal) return { available: false, reason: refusal };
    if (!hasAntigravityLogin(env.HOME))
      return { available: false, reason: 'the agy CLI is not signed in' };
    // `agy usage` reads the account's quota, and asks to sign in without one.
    const result = run('agy', ['usage'], { timeoutMs: 30_000 });
    if (result.code === 127 || /ENOENT|command not found/i.test(result.stderr))
      return { available: false, reason: 'the agy CLI is not installed' };
    const said = `${result.stdout}\n${result.stderr}`;
    if (/sign in/i.test(said))
      return { available: false, reason: 'the agy CLI is not signed in' };
    return result.code === 0 && /Limit Remaining/i.test(said)
      ? { available: true }
      : {
          available: false,
          reason: `agy usage failed (exit ${result.code})`,
        };
  },
};
