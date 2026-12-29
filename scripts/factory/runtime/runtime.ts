// The agent-runtime interface (docs/plans/easy-setup-and-runtimes.md, section
// "The agent-runtime interface"). Every factory session read and write goes
// through this seam so the backing runtime (Paseo today, standalone later) is
// isolated in one adapter while roles, caps, routing, launch labels, duplicate
// checks, cost reports and handovers stay above the interface.

export const RUNTIME_KINDS = ['paseo', 'standalone'] as const;

export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

/** Runtimes whose adapter is implemented and safe to select in setup. */
export const IMPLEMENTED_RUNTIMES: readonly RuntimeKind[] = [
  'paseo',
  'standalone',
];

export const DEFAULT_RUNTIME: RuntimeKind = 'paseo';

/**
 * The host a session's turns run on and a workspace's folder is on when its
 * spec or listing names none: the installation's own (docs/plans/remote-runtime.md,
 * "Hosts"). A remote host is one `hosts` in installation-settings.json lists.
 */
export const LOCAL_HOST = 'local';

/** The only scratch folder a remote review workspace may claim. */
export const REVIEW_FOLDER =
  /^review-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The host a spec or a listing names, `local` when it names none. */
export const hostOf = (item: { host?: string }): string =>
  item.host ?? LOCAL_HOST;

export interface RuntimeErrorDetails {
  code?: number;
  stdout?: string;
  stderr?: string;
  /** The signal that ended the runtime's command, its timeout included. */
  signal?: string;
  reason?:
    | 'command-failed'
    | 'invalid-json'
    | 'invalid-shape'
    | 'unreadable-entry'
    | 'not-implemented'
    | 'workspace-dirty'
    /**
     * The runtime answered that it has no session of that ID: gone, as
     * opposed to a read that failed or a runtime that did not answer.
     */
    | 'not-found';
  /**
   * No daemon answered the runtime's command (Paseo's `DAEMON_NOT_RUNNING` or
   * `DAEMON_UNREACHABLE`, as after a host restart before its daemon is back):
   * the runtime and its own error code. The reason stays `command-failed`.
   */
  daemonDown?: DaemonDown;
}

/** The runtime whose daemon did not answer, and the code it failed with. */
export interface DaemonDown {
  runtime: RuntimeKind;
  code: string;
}

/** Raised when a runtime read or write fails or returns an unreadable answer. */
export class RuntimeError extends Error {
  readonly code?: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly signal?: string;
  readonly reason: NonNullable<RuntimeErrorDetails['reason']>;
  readonly daemonDown?: DaemonDown;

  constructor(message: string, details: RuntimeErrorDetails = {}) {
    super(message);
    this.name = 'RuntimeError';
    this.code = details.code;
    this.stdout = details.stdout ?? '';
    this.stderr = details.stderr ?? '';
    if (details.signal !== undefined) this.signal = details.signal;
    this.reason = details.reason ?? 'command-failed';
    if (details.daemonDown) this.daemonDown = details.daemonDown;
  }
}

/** Whether a runtime command failed because no daemon of the runtime answered. */
export const runtimeDaemonDown = (
  error: unknown,
): error is RuntimeError & { daemonDown: DaemonDown } =>
  error instanceof RuntimeError && error.daemonDown !== undefined;

/**
 * The one line a job's tick ends with when the runtime's daemon is not
 * running: a skipped tick, which `DOUBT: ... nothing is done this tick` marks
 * for the setup step that reads a job's log (setup/steps/verify.ts).
 */
export const daemonDownLine = ({ runtime, code }: DaemonDown): string =>
  `DOUBT: the ${runtime} daemon is not running (${code}): nothing is done this tick`;

/** Whether a runtime answered that it has no such session (`not-found`). */
export const sessionNotFound = (error: unknown): boolean =>
  error instanceof RuntimeError && error.reason === 'not-found';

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
  requireReadable?: boolean;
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

/**
 * The variables a runtime sets in its sessions to name the session a process
 * runs in: Paseo's `PASEO_AGENT_ID`, the standalone runtime's
 * `CREWMILL_SESSION_ID` (standalone/supervisor.ts).
 */
export const SESSION_ID_VARIABLES = [
  'PASEO_AGENT_ID',
  'CREWMILL_SESSION_ID',
] as const;

/** The runtime session a factory command runs in, or undefined outside one. */
export function callerSessionId(env: NodeJS.ProcessEnv): string | undefined {
  for (const name of SESSION_ID_VARIABLES) if (env[name]) return env[name];
  return undefined;
}

/**
 * A workspace ID any runtime hands out: Paseo's `wks_<hex>`, or the
 * standalone runtime's `ws-<12 hex>` (standalone/workspaces.ts).
 */
export const WORKSPACE_ID = /^(?:wks_[0-9a-f]+|ws-[0-9a-f]{12})$/;

export interface BuilderContact {
  turns: number;
  unreachable?: boolean;
  at?: string;
  /** Only a lost SSH connection or a missing master starts this clock. */
  missingSince?: string;
  callFailedSince?: string;
  failure?: 'connection' | 'master' | 'timeout' | 'daemon' | 'removed';
  notified?: boolean;
  branch?: string;
  head?: string;
  dirty?: boolean;
}

export interface BuilderRelease {
  at: string;
  reason: string;
  acceptedLoss: boolean;
  branch?: string;
  head?: string;
}

export interface RuntimeSession {
  unreachable?: boolean;
  released?: BuilderRelease;
  held?: string;
  heldAt?: string;
  id: string;
  name?: string;
  provider?: string;
  /** Cumulative USD through the last reported turn. */
  cost?: number;
  model?: string;
  /**
   * What the session is doing, in Paseo's names, which every runtime reports
   * and the factory reads: `running` (a turn runs, or work waits for one),
   * `idle` (between turns), `error` (its last turn failed), `closed` (no
   * process loaded, or archived). A runtime may report a name of its own
   * (Paseo's `initializing`), which the factory reads as none of these.
   */
  status: string;
  cwd?: string;
  workspaceId?: string | null;
  labels?: Record<string, string>;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  archivedAt?: string | null;
  backgroundWork?: { count?: number };
  /** The host its turns run on; omitted, `local` (hostOf). */
  host?: string;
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
  branch?: string;
  id?: string;
  cwd?: string;
  project?: string;
  name?: string;
  isolation?: string;
  background?: boolean;
  /** The host its folder is on; omitted, `local` (hostOf). */
  host?: string;
}

export interface RuntimeProject {
  projectId?: string;
  path?: string;
}

export interface RuntimeSchedule {
  id?: string;
  name?: string;
  lastRunAt?: string | null;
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
  host?: string;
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

/** A local workspace the runtime opens on a folder together with the session. */
export interface NewLocalWorkspace {
  folder: string;
}

/**
 * What a session starts with, as data: its role, an entry of the reviewed
 * table, its workspace, labels and environment, and its first prompt. The
 * runtime turns it into its own call (the Paseo runtime's `paseoRunArgs`).
 */
export interface SessionSpec {
  role: string;
  entry: SessionEntrySpec;
  /** An open workspace's ID, or a new local workspace on a folder. */
  workspace: string | NewLocalWorkspace;
  /** Labels in order; the factory reads `team`, `role` and its task labels back. */
  labels?: Record<string, string>;
  /** The session's own environment; an undefined value is left out. */
  env?: Record<string, string | undefined>;
  prompt: string;
  /** Defaults to the role. */
  title?: string;
  /**
   * Wait up to this many seconds for the session's first turn to end; omitted,
   * the start returns as soon as the runtime has taken it.
   */
  waitSeconds?: number;
  /**
   * The owner talks to this session (the lead): a runtime that caps the turns
   * running at once starts its turns even when the cap is full, so a reply
   * never waits behind other sessions' turns. Paseo has no such cap.
   */
  interactive?: boolean;
  /**
   * The host the session's turns run on, one installation-settings.json lists;
   * omitted, `local`. A runtime that cannot run turns there refuses the start
   * (`not-implemented`), so a placement never runs on the installation's host
   * by mistake.
   */
  host?: string;
  /**
   * Files outside its worktree that the factory and the session share, by
   * their paths on the installation: every file the prompt names there. On
   * the installation's own host the session opens them where they are; a
   * session on a remote host gets a copy before each turn, and its changes
   * to a `both` file come back while the turn runs.
   */
  files?: SharedFile[];
}

/** A file outside a session's worktree that the factory and the session share (SessionSpec.files). */
export interface SharedFile {
  /** The file's absolute path on the installation. */
  path: string;
  /** `in`: the factory writes it and the session reads it; `both`: the session writes it too. */
  direction: 'in' | 'both';
}

/**
 * Where the files a prompt names are as a session on a host opens them
 * (AgentRuntime.paths): a shared file's copy, or the app release's own
 * document in the host's release of the same version.
 */
export interface HostPaths {
  containers?: boolean;
  scratch?: string;
  /** An installation path a spec shares (SessionSpec.files), or one in the app release, as the session opens it. */
  file(path: string): string;
}

/** The installation's own host: every path is where it is. */
export const LOCAL_PATHS: HostPaths = { file: (path) => path };

export interface StartedSession {
  /**
   * The new session's ID; absent when the runtime took the start without
   * naming its session, which may still be listed later (a late start).
   */
  id?: string;
  /** The workspace the session runs in, when it is an open one. */
  workspaceId?: string;
}

/**
 * How a message joins a session's turn: `queue` waits for the running turn to
 * end, `steer` joins it, `interrupt` replaces it. Omitted, the runtime's own
 * default for the sender applies.
 */
export type SendBehavior = 'queue' | 'steer' | 'interrupt';

export interface SendOptions {
  /** Optional timeout in milliseconds for the underlying runtime call. */
  timeoutMs?: number;
}

/** Whether a message was handed to the runtime; never waits for the turn. */
export interface Delivery {
  delivered: boolean;
  /** What the runtime said when it refused the message. */
  error?: string;
}

/**
 * A local workspace on a folder, or a worktree the runtime adds from a
 * checkout on a new branch off a base, on a host (omitted, `local`; a runtime
 * that cannot open one there refuses it with `not-implemented`).
 */
export type WorkspaceSpec = { host?: string } & (
  | {
      isolation: 'local';
      path: string;
      project?: string;
      title?: string;
    }
  | {
      isolation: 'worktree';
      /** The checkout the worktree is added from. */
      path: string;
      project?: string;
      title?: string;
      /** The new branch. */
      branch: string;
      /** The ref the branch starts from. */
      base: string;
      /** The worktree folder's name. */
      slug: string;
    }
);

export interface RuntimeWorkspaces {
  /** Open a workspace: its ID and, when the runtime says, its folder. */
  create(spec: WorkspaceSpec): RuntimeWorkspace;
  list(options?: { timeoutMs?: number }): RuntimeWorkspace[];
  /** Archive a workspace; the runtime removes a clean worktree with its last one. */
  archive(id: string): void;
}

/** A runtime write a dry run describes instead of making. */
export type DescribedOperation =
  | { kind: 'start'; spec: SessionSpec }
  | { kind: 'workspace.create'; spec: WorkspaceSpec }
  | { kind: 'workspace.archive'; id: string };

/** Whether the runtime's own process that runs sessions' turns is running. */
export interface SupervisorHealth {
  alive: boolean;
  /** What the runtime read, for a line that says so: the holder's pid, or why none runs. */
  detail: string;
}

export interface PendingRequest {
  id: string;
  agentId: string;
  name: string;
  description: string;
  kind?: string;
  input?: unknown;
}

/**
 * Every read and write fails with a RuntimeError; `send` and `resume` answer a
 * Delivery instead, since a refused message is an expected outcome.
 */
export interface AgentRuntime {
  /** Throws on an unreadable list. */
  pendingRequests(): PendingRequest[];
  /** Best-effort enrichment of project-owned dialogs only. */
  requestDetails?(requests: PendingRequest[]): void;
  /** Refuse exactly this request. A reply racing the refusal is success. */
  denyRequest(agent: string, request: string, reason: string): void;
  readonly kind: RuntimeKind;
  /** The providers this runtime can start, each available or not with why. */
  providers(): ProviderInfo[];
  /**
   * Where the files a prompt names are as a session on that host opens them;
   * a runtime without one runs every session on the installation's host
   * (LOCAL_PATHS). A RuntimeError when the host is not listed or its runner
   * does not answer.
   */
  paths?(host: string): HostPaths;
  /** A runner already trusted for this host, including its session store and transport. */
  reviewHost?(
    name: string,
  ):
    | Pick<
        ReturnType<typeof import('./standalone/ssh.ts').sshHost>,
        'scratch' | 'scratchEntries' | 'remove'
      >
    | undefined;
  /** Sample a remote builder between turns and alert the lead once per outage. */
  checkBuilder?(
    id: string,
    task: string,
    notify: (message: string) => boolean,
  ): void;
  releaseBuilder?(
    id: string,
    reason: string,
    acceptLoss: boolean,
    base: string,
    upstream: (branch: string) => string | undefined,
    report: (message: string) => void,
  ): void;
  /** A runner may be unavailable even after its last turn was declared lost. */
  remoteWork?(id: string): 'free' | 'busy' | 'unread' | 'offline';
  start(spec: SessionSpec): StartedSession;
  list(scope?: ListScope): RuntimeSession[];
  send(
    id: string,
    message: string,
    behavior?: SendBehavior,
    options?: SendOptions,
  ): Delivery;
  /** A session's detail; a RuntimeError of reason `not-found` when the runtime has no such session. */
  inspect(id: string): SessionDetail;
  logs(id: string, tail: number, options?: LogsOptions): SessionLogs;
  /**
   * Archive a session; `force` stops a running turn. `keepWorkspace` leaves
   * its workspace for the caller to archive or reuse (a hard-stopped task's
   * worktree), as Paseo always does; the standalone runtime otherwise settles
   * a worktree it made with the session.
   */
  archive(
    id: string,
    options?: { force?: boolean; keepWorkspace?: boolean },
  ): void;
  /**
   * Hard-delete an archived session with its history (its record and
   * transcript); a RuntimeError of reason `not-found` when the runtime has no
   * such session. The caller checks that the session is archived first (the
   * retention pass, session-retention.ts): Paseo's `delete` would stop a live
   * one, while the standalone runtime refuses any session not archived.
   */
  delete(id: string): void;
  /** Resume a session that stopped (at a usage limit) with a prompt queued behind any running turn. */
  resume(id: string, prompt: string): Delivery;
  /** Wait up to `timeoutSeconds` for a session's turn to end. */
  wait(id: string, timeoutSeconds: number): void;
  workspace: RuntimeWorkspaces;
  usage(): AccountUsage[];
  /** Runtime projects (used by Paseo to locate the project ID for a checkout). */
  projects(): RuntimeProject[];
  /** Active runtime schedules/heartbeats (used by Paseo's heartbeat collector). */
  schedules(): RuntimeSchedule[];
  /** What a write would run, in the runtime's own terms, for a dry run's log. */
  describe(operation: DescribedOperation): string;
  /**
   * Whether the factory's own process that runs the turns is up: the
   * standalone runtime's supervisor, without which a session waiting for a
   * turn lists as `running` and never gets one. A runtime that runs turns in
   * a process of its own (Paseo's daemon, whose absence fails `list`) has none.
   */
  supervisor?(): SupervisorHealth;
  /**
   * When the runtime's process that runs the sessions' turns last started:
   * Paseo's daemon worker (its sessions run as its children, so its start
   * closed every session loaded before it), or the standalone supervisor. A
   * RuntimeError when the runtime cannot say.
   */
  startedAt?(): Date;
}
