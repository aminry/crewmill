// The Paseo implementation of AgentRuntime (docs/plans/easy-setup-and-runtimes.md,
// section "The Paseo runtime"). Moves today's read-only `paseo` CLI calls behind
// the runtime interface without changing their argument lists or semantics,
// and starts a session in a local workspace (the setup step's lead).
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import type { RunResult, Runner } from '../runner.ts';
import {
  RuntimeError,
  USAGE_ACCOUNT_NAMES,
  type AccountUsage,
  type AgentRuntime,
  type LateStartScope,
  type ListScope,
  type LogMessage,
  type LogsOptions,
  type RuntimeProject,
  type RuntimeSchedule,
  type RuntimeSession,
  type RuntimeWorkspace,
  type SessionDetail,
  type SessionLogs,
  type SessionSpec,
  type StartedSession,
  type UsageAccountName,
  type UsageWindowName,
  type WorkspaceSpec,
} from './runtime.ts';

/** The plain listing every caller read before (`paseo ls --json --background`). */
export const PASEO_LISTING = ['ls', '--json', '--background'] as const;

/** The same listing across every workspace Paseo records. */
export const PASEO_GLOBAL_LISTING = [...PASEO_LISTING, '--global'] as const;

function requirePositional(value: string, what: string): string {
  if (!value || value.startsWith('-'))
    throw new RuntimeError(`invalid ${what} for paseo command`, {
      reason: 'invalid-shape',
    });
  return value;
}

/** Exact `paseo` argument list for a session listing scope. */
export function paseoListArgs(scope: ListScope = {}): string[] {
  if (scope.lateStarts) {
    if (
      scope.global !== undefined ||
      scope.includeArchived ||
      scope.label !== undefined
    )
      throw new RuntimeError(
        'lateStarts cannot be combined with global, includeArchived, or label',
        { reason: 'invalid-shape' },
      );
    return [...PASEO_LISTING];
  }
  if (scope.label !== undefined) {
    if (scope.includeArchived)
      throw new RuntimeError('label cannot be combined with includeArchived', {
        reason: 'invalid-shape',
      });
    const label = requirePositional(scope.label, 'label');
    return scope.global
      ? ['ls', '--global', '--background', '--label', label, '--json']
      : ['ls', '--background', '--label', label, '--json'];
  }
  if (scope.includeArchived)
    return scope.global
      ? ['ls', '--global', '--all', '--json']
      : ['ls', '--all', '--json'];
  if (scope.global) return [...PASEO_GLOBAL_LISTING];
  return [...PASEO_LISTING];
}

/** Exact `paseo` argument list for inspecting a session. */
export const paseoInspectArgs = (id: string): string[] => [
  'inspect',
  requirePositional(id, 'session id'),
  '--json',
];

/** Exact `paseo` argument list for reading session logs. */
export function paseoLogsArgs(
  id: string,
  tail: number,
  options: LogsOptions = {},
): string[] {
  if (!Number.isInteger(tail) || tail < 0)
    throw new RuntimeError('invalid tail count for paseo logs', {
      reason: 'invalid-shape',
    });
  if (options.filter !== undefined && options.filter !== 'text')
    throw new RuntimeError('invalid filter for paseo logs', {
      reason: 'invalid-shape',
    });
  return [
    'logs',
    requirePositional(id, 'session id'),
    '--tail',
    String(tail),
    ...(options.filter ? ['--filter', options.filter] : []),
    '--json',
  ];
}

/** Exact `paseo` argument list for listing workspaces. */
export const paseoWorkspaceListArgs = (): string[] => [
  'workspace',
  'ls',
  '--json',
  '--background',
];

/** Exact `paseo` argument list for refreshing and reading provider usage. */
export const paseoUsageArgs = (): string[] => [
  'usage',
  'ls',
  '--refresh',
  '--json',
];

/** Exact `paseo` argument list for listing Paseo projects. */
export const paseoProjectListArgs = (): string[] => ['project', 'ls', '--json'];

/** Exact `paseo` argument list for listing Paseo schedules/heartbeats. */
export const paseoScheduleListArgs = (): string[] => [
  'schedule',
  'ls',
  '--all',
  '--json',
];

const LABEL_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const OPTION_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
/** A workspace ID `paseo workspace create --json` returns. */
export const PASEO_WORKSPACE_ID = /^wks_[0-9a-f]+$/;
/** A session ID `paseo run --json` returns. */
export const PASEO_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function requireValue(value: string, what: string, shape: RegExp): string {
  if (!shape.test(value))
    throw new RuntimeError(`invalid ${what} for paseo command`, {
      reason: 'invalid-shape',
    });
  return value;
}

/** One line of text: a title or a label or variable value. */
function requireLine(value: string, what: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new RuntimeError(`invalid ${what} for paseo command`, {
      reason: 'invalid-shape',
    });
  }
  return value;
}

/**
 * Exact `paseo` argument list that opens a local workspace on a folder inside
 * a Paseo project: the same flags, in the same order, as the recycle job's
 * `workspaceArgs`.
 */
export function paseoWorkspaceCreateArgs(spec: WorkspaceSpec): string[] {
  if (spec.isolation !== 'local')
    throw new RuntimeError(
      'Paseo runtime method workspace.create is implemented for local workspaces only',
      { reason: 'not-implemented' },
    );
  if (!spec.path || !isAbsolute(spec.path))
    throw new RuntimeError('a local workspace needs an absolute path', {
      reason: 'invalid-shape',
    });
  return [
    'workspace',
    'create',
    '--isolation',
    'local',
    '--path',
    requireLine(spec.path, 'workspace path'),
    '--project',
    requirePositional(spec.project ?? '', 'project id'),
    '--title',
    requireLine(requirePositional(spec.title ?? '', 'title'), 'title'),
    '--json',
  ];
}

/**
 * Exact `paseo` argument list that starts a session from a spec: an entry of
 * the reviewed table (provider, model, thinking and mode), its workspace, its
 * labels and environment, and the prompt, last.
 */
export function paseoRunArgs(spec: SessionSpec): string[] {
  const { entry } = spec;
  const provider = requireValue(entry.provider, 'provider', PROVIDER_ID);
  const providerText =
    entry.model === undefined
      ? provider
      : `${provider}/${requireValue(entry.model, 'model', OPTION_ID)}`;
  const labels = Object.entries(spec.labels ?? {}).flatMap(([key, value]) => [
    '--label',
    `${requireValue(key, 'label', LABEL_KEY)}=${requireLine(value, 'label value')}`,
  ]);
  const env = Object.entries(spec.env ?? {}).flatMap(([name, value]) =>
    value === undefined
      ? []
      : [
          '--env',
          `${requireValue(name, 'environment variable', ENV_NAME)}=${requireLine(value, 'environment value')}`,
        ],
  );
  return [
    'run',
    '--no-wait',
    '--title',
    requireLine(requirePositional(spec.title ?? spec.role, 'title'), 'title'),
    '--provider',
    providerText,
    ...(entry.thinking === undefined
      ? []
      : ['--thinking', requireValue(entry.thinking, 'thinking', OPTION_ID)]),
    ...(entry.mode === undefined
      ? []
      : ['--mode', requireValue(entry.mode, 'mode', OPTION_ID)]),
    '--workspace',
    requireValue(spec.workspace, 'workspace id', PASEO_WORKSPACE_ID),
    ...labels,
    ...env,
    '--json',
    requirePositional(spec.prompt, 'prompt'),
  ];
}

/** `paseo ls` shortens the home directory to `~`; paths are compared in full. */
export const fullPath = (cwd: string, home = homedir()) =>
  cwd === '~' || cwd.startsWith('~/') ? home + cwd.slice(1) : cwd;

/** Whether a folder is one of the roots or inside one, by real path. */
export function underRoots(path: string, roots: readonly string[]): boolean {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return false;
  }
  return roots.some((root) => {
    let base: string;
    try {
      base = realpathSync(root);
    } catch {
      return false;
    }
    return real === base || real.startsWith(`${base}/`);
  });
}

/**
 * A global session that counts for the scope: it names the team, and its
 * folder is in one of the installation's worktrees.
 */
export function inScope(session: unknown, scope: LateStartScope): boolean {
  if (!session || typeof session !== 'object') return false;
  const { id, cwd, labels } = session as {
    id?: unknown;
    cwd?: unknown;
    labels?: unknown;
  };
  return (
    typeof id === 'string' &&
    typeof cwd === 'string' &&
    !!labels &&
    typeof labels === 'object' &&
    (labels as Record<string, unknown>).team === scope.team &&
    underRoots(fullPath(cwd), scope.roots)
  );
}

const parsedArray = (result: RunResult): unknown[] | null => {
  if (result.code !== 0) return null;
  try {
    const body = JSON.parse(result.stdout) as unknown;
    return Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
};

/**
 * `paseo ls --json --background`, with the sessions of the scope that only
 * `--global` lists added after the plain ones. The answer has the shape of
 * the plain listing's, so a caller reads it as before: a plain listing that
 * fails is returned as it is, and a global one that fails or does not answer
 * with a list leaves the plain one as it is.
 */
export function paseoScopedListing(
  run: Runner,
  scope: LateStartScope,
  options?: Parameters<Runner>[2],
): RunResult {
  const plain = run('paseo', [...PASEO_LISTING], options);
  const local = parsedArray(plain);
  if (!local) return plain;
  const global = parsedArray(run('paseo', [...PASEO_GLOBAL_LISTING], options));
  if (!global) return plain;
  const seen = new Set(
    local.flatMap((one) =>
      one && typeof (one as { id?: unknown }).id === 'string'
        ? [(one as { id: string }).id]
        : [],
    ),
  );
  const added = global.filter(
    (one) => inScope(one, scope) && !seen.has((one as { id: string }).id),
  );
  if (!added.length) return plain;
  return {
    code: 0,
    stdout: JSON.stringify([...local, ...added]),
    stderr: plain.stderr,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asRecord = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};

const FIVE_HOURS = 5 * 60 * 60;
const WEEK = 7 * 24 * 60 * 60;

const accountWindows = {
  session: '5-hour',
  five_hour: '5-hour',
  weekly: 'weekly',
} as const;

const antigravityWindows = {
  'gemini-5h': ['antigravity-gemini', '5-hour'],
  'gemini-weekly': ['antigravity-gemini', 'weekly'],
  '3p-5h': ['antigravity-claude', '5-hour'],
  '3p-weekly': ['antigravity-claude', 'weekly'],
} as const;

function timestamp(value: unknown): string | null {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function parseAccountUsage(value: unknown): AccountUsage | null {
  const { account, window, usedPct, resetsAt, observedAt } = asRecord(value);
  const reset = timestamp(resetsAt);
  const observed = timestamp(observedAt);
  const known = USAGE_ACCOUNT_NAMES.find((name) => name === account);
  if (
    !known ||
    (window !== '5-hour' && window !== 'weekly') ||
    typeof usedPct !== 'number' ||
    !Number.isFinite(usedPct) ||
    usedPct < 0 ||
    usedPct > 100 ||
    !reset ||
    !observed ||
    reset <= observed ||
    Date.parse(reset) - Date.parse(observed) >
      ((window === 'weekly' ? WEEK : FIVE_HOURS) + 60) * 1000
  )
    return null;
  return {
    account: known,
    window,
    usedPct,
    resetsAt: reset,
    observedAt: observed,
  };
}

/** Normalize Paseo's `usage ls --refresh --json` output to factory quota readings. */
export function parsePaseoUsageReports(value: unknown): AccountUsage[] {
  if (!Array.isArray(value)) return [];
  const readings: AccountUsage[] = [];
  for (const item of value) {
    const { sourceId, successfulAt, report } = asRecord(item);
    const { status, windows } = asRecord(report);
    if (status !== 'available' || !Array.isArray(windows)) continue;
    for (const rawWindow of windows) {
      const { id, usedPct, resetsAt, durationSeconds } = asRecord(rawWindow);
      if (typeof id !== 'string') continue;
      let account: UsageAccountName;
      let window: UsageWindowName;
      if (sourceId === 'antigravity' && Object.hasOwn(antigravityWindows, id)) {
        [account, window] =
          antigravityWindows[id as keyof typeof antigravityWindows];
      } else if (
        (sourceId === 'claude' || sourceId === 'codex') &&
        Object.hasOwn(accountWindows, id)
      ) {
        account = sourceId;
        window = accountWindows[id as keyof typeof accountWindows];
      } else {
        continue;
      }
      if (durationSeconds !== (window === 'weekly' ? WEEK : FIVE_HOURS))
        continue;
      const reading = parseAccountUsage({
        account,
        window,
        usedPct,
        resetsAt,
        observedAt: successfulAt,
      });
      if (reading) readings.push(reading);
    }
  }
  return readings;
}

function commandFailed(args: string[], result: RunResult): RuntimeError {
  const request = args.slice(0, 2).join(' ');
  const shown = request.length > 120 ? `${request.slice(0, 117)}...` : request;
  const firstLine = result.stderr.trim().split('\n')[0] ?? '';
  return new RuntimeError(`paseo ${shown} failed: ${firstLine}`.slice(0, 300), {
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    reason: 'command-failed',
  });
}

function parseJson(args: string[], result: RunResult): unknown {
  if (result.code !== 0) throw commandFailed(args, result);
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch {
    throw new RuntimeError(
      `paseo ${args.slice(0, 2).join(' ')} did not return valid JSON`,
      {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        reason: 'invalid-json',
      },
    );
  }
}

function notImplemented(method: string): never {
  throw new RuntimeError(
    `Paseo runtime method ${method} is not yet implemented behind AgentRuntime`,
    { reason: 'not-implemented' },
  );
}

/** Create the Paseo AgentRuntime backed by `run`. */
export function createPaseoRuntime(run: Runner): AgentRuntime {
  const runOptions = (options?: {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  }): Parameters<Runner>[2] =>
    options && (options.timeoutMs !== undefined || options.env !== undefined)
      ? {
          ...(options.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
        }
      : undefined;

  return {
    kind: 'paseo',

    list(scope: ListScope = {}): RuntimeSession[] {
      const options = runOptions(scope);
      const args = paseoListArgs(scope);
      const result = scope.lateStarts
        ? paseoScopedListing(run, scope.lateStarts, options)
        : run('paseo', args, options);
      const body = parseJson(args, result);
      if (!Array.isArray(body))
        throw new RuntimeError(
          `paseo ${args.slice(0, 2).join(' ')} did not return a session list`,
          {
            code: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
            reason: 'invalid-shape',
          },
        );
      return body as RuntimeSession[];
    },

    inspect(id: string): SessionDetail {
      const args = paseoInspectArgs(id);
      const result = run('paseo', args);
      const raw = parseJson(args, result);
      if (!isRecord(raw))
        throw new RuntimeError('paseo inspect did not return an object', {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'invalid-shape',
        });
      const lastUsage = isRecord(raw.LastUsage) ? raw.LastUsage : undefined;
      const contextTokens =
        lastUsage && 'ContextWindowUsedTokens' in lastUsage
          ? lastUsage.ContextWindowUsedTokens
          : lastUsage && 'contextWindowUsedTokens' in lastUsage
            ? lastUsage.contextWindowUsedTokens
            : undefined;
      return {
        ...(typeof raw.Id === 'string' ? { id: raw.Id } : {}),
        ...(typeof raw.Name === 'string' ? { name: raw.Name } : {}),
        ...(typeof raw.Status === 'string' ? { status: raw.Status } : {}),
        ...(typeof raw.Mode === 'string' ? { mode: raw.Mode } : {}),
        ...(typeof raw.Model === 'string' ? { model: raw.Model } : {}),
        ...(typeof raw.Thinking === 'string' ? { thinking: raw.Thinking } : {}),
        ...(typeof lastUsage?.CostUsd === 'number'
          ? { cost: lastUsage.CostUsd }
          : {}),
        ...(typeof lastUsage?.CachedTokens === 'number'
          ? { cachedTokens: lastUsage.CachedTokens }
          : {}),
        ...(contextTokens === null || typeof contextTokens === 'number'
          ? { contextWindowUsedTokens: contextTokens }
          : {}),
        ...(typeof raw.Cwd === 'string' ? { cwd: raw.Cwd } : {}),
        ...(typeof raw.Archived === 'boolean'
          ? { archived: raw.Archived }
          : {}),
        ...(typeof raw.CreatedAt === 'string'
          ? { createdAt: raw.CreatedAt }
          : {}),
        ...(typeof raw.UpdatedAt === 'string'
          ? { updatedAt: raw.UpdatedAt }
          : {}),
      };
    },

    logs(id: string, tail: number, options: LogsOptions = {}): SessionLogs {
      const args = paseoLogsArgs(id, tail, options);
      const result = run('paseo', args);
      const raw = parseJson(args, result);
      if (!isRecord(raw) || raw.agentId !== id || !Array.isArray(raw.items))
        throw new RuntimeError('paseo logs did not return a session log', {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'invalid-shape',
        });
      const messages: LogMessage[] = raw.items.flatMap((item: unknown) => {
        if (!isRecord(item)) return [];
        const { messageId, text, type } = item;
        return (type === 'user_message' || type === 'assistant_message') &&
          typeof messageId === 'string' &&
          typeof text === 'string'
          ? [{ id: messageId, type, text }]
          : [];
      });
      return {
        sessionId: raw.agentId,
        messages,
        raw: result.stdout,
      };
    },

    usage(): AccountUsage[] {
      const args = paseoUsageArgs();
      const result = run('paseo', args, { timeoutMs: 15_000 });
      const raw = parseJson(args, result);
      if (!Array.isArray(raw))
        throw new RuntimeError('paseo usage ls did not return a list', {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'invalid-shape',
        });
      return parsePaseoUsageReports(raw);
    },

    projects(): RuntimeProject[] {
      const args = paseoProjectListArgs();
      const result = run('paseo', args);
      const raw = parseJson(args, result);
      if (!Array.isArray(raw))
        throw new RuntimeError('paseo project ls did not return a list', {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'invalid-shape',
        });
      return raw.flatMap((item: unknown): RuntimeProject[] => {
        if (!isRecord(item)) return [{}];
        return [
          {
            ...(typeof item.projectId === 'string'
              ? { projectId: item.projectId }
              : {}),
            ...(typeof item.path === 'string' ? { path: item.path } : {}),
          },
        ];
      });
    },

    schedules(): RuntimeSchedule[] {
      const args = paseoScheduleListArgs();
      const result = run('paseo', args);
      const raw = parseJson(args, result);
      if (!Array.isArray(raw))
        throw new RuntimeError('paseo schedule ls did not return a list', {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'invalid-shape',
        });
      return raw.flatMap((item: unknown): RuntimeSchedule[] => {
        if (!isRecord(item)) return [];
        return [
          {
            ...(typeof item.status === 'string' ? { status: item.status } : {}),
            ...(typeof item.target === 'string' ? { target: item.target } : {}),
          },
        ];
      });
    },

    workspace: {
      list(options?: { timeoutMs?: number }): RuntimeWorkspace[] {
        const args = paseoWorkspaceListArgs();
        const result = run('paseo', args, runOptions(options));
        const raw = parseJson(args, result);
        if (!Array.isArray(raw))
          throw new RuntimeError('paseo workspace ls did not return a list', {
            code: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
            reason: 'invalid-shape',
          });
        return raw.map((item: unknown): RuntimeWorkspace => {
          if (!isRecord(item))
            throw new RuntimeError(
              'the workspace list had an unreadable entry',
              {
                code: result.code,
                stdout: result.stdout,
                stderr: result.stderr,
                reason: 'unreadable-entry',
              },
            );
          return {
            ...(typeof item.workspaceId === 'string'
              ? { id: item.workspaceId }
              : {}),
            ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
            ...(typeof item.project === 'string'
              ? { project: item.project }
              : {}),
            ...(typeof item.name === 'string' ? { name: item.name } : {}),
            ...(typeof item.isolation === 'string'
              ? { isolation: item.isolation }
              : {}),
            ...(typeof item.background === 'boolean'
              ? { background: item.background }
              : {}),
          };
        });
      },

      create(spec: WorkspaceSpec): RuntimeWorkspace {
        const args = paseoWorkspaceCreateArgs(spec);
        const result = run('paseo', args);
        const raw = parseJson(args, result);
        const id = isRecord(raw) ? raw.workspaceId : undefined;
        if (typeof id !== 'string' || !PASEO_WORKSPACE_ID.test(id))
          throw new RuntimeError(
            'paseo workspace create did not return a workspace ID',
            {
              code: result.code,
              stdout: result.stdout,
              stderr: result.stderr,
              reason: 'invalid-shape',
            },
          );
        const cwd = isRecord(raw) ? raw.cwd : undefined;
        return { id, ...(typeof cwd === 'string' ? { cwd } : {}) };
      },

      archive() {
        return notImplemented('workspace.archive');
      },
    },

    providers() {
      return notImplemented('providers');
    },

    start(spec: SessionSpec): StartedSession {
      const args = paseoRunArgs(spec);
      const result = run('paseo', args);
      const raw = parseJson(args, result);
      const body = asRecord(raw);
      const id = body.agentId ?? body.id ?? body.Id;
      if (typeof id !== 'string' || !PASEO_SESSION_ID.test(id))
        throw new RuntimeError('paseo run did not return a session ID', {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'invalid-shape',
        });
      return { id, workspaceId: spec.workspace };
    },

    send() {
      return notImplemented('send');
    },

    archive() {
      return notImplemented('archive');
    },

    resume() {
      return notImplemented('resume');
    },
  };
}
