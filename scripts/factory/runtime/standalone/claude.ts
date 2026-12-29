// The standalone runtime's Claude Code adapter (docs/plans/easy-setup-and-runtimes.md,
// "Turns"): the argument list of one turn, and what the turn's streamed JSON
// output says happened. A turn is `claude -p --output-format stream-json`,
// the prompt on standard input, the provider session fixed with
// `--session-id` on the first turn and resumed with `--resume` after it, and
// only the role's MCP servers (`--strict-mcp-config --mcp-config <file>`).
import type { SessionEntrySpec } from '../runtime.ts';
import {
  CLAUDE_QUESTION,
  detailOf,
  isObject,
  jsonLine,
  jsonLines,
  MODEL,
  refuse,
  UUID,
  versionIn,
  withoutNesting,
  type FeedItem,
  type ProviderAdapter,
  type TurnInput,
  type TurnReading,
} from './adapter.ts';
import type { ModelTotals, QuotaReading, QuotaWindow } from './usage.ts';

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
    ...tools(
      '--disallowed-tools',
      input.unattended
        ? [...new Set([...role.disallowedTools, CLAUDE_QUESTION])]
        : role.disallowedTools,
    ),
  ];
}

const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : null;

/**
 * `modelUsage` by model: each model's tokens by billing class and cost. A
 * model whose counts are not whole numbers is left out, not counted as zero.
 */
export function readModelUsage(
  value: unknown,
): Record<string, ModelTotals> | undefined {
  if (!isObject(value)) return undefined;
  const models: Record<string, ModelTotals> = {};
  for (const [model, raw] of Object.entries(value)) {
    if (!isObject(raw) || !model) continue;
    const input = tokenCount(raw.inputTokens);
    const output = tokenCount(raw.outputTokens);
    const cacheRead = tokenCount(raw.cacheReadInputTokens);
    const written = tokenCount(raw.cacheCreationInputTokens ?? 0);
    if (input === null || output === null || cacheRead === null) continue;
    if (written === null) continue;
    const write1h = tokenCount(raw.cacheCreationEphemeral1hInputTokens ?? 0);
    const split5m = tokenCount(raw.cacheCreationEphemeral5mInputTokens);
    if (write1h === null || write1h > written) continue;
    // Without the split, a cache write is priced as the 5-minute one.
    const write5m =
      split5m === null ? written - write1h : Math.min(split5m, written);
    const cost = raw.costUSD;
    models[model] = {
      input,
      cacheWrite5m: write5m,
      cacheWrite1h: write1h,
      cacheRead,
      output,
      ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
        ? { costUsd: cost }
        : {}),
    };
  }
  return models;
}

/** Claude Code's names of the account-wide windows; a per-model one gives no quota reading. */
const WINDOWS: Record<string, QuotaWindow['window']> = {
  five_hour: '5-hour',
  seven_day: 'weekly',
};

const epochTime = (value: unknown): string | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? new Date(value * 1000).toISOString()
    : undefined;

/** A `rate_limit_event`'s windows and refusal; null when it names none. */
export function readRateLimit(
  info: unknown,
  observedAt?: string,
): QuotaReading | null {
  if (!isObject(info)) return null;
  const windows: QuotaWindow[] = [];
  const add = (name: unknown, used: unknown, resets: unknown) => {
    const window = typeof name === 'string' ? WINDOWS[name] : undefined;
    const resetsAt = epochTime(resets);
    if (
      !window ||
      !resetsAt ||
      typeof used !== 'number' ||
      !Number.isFinite(used) ||
      used < 0 ||
      windows.some((one) => one.window === window)
    )
      return;
    // The CLI gives a share (0.49); a reading keeps a percentage, to 0.1.
    windows.push({
      window,
      usedPct: Math.round(Math.min(used, 1) * 1000) / 10,
      resetsAt,
    });
  };
  if (isObject(info.unifiedWindows))
    for (const [name, one] of Object.entries(info.unifiedWindows))
      if (isObject(one)) add(name, one.utilization, one.resetsAt);
  // Every refusal binds the account until its reset, whatever window it names
  // (a per-model one such as `seven_day_opus`, or one the factory does not
  // know): the same refusal's wording binds it on Paseo, and a refusal read
  // as room would start sessions only to be refused. Only an account-wide
  // window gives a quota reading.
  const rejected = info.status === 'rejected';
  const refused =
    rejected && typeof info.rateLimitType === 'string'
      ? WINDOWS[info.rateLimitType]
      : undefined;
  // A refusal at a window's limit is that window used up.
  if (refused) {
    const at = windows.findIndex((one) => one.window === refused);
    if (at >= 0) windows.splice(at, 1);
    add(info.rateLimitType, 1, info.resetsAt);
  } else add(info.rateLimitType, info.utilization, info.resetsAt);
  if (!windows.length && !rejected) return null;
  const resetsAt = epochTime(info.resetsAt);
  return {
    ...(observedAt ? { observedAt } : {}),
    windows,
    ...(rejected ? { rejected: resetsAt ? { resetsAt } : {} } : {}),
  };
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
    } else if (event.type === 'rate_limit_event') {
      const at =
        typeof event.written_at === 'string' &&
        Number.isFinite(Date.parse(event.written_at))
          ? new Date(event.written_at).toISOString()
          : undefined;
      const quota = readRateLimit(event.rate_limit_info, at);
      if (quota) reading.quota = quota;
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
      const models = readModelUsage(event.modelUsage);
      reading.result = {
        isError: event.is_error === true,
        sessionCostUsd:
          typeof cost === 'number' && Number.isFinite(cost) ? cost : 0,
        ...(models ? { modelUsage: models } : {}),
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

/** The input keys that say what a Claude Code tool call is about, in order. */
const TOOL_DETAIL = ['command', 'file_path', 'path', 'pattern', 'url', 'query'];

/**
 * What one stream-json line shows as it streams: each assistant text block,
 * and each tool call by its name and main input. Claude Code writes a whole
 * message per line, so the reader keeps no state.
 */
export function claudeFeedItems(line: string): FeedItem[] {
  const event = jsonLine(line);
  if (
    !event ||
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
    const detail = detailOf(block.input, TOOL_DETAIL);
    return [{ kind: 'tool', name: block.name, ...(detail ? { detail } : {}) }];
  });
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
  feedReader: () => claudeFeedItems,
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
