// The standalone runtime's Claude Code adapter (docs/plans/easy-setup-and-runtimes.md,
// "Turns"): the argument list of one turn, and what the turn's streamed JSON
// output says happened. A turn is `claude -p --output-format stream-json`,
// the prompt on standard input, the provider session fixed with
// `--session-id` on the first turn and resumed with `--resume` after it, and
// only the role's MCP servers (`--strict-mcp-config --mcp-config <file>`).
import type { SessionEntrySpec } from '../runtime.ts';
import {
  isObject,
  jsonLines,
  MODEL,
  refuse,
  UUID,
  versionIn,
  withoutNesting,
  type ProviderAdapter,
  type TurnInput,
  type TurnReading,
} from './adapter.ts';

export type {
  Availability,
  ProviderAdapter,
  TurnInput,
  TurnReading,
  TurnResult,
} from './adapter.ts';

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

/** Read a turn's stream-json output; a line that is not JSON is skipped. */
export function readClaudeOutput(text: string): TurnReading {
  const reading: TurnReading = { sawInit: false, texts: [] };
  for (const event of jsonLines(text)) {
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

export const claudeAdapter: ProviderAdapter = {
  provider: 'claude',
  command: 'claude',
  version: versionIn,
  knownVersions: ['2.1'],
  fixesSessionId: true,
  entryRefusal: claudeEntryRefusal,
  roleRefusal: () => null,
  hostRefusal: () => null,
  turnArgs: claudeTurnArgs,
  turnInput: (prompt) => prompt,
  readOutput: readClaudeOutput,
  turnEnv: withoutNesting,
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
