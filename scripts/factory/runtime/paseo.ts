// The Paseo implementation of AgentRuntime (docs/plans/easy-setup-and-runtimes.md,
// section "The Paseo runtime"). It is the one module that runs the `paseo` CLI
// (a boundary test enforces it): today's reads and writes moved behind the
// runtime interface without changing their flags or semantics, and the setup
// probe that tells whether Paseo is installed and running.
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import type { RunResult, Runner } from '../runner.ts';
import {
  hostOf,
  LOCAL_HOST,
  RuntimeError,
  USAGE_ACCOUNT_NAMES,
  type AccountUsage,
  type AgentRuntime,
  type DescribedOperation,
  type Delivery,
  type LateStartScope,
  type ListScope,
  type LogMessage,
  type LogsOptions,
  type ProviderInfo,
  type RuntimeProject,
  type RuntimeSchedule,
  type RuntimeSession,
  type RuntimeWorkspace,
  type SessionDetail,
  type SendBehavior,
  type SendOptions,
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

/** Exact `paseo` argument list for reading the daemon's status. */
export const paseoStatusArgs = (): string[] => ['status', '--json'];

/**
 * When the daemon's worker started, from `paseo status --json` (paseo
 * 0.22.4): `startedAt` is the daemon supervisor's start, and `workerPid` the
 * worker the sessions run under, which `paseo daemon restart` restarts alone.
 * The later of the two, so a worker restart counts. The worker's start is
 * what `ps` prints, to the second, in local time; it is left out when it
 * cannot be read or is no time the worker could have started at (before
 * the second the daemon started, or after `now`).
 */
export function paseoStartedAt(
  status: unknown,
  workerStart: (pid: number) => string,
  now: number = Date.now(),
): Date | undefined {
  if (!isRecord(status) || typeof status.startedAt !== 'string')
    return undefined;
  const daemon = Date.parse(status.startedAt);
  if (!Number.isFinite(daemon) || daemon > now) return undefined;
  const pid = status.workerPid;
  const worker =
    typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1
      ? Date.parse(workerStart(pid))
      : NaN;
  return new Date(
    Number.isFinite(worker) && worker >= daemon - 1000 && worker <= now
      ? Math.max(daemon, worker)
      : daemon,
  );
}

/** Exact `paseo` argument list for listing Paseo schedules/heartbeats. */
export const paseoScheduleListArgs = (): string[] => [
  'schedule',
  'ls',
  '--all',
  '--json',
];

const LABEL_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
/** A branch or base ref the factory names: no option, space or `..`. */
const GIT_REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
export const OPTION_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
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
 * Exact `paseo` argument list that opens a workspace: a local one on a folder
 * (the recycle job's `workspaceSpec`, and a review session's), or a worktree
 * Paseo adds from a checkout on a new branch off a base (a task slot's
 * `taskWorkspaceSpec`), inside a Paseo project.
 */
/**
 * Paseo runs every session and opens every workspace on the installation's
 * own host, so a spec placed on another host is refused (`not-implemented`)
 * rather than run here by mistake (docs/plans/remote-runtime.md).
 */
function refuseRemoteHost(spec: { host?: string }, what: string): void {
  const host = hostOf(spec);
  if (host !== LOCAL_HOST)
    throw new RuntimeError(
      `the paseo runtime runs ${what} only on this installation's host (${LOCAL_HOST}), not on ${JSON.stringify(host)}`,
      { reason: 'not-implemented' },
    );
}

export function paseoWorkspaceCreateArgs(spec: WorkspaceSpec): string[] {
  refuseRemoteHost(spec, 'workspaces');
  if (spec.isolation !== 'local' && spec.isolation !== 'worktree')
    throw new RuntimeError('a workspace is local or a worktree', {
      reason: 'invalid-shape',
    });
  if (!spec.path || !isAbsolute(spec.path))
    throw new RuntimeError(
      `a ${spec.isolation} workspace needs an absolute path`,
      {
        reason: 'invalid-shape',
      },
    );
  const head = [
    'workspace',
    'create',
    '--isolation',
    spec.isolation,
    '--path',
    requireLine(spec.path, 'workspace path'),
    '--project',
    requirePositional(spec.project ?? '', 'project id'),
    '--title',
    requireLine(requirePositional(spec.title ?? '', 'title'), 'title'),
  ];
  if (spec.isolation === 'local') return [...head, '--json'];
  return [
    ...head,
    '--mode',
    'branch-off',
    '--new-branch',
    requireValue(spec.branch, 'branch', GIT_REF),
    '--base',
    requireValue(spec.base, 'base', GIT_REF),
    '--worktree-slug',
    requireValue(spec.slug, 'worktree slug', SLUG),
    '--json',
  ];
}

/** A dry run's stand-in for the workspace a start would open first. */
export const PREVIEW_WORKSPACE = '<new workspace>';

/**
 * Exact `paseo` argument list that starts a session from a spec: `--no-wait`
 * (or, for a waited start, `--wait-timeout` before `--json`), a new local
 * workspace's folder, the title, the entry of the reviewed table (provider,
 * model, thinking and mode), an open workspace, the labels and environment in
 * their order, `--json`, and the prompt, last. `preview` lets a dry run name
 * PREVIEW_WORKSPACE for the workspace it would open.
 */
export function paseoRunArgs(
  spec: SessionSpec,
  { preview = false }: { preview?: boolean } = {},
): string[] {
  refuseRemoteHost(spec, 'sessions');
  const { entry, workspace, waitSeconds } = spec;
  const provider = requireValue(entry.provider, 'provider', PROVIDER_ID);
  const providerText =
    entry.model === undefined
      ? provider
      : `${provider}/${requireValue(entry.model, 'model', OPTION_ID)}`;
  if (
    waitSeconds !== undefined &&
    (!Number.isInteger(waitSeconds) || waitSeconds <= 0)
  )
    throw new RuntimeError('invalid wait for paseo run', {
      reason: 'invalid-shape',
    });
  let opened: string[];
  let existing: string[];
  if (typeof workspace === 'string') {
    opened = [];
    existing = [
      '--workspace',
      preview && workspace === PREVIEW_WORKSPACE
        ? workspace
        : requireValue(workspace, 'workspace id', PASEO_WORKSPACE_ID),
    ];
  } else {
    if (!workspace || !isAbsolute(workspace.folder))
      throw new RuntimeError('a new local workspace needs an absolute folder', {
        reason: 'invalid-shape',
      });
    opened = [
      '--new-workspace',
      'local',
      '--cwd',
      requireLine(workspace.folder, 'workspace folder'),
    ];
    existing = [];
  }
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
  // Paseo's provider command also starts owner sessions and probes.
  const unattended =
    !spec.interactive && spec.role !== 'lead' && spec.env?.FACTORY_AGENT_ROLE;
  return [
    'run',
    ...(waitSeconds === undefined ? ['--no-wait'] : []),
    ...opened,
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
    ...existing,
    ...labels,
    ...env,
    ...(unattended ? ['--env', 'CREWMILL_UNATTENDED=1'] : []),
    ...(waitSeconds === undefined ? [] : ['--wait-timeout', `${waitSeconds}s`]),
    '--json',
    requirePositional(spec.prompt, 'prompt'),
  ];
}

const BEHAVIORS: readonly SendBehavior[] = ['queue', 'steer', 'interrupt'];

/**
 * Exact `paseo` argument list that hands a session a message without waiting
 * for its turn; with no behavior, Paseo's default for the sender applies.
 */
export function paseoSendArgs(
  id: string,
  message: string,
  behavior?: SendBehavior,
): string[] {
  if (behavior !== undefined && !BEHAVIORS.includes(behavior))
    throw new RuntimeError('invalid behavior for paseo send', {
      reason: 'invalid-shape',
    });
  return [
    'send',
    requirePositional(id, 'session id'),
    requirePositional(message, 'message'),
    ...(behavior === undefined ? [] : ['--behavior', behavior]),
    '--no-wait',
  ];
}

/** Exact `paseo` argument list that archives a session (`--force` stops a running one). */
export const paseoArchiveArgs = (
  id: string,
  { force = false }: { force?: boolean } = {},
): string[] => [
  'archive',
  requirePositional(id, 'session id'),
  ...(force ? ['--force'] : []),
];

/**
 * Exact `paseo` argument list that hard-deletes a session. Paseo takes an ID
 * prefix here, so only a whole session ID is passed: a prefix could name
 * another session.
 */
export const paseoDeleteArgs = (id: string): string[] => [
  'delete',
  requireValue(id, 'session id', PASEO_SESSION_ID),
  '--json',
];

/** Exact `paseo` argument list that archives a workspace. */
export const paseoWorkspaceArchiveArgs = (id: string): string[] => [
  'workspace',
  'archive',
  requirePositional(id, 'workspace id'),
];

/** Exact `paseo` argument list that waits for a session's turn to end. */
export function paseoWaitArgs(id: string, timeoutSeconds: number): string[] {
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0)
    throw new RuntimeError('invalid timeout for paseo wait', {
      reason: 'invalid-shape',
    });
  return [
    'wait',
    requirePositional(id, 'session id'),
    '--timeout',
    String(timeoutSeconds),
  ];
}

/** Exact `paseo` argument list that lists Paseo's providers. */
export const paseoProviderListArgs = (): string[] => [
  'provider',
  'ls',
  '--json',
];

/** How much longer than a waited start's own wait its command may run. */
const WAIT_GRACE_MS = 30_000;
const PROVIDER_LIST_TIMEOUT_MS = 10_000;

/**
 * The environment `paseo run` itself runs in: the factory's, less the
 * caller's own session, so a session the factory starts is always a
 * top-level one with no parent even when a factory command runs inside a
 * session.
 */
function topLevelEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.PASEO_AGENT_ID;
  return env;
}

/** The session ID `paseo run --json` named: its JSON's, or its plain output's. */
function startedId(stdout: string): string | undefined {
  let named: unknown;
  try {
    const body = asRecord(JSON.parse(stdout) as unknown);
    named = body.agentId ?? body.id ?? body.Id;
  } catch {
    named = stdout.trim();
  }
  return typeof named === 'string' && PASEO_SESSION_ID.test(named)
    ? named
    : undefined;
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
    const { sourceId, successfulAt, report, lastSuccessful } = asRecord(item);
    const latest = asRecord(report);
    const saved = asRecord(lastSuccessful);
    const available = latest.status === 'available';
    const { status, windows } = available ? latest : asRecord(saved.report);
    const observedAt = available ? successfulAt : saved.fetchedAt;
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
        observedAt,
      });
      if (reading) readings.push(reading);
    }
  }
  return readings;
}

const PROVIDER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export function paseoCatalog(run: Runner, provider: string): unknown[] {
  if (!PROVIDER_NAME.test(provider)) return [];
  const result = run('paseo', ['provider', 'models', provider, '--json'], {
    timeoutMs: 15000,
  });
  if (result.code !== 0) return [];
  const rows: unknown = JSON.parse(result.stdout);
  return Array.isArray(rows) ? rows : [];
}

/**
 * Normalize `paseo provider ls --json` to the providers Paseo can start: a
 * provider is available when its status is `available` and it is enabled,
 * else it carries why not.
 */
export function parsePaseoProviders(value: unknown): ProviderInfo[] {
  if (!Array.isArray(value)) return [];
  // A provider listed twice is available when any of its rows is.
  const providers = new Map<string, ProviderInfo>();
  for (const item of value) {
    const { provider, status, enabled } = asRecord(item);
    if (typeof provider !== 'string' || !PROVIDER_NAME.test(provider)) continue;
    if (providers.get(provider)?.available) continue;
    const disabled = enabled === 'Disabled' || enabled === false;
    const shown =
      typeof status === 'string' && /^[a-z][a-z -]{0,30}$/.test(status)
        ? status
        : 'unknown';
    providers.set(
      provider,
      status === 'available' && !disabled
        ? { provider, available: true }
        : {
            provider,
            available: false,
            reason: disabled
              ? 'disabled in Paseo'
              : `Paseo reports it ${shown}`,
          },
    );
  }
  return [...providers.values()];
}

export interface PaseoDetection {
  installed: boolean;
  version: string | null;
  running: boolean;
  daemonVersion: string | null;
  /** The daemon's home (`paseo status --json`'s `home`), when it names an absolute path. */
  home: string | null;
  providers: string[];
  usable: boolean;
}

function probeLine(text: string): string | null {
  const line = text
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);
  return line ? line.slice(0, 80) : null;
}

function probeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseProvidersFromStatus(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const providers: string[] = [];
  for (const item of value) {
    const row = asRecord(item);
    if (
      row.available === true &&
      typeof row.provider === 'string' &&
      PROVIDER_NAME.test(row.provider) &&
      !providers.includes(row.provider)
    )
      providers.push(row.provider);
  }
  return providers;
}

/**
 * Detect the Paseo CLI, its daemon and its available providers through
 * read-only calls, before any runtime is chosen (the setup steps' probe).
 */
export function probePaseo(run: Runner): PaseoDetection {
  const versionResult = run('paseo', ['--version'], { timeoutMs: 10_000 });
  if (versionResult.code !== 0)
    return {
      installed: false,
      version: null,
      running: false,
      daemonVersion: null,
      home: null,
      providers: [],
      usable: false,
    };
  const version =
    probeLine(versionResult.stdout) ?? probeLine(versionResult.stderr);
  const statusResult = run('paseo', ['status', '--json'], {
    timeoutMs: 10_000,
  });
  const status =
    statusResult.code === 0 ? asRecord(probeJson(statusResult.stdout)) : null;
  const running = Boolean(
    status &&
    (status.localDaemon === 'running' ||
      status.connectedDaemon === 'reachable' ||
      (typeof status.pid === 'number' && status.pid > 0)),
  );
  const daemonVersion =
    status && typeof status.daemonVersion === 'string'
      ? status.daemonVersion.slice(0, 40)
      : null;
  const home =
    status &&
    typeof status.home === 'string' &&
    status.home.startsWith('/') &&
    !/[\0\n]/.test(status.home)
      ? status.home
      : null;
  let providers: string[] = [];
  if (running) {
    const fromStatus = status
      ? parseProvidersFromStatus(status.providers)
      : null;
    if (fromStatus !== null) providers = fromStatus;
    else {
      const listResult = run('paseo', paseoProviderListArgs(), {
        timeoutMs: 10_000,
      });
      if (listResult.code === 0)
        providers = parsePaseoProviders(probeJson(listResult.stdout))
          .filter((one) => one.available)
          .map((one) => one.provider);
    }
  }
  return {
    installed: true,
    version,
    running,
    daemonVersion,
    home,
    providers,
    usable: running && providers.length > 0,
  };
}

function commandFailed(args: string[], result: RunResult): RuntimeError {
  const request = args.slice(0, 2).join(' ');
  const shown = request.length > 120 ? `${request.slice(0, 117)}...` : request;
  // A `--json` command's error is a JSON object over several lines.
  const error = paseoError(result);
  const firstLine = error?.message ?? result.stderr.trim().split('\n')[0] ?? '';
  return new RuntimeError(
    `paseo ${shown} ${result.signal ? `was stopped by ${result.signal}` : 'failed'}: ${firstLine}`.slice(
      0,
      300,
    ),
    {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.signal ? { signal: result.signal } : {}),
      reason: 'command-failed',
      ...(error && DAEMON_DOWN.has(error.code)
        ? { daemonDown: { runtime: 'paseo', code: error.code } }
        : {}),
    },
  );
}

/** The codes of a `--json` command that no daemon answered (paseo 0.22.4). */
const DAEMON_DOWN = new Set(['DAEMON_NOT_RUNNING', 'DAEMON_UNREACHABLE']);

/** A write's answer: nothing, or the RuntimeError of a command that failed or was stopped. */
function ran(args: string[], result: RunResult): void {
  if (result.code !== 0 || result.signal) throw commandFailed(args, result);
}

/** A send's arguments, or the refused Delivery of arguments that would not be safe to run. */
function refusedOr(
  build: () => string[],
): { args: string[] } | { refused: Delivery } {
  try {
    return { args: build() };
  } catch (error) {
    if (!(error instanceof RuntimeError)) throw error;
    return { refused: { delivered: false, error: error.message } };
  }
}

/** A message's answer: delivered, or refused with what Paseo said. */
function delivery(result: RunResult): Delivery {
  return result.code === 0 && !result.signal
    ? { delivered: true }
    : { delivered: false, error: result.stderr.trim() };
}

/**
 * The error of a `--json` command that failed: Paseo writes
 * `{"error":{"code":...,"message":...}}` on standard error and exits 1, with
 * `AGENT_NOT_FOUND` for a session it does not have and `DAEMON_NOT_RUNNING`
 * or `DAEMON_UNREACHABLE` when no daemon answered (paseo 0.22.4).
 */
function paseoError(
  result: RunResult,
): { code: string; message?: string } | undefined {
  if (result.code === 0 || result.signal) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(result.stderr);
  } catch {
    return undefined;
  }
  const error = isRecord(body) ? body.error : undefined;
  if (!isRecord(error) || typeof error.code !== 'string') return undefined;
  return {
    code: error.code,
    ...(typeof error.message === 'string'
      ? { message: error.message.split('\n')[0] }
      : {}),
  };
}

function parseJson(args: string[], result: RunResult): unknown {
  if (result.code !== 0 || result.signal) throw commandFailed(args, result);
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

    pendingRequests() {
      // Never attach dialog contents to errors or daemon diagnostics.
      const args = ['permit', 'ls', '--json'];
      const result = run('paseo', args);
      if (result.code !== 0 || result.signal)
        throw new RuntimeError('Permission list unavailable');
      let rows: unknown;
      try {
        rows = JSON.parse(result.stdout);
      } catch {
        throw new RuntimeError('Invalid permission list', {
          reason: 'invalid-json',
        });
      }
      if (!Array.isArray(rows))
        throw new RuntimeError('Invalid permission list', {
          reason: 'invalid-shape',
        });
      return rows.map((row) => {
        if (
          !isRecord(row) ||
          typeof row.agentId !== 'string' ||
          !PASEO_SESSION_ID.test(row.agentId) ||
          typeof row.id !== 'string' ||
          !row.id ||
          row.id.startsWith('-') ||
          typeof row.name !== 'string' ||
          typeof row.description !== 'string'
        )
          throw new RuntimeError('Invalid pending request', {
            reason: 'invalid-shape',
          });
        return {
          agentId: row.agentId,
          id: row.id,
          name: row.name,
          description: row.description,
        };
      });
    },

    // The CLI only exposes a summary. Query the public client once for
    // all matching sessions, without subscribing to the timeline.
    requestDetails(requests) {
      const ids = [...new Set(requests.map((row) => row.agentId))];
      if (!ids.length) return;
      for (const id of ids) requireValue(id, 'session id', PASEO_SESSION_ID);
      const script = fileURLToPath(
        new URL('./permission-details.ts', import.meta.url),
      );
      const result = run(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          script,
          ...ids,
        ],
        { timeoutMs: 5000 },
      );
      if (result.code !== 0 || result.signal)
        throw new RuntimeError('Permission details unavailable');
      for (const line of result.stdout.trim().split('\n')) {
        if (!line) continue;
        const row: unknown = JSON.parse(line);
        if (!isRecord(row) || !Array.isArray(row.requests)) continue;
        for (const detail of row.requests) {
          if (!isRecord(detail) || typeof detail.kind !== 'string') continue;
          const request = requests.find(
            (one) => one.agentId === row.agentId && one.id === detail.id,
          );
          if (request) {
            request.kind = detail.kind;
            request.input = detail.input ?? detail.detail;
          }
        }
      }
    },

    denyRequest(agent, request, reason) {
      if (!PASEO_SESSION_ID.test(agent) || !request || request.startsWith('-'))
        throw new RuntimeError('Invalid request identity');
      const args = [
        'permit',
        'deny',
        agent,
        request,
        '--message',
        reason,
        '--json',
      ];
      const result = run('paseo', args);
      const code = paseoError(result)?.code;
      if (
        code === 'NO_PENDING_PERMISSIONS' ||
        code === 'PERMISSION_NOT_FOUND' ||
        code === 'AGENT_NOT_FOUND'
      )
        return;
      if (result.code !== 0 || result.signal)
        throw new RuntimeError('Paseo could not deny the pending request');
    },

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
      if (paseoError(result)?.code === 'AGENT_NOT_FOUND')
        throw new RuntimeError(`paseo has no session ${id}`, {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'not-found',
        });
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

    startedAt(): Date {
      const args = paseoStatusArgs();
      const result = run('paseo', args, { timeoutMs: 10_000 });
      const at = paseoStartedAt(parseJson(args, result), (pid) => {
        const ps = run('ps', ['-o', 'lstart=', '-p', String(pid)], {
          timeoutMs: 10_000,
        });
        return ps.code === 0 && !ps.signal ? ps.stdout.trim() : '';
      });
      if (!at)
        throw new RuntimeError('paseo status named no daemon start time', {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'invalid-shape',
        });
      return at;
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
            ...(typeof item.id === 'string' ? { id: item.id } : {}),
            ...(typeof item.name === 'string' ? { name: item.name } : {}),
            ...(typeof item.lastRunAt === 'string' || item.lastRunAt === null
              ? { lastRunAt: item.lastRunAt }
              : {}),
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

      archive(id: string): void {
        const args = paseoWorkspaceArchiveArgs(id);
        ran(args, run('paseo', args));
      },
    },

    providers(): ProviderInfo[] {
      const args = paseoProviderListArgs();
      const result = run('paseo', args, {
        timeoutMs: PROVIDER_LIST_TIMEOUT_MS,
      });
      const raw = parseJson(args, result);
      if (!Array.isArray(raw))
        throw new RuntimeError('paseo provider ls did not return a list', {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'invalid-shape',
        });
      return parsePaseoProviders(raw);
    },

    start(spec: SessionSpec): StartedSession {
      const args = paseoRunArgs(spec);
      const result = run('paseo', args, {
        env: topLevelEnv(),
        ...(spec.waitSeconds === undefined
          ? {}
          : { timeoutMs: spec.waitSeconds * 1000 + WAIT_GRACE_MS }),
      });
      ran(args, result);
      const id = startedId(result.stdout);
      return {
        ...(id ? { id } : {}),
        ...(typeof spec.workspace === 'string'
          ? { workspaceId: spec.workspace }
          : {}),
      };
    },

    send(
      id: string,
      message: string,
      behavior?: SendBehavior,
      options: SendOptions = {},
    ): Delivery {
      const args = refusedOr(() => paseoSendArgs(id, message, behavior));
      if ('refused' in args) return args.refused;
      return delivery(run('paseo', args.args, runOptions(options)));
    },

    archive(id: string, options: { force?: boolean } = {}): void {
      const args = paseoArchiveArgs(id, options);
      ran(args, run('paseo', args));
    },

    delete(id: string): void {
      const args = paseoDeleteArgs(id);
      const result = run('paseo', args);
      if (paseoError(result)?.code === 'AGENT_NOT_FOUND')
        throw new RuntimeError(`paseo has no session ${id}`, {
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
          reason: 'not-found',
        });
      ran(args, result);
    },

    resume(id: string, prompt: string): Delivery {
      // A Paseo session that stopped at its limit resumes on its next message,
      // queued behind any turn it still runs.
      const args = refusedOr(() => paseoSendArgs(id, prompt, 'queue'));
      if ('refused' in args) return args.refused;
      return delivery(run('paseo', args.args));
    },

    wait(id: string, timeoutSeconds: number): void {
      const args = paseoWaitArgs(id, timeoutSeconds);
      ran(
        args,
        run('paseo', args, {
          env: topLevelEnv(),
          timeoutMs: timeoutSeconds * 1000 + WAIT_GRACE_MS,
        }),
      );
    },

    describe(operation: DescribedOperation): string {
      switch (operation.kind) {
        case 'start': {
          // The prompt is long and fixed: a dry run names it.
          const args = paseoRunArgs(operation.spec, { preview: true });
          return `paseo ${args.slice(0, -2).join(' ')} <fixed prompt>`;
        }
        case 'workspace.create':
          return `paseo ${paseoWorkspaceCreateArgs(operation.spec).join(' ')}`;
        case 'workspace.archive':
          return `paseo ${paseoWorkspaceArchiveArgs(operation.id).join(' ')}`;
      }
    },
  };
}
