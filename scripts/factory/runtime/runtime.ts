// The agent-runtime interface (docs/plans/easy-setup-and-runtimes.md, section
// "The agent-runtime interface"). Every factory session read (and, in D2, write)
// goes through this seam so the backing runtime (Paseo today, standalone later)
// is isolated in one adapter while roles, caps, routing, launch labels,
// duplicate checks, cost reports and handovers stay above the interface.

export const RUNTIME_KINDS = ['paseo', 'standalone'] as const;

export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

/** Runtimes whose adapter is implemented and safe to select in setup. */
export const IMPLEMENTED_RUNTIMES: readonly RuntimeKind[] = ['paseo'];

export const DEFAULT_RUNTIME: RuntimeKind = 'paseo';

export interface RuntimeErrorDetails {
  code?: number;
  stdout?: string;
  stderr?: string;
  reason?:
    | 'command-failed'
    | 'invalid-json'
    | 'invalid-shape'
    | 'unreadable-entry'
    | 'not-implemented'
    | 'workspace-dirty';
}

/** Raised when a runtime read or write fails or returns an unreadable answer. */
export class RuntimeError extends Error {
  readonly code?: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly reason: NonNullable<RuntimeErrorDetails['reason']>;

  constructor(message: string, details: RuntimeErrorDetails = {}) {
    super(message);
    this.name = 'RuntimeError';
    this.code = details.code;
    this.stdout = details.stdout ?? '';
    this.stderr = details.stderr ?? '';
    this.reason = details.reason ?? 'command-failed';
  }
}

/** Which sessions of the global listing count for late-start inclusion. */
export interface LateStartScope {
  team: string;
  /** The installation's worktrees: the project's worktree folder and the checkout. */
  roots: readonly string[];
}

export interface ListScope {
  /** Include sessions outside the current workspace/project. */
  global?: boolean;
  /** Include archived sessions. */
  includeArchived?: boolean;
  /** Filter to a single `key=value` label. */
  label?: string;
  /**
   * Include global sessions matching this team and folder roots alongside the
   * default listing, so late-started sessions still count (session-listing.ts).
   */
  lateStarts?: LateStartScope;
  /** Optional timeout in milliseconds for the underlying runtime call. */
  timeoutMs?: number;
  /** Optional environment overrides for the underlying runtime call. */
  env?: NodeJS.ProcessEnv;
}

export interface RuntimeSession {
  id: string;
  name?: string;
  provider?: string;
  status: string;
  cwd?: string;
  workspaceId?: string | null;
  labels?: Record<string, string>;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  archivedAt?: string | null;
  backgroundWork?: { count?: number };
  /** Legacy uppercase ID field returned by some runtimes/fixtures. */
  Id?: string;
}

export interface SessionDetail {
  id?: string;
  name?: string;
  status?: string;
  mode?: string;
  model?: string;
  thinking?: string;
  /** Cumulative session cost in US dollars, when reported by the runtime. */
  cost?: number;
  /** Context window token usage reported by the runtime, when available. */
  contextWindowUsedTokens?: number | null;
  cachedTokens?: number;
  cwd?: string;
  archived?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface LogMessage {
  id: string;
  type: 'assistant_message' | 'user_message';
  text: string;
}

export interface LogsOptions {
  /** Return only text messages (user and assistant turns). */
  filter?: 'text';
}

export interface SessionLogs {
  sessionId: string;
  messages: LogMessage[];
  raw: string;
}

export interface RuntimeWorkspace {
  id?: string;
  cwd?: string;
  project?: string;
  name?: string;
  isolation?: string;
  background?: boolean;
}

export interface RuntimeProject {
  projectId?: string;
  path?: string;
}

export interface RuntimeSchedule {
  status?: string;
  target?: string;
}

export const USAGE_ACCOUNT_NAMES = [
  'claude',
  'codex',
  'antigravity-gemini',
  'antigravity-claude',
] as const;

export type UsageAccountName = (typeof USAGE_ACCOUNT_NAMES)[number];
export type UsageWindowName = '5-hour' | 'weekly';

/** One normalized quota window reading from the runtime. */
export interface AccountUsage {
  account: UsageAccountName;
  window: UsageWindowName;
  usedPct: number;
  resetsAt: string;
  observedAt: string;
}

export interface ProviderInfo {
  provider: string;
  models?: string[];
  available: boolean;
  reason?: string;
}

export interface SessionEntrySpec {
  provider: string;
  model?: string;
  thinking?: string;
  mode?: string;
}

export interface SessionSpec {
  role: string;
  entry: SessionEntrySpec;
  workspace: string;
  labels?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  prompt: string;
  title?: string;
}

export interface StartedSession {
  id: string;
  workspaceId?: string;
}

export type SendBehavior = 'queue' | 'steer' | 'interrupt';

export interface SendOptions {
  noWait?: boolean;
}

export interface Delivery {
  delivered: boolean;
  error?: string;
}

export interface WorkspaceSpec {
  isolation: 'local' | 'worktree';
  path?: string;
  base?: string;
  branch?: string;
  project?: string;
  title?: string;
}

export interface RuntimeWorkspaces {
  create(spec: WorkspaceSpec): RuntimeWorkspace;
  list(options?: { timeoutMs?: number }): RuntimeWorkspace[];
  archive(id: string): void;
}

export interface AgentRuntime {
  readonly kind: RuntimeKind;
  providers(): ProviderInfo[];
  start(spec: SessionSpec): StartedSession;
  list(scope?: ListScope): RuntimeSession[];
  send(
    id: string,
    message: string,
    behavior: SendBehavior,
    options?: SendOptions,
  ): Delivery;
  inspect(id: string): SessionDetail;
  logs(id: string, tail: number, options?: LogsOptions): SessionLogs;
  archive(id: string, options?: { force?: boolean }): void;
  resume(id: string, prompt?: string): void;
  workspace: RuntimeWorkspaces;
  usage(): AccountUsage[];
  /** Runtime projects (used by Paseo to locate the project ID for a checkout). */
  projects(): RuntimeProject[];
  /** Active runtime schedules/heartbeats (used by Paseo's heartbeat collector). */
  schedules(): RuntimeSchedule[];
}
