import { commitEnvironment, turnIdentity } from '../../commit-identity.ts';
import { sessionName } from '../../scratch-root.ts';
// The turn-host seam (docs/plans/remote-runtime.md, "The turn-host seam"):
// every spawn, signal, process listing and git call the standalone supervisor
// makes goes through one `TurnHost`, so the same supervisor can run a
// session's turns on the installation's own host or, in a later step, on a
// remote host through its runner. The supervisor keeps every record; a host
// only runs turns, says whether they still run, signals them and runs git.
//
// The local host here is the code the supervisor ran before the seam: a turn
// is a provider CLI in its own process group (spawned `detached`), with its
// output going straight to files in the session's turn folder, found again by
// its pid, checked against its command line.
import type { FolderReading, Removal } from '../../runner-folders.ts';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  closeSync,
  openSync,
  mkdirSync,
  lstatSync,
  accessSync,
  constants,
  realpathSync,
  statSync,
} from 'node:fs';
import { geminiWorkspaceRefusal } from './gemini.ts';
import { geminiCredentials } from './gemini-key.ts';
import { basename, isAbsolute, join, resolve, delimiter } from 'node:path';
import { processStart } from '../../lock.ts';
import { realRunner, type RunResult, type Runner } from '../../runner.ts';
import {
  LOCAL_HOST,
  REVIEW_FOLDER,
  SESSION_ID_VARIABLES,
  type SharedFile,
} from '../runtime.ts';
import type { SharedCopy } from './shared-files.ts';
import type { ProviderAdapter } from './adapter.ts';
import { writeWhole, type SessionStore } from './store.ts';

export { LOCAL_HOST } from '../runtime.ts';

/** A turn the supervisor's record names: the session, its number, and the CLI's pid on the host. */
export interface TurnRef {
  session: string;
  n: number;
  pid: number;
  /** The session's shared files (SessionSpec.files), which a remote host's poll mirrors back. */
  files?: readonly SharedFile[];
}

/** What starting one turn hands its host, as data. */
export interface TurnLaunch {
  session: string;
  n: number;
  /** The adapter whose `turnEnv` builds the turn's environment on the host. */
  provider: string;
  command: string;
  args: readonly string[];
  cwd: string;
  /**
   * The session's variables, as `launchVariables` leaves them for the host:
   * every one on the local host, only the allow-listed ones on a remote host.
   */
  variables: Record<string, string>;
  /** The adapter's variables from the turn itself (`turnVariables`), over the environment. */
  turnVariables: Record<string, string>;
  /** Files the host writes before the CLI starts, by their paths there: the role's MCP file and the standard input. */
  files: readonly { path: string; text: string }[];
  /** The file the CLI's standard input comes from, one of `files`. */
  stdin: string;
  /** The turn's folder on the host, where the CLI's output and standard error go. */
  folder: string;
  /**
   * The installation's copies of the session's shared files, by their paths
   * there, which a remote host writes before the CLI starts (shared-files.ts);
   * the remote host's start adds them, so a record never holds them.
   */
  shared?: readonly SharedCopy[];
}

export type TurnStart =
  { pid: number } | { error: string; retryLater?: boolean };

export interface TurnHost {
  /** The host's ID in records and listings; `local` for the installation's own. */
  readonly name: string;
  /**
   * The scratch root a session there gets as `FACTORY_SCRATCH`, for a remote
   * host; the local host leaves the session's own.
   */
  readonly scratch?: string;
  /** A session's folder as the host's CLI sees it: a file in it on a turn's command line marks the CLI as the session's. */
  sessionFolder(session: string): string;
  /** The role's MCP file of a session, as the host's CLI sees it. */
  mcpConfigPath(session: string): string;
  /**
   * A turn's own folder, as the host's CLI sees it: inside the session's
   * folder, since a file an adapter names in it may be the only path on the
   * CLI's command line that marks it as the session's.
   */
  turnFolder(session: string, n: number): string;
  /** Why the host cannot run this provider's turns for a session with these variables, from what the CLI would load there; null when it can. */
  refusal(
    provider: string,
    variables: Record<string, string>,
    turn?: Pick<TurnLaunch, 'cwd' | 'args'>,
  ): string | null;
  /**
   * Start a turn's CLI; the error when none started. It throws only when
   * nothing started (the turn's files could not be written), and the turn's
   * messages then go back to the inbox. A remote host sends the session's
   * shared files with it; on the local host they are where the session opens them.
   */
  start(launch: TurnLaunch, files?: readonly SharedFile[]): TurnStart;
  /**
   * Whether each turn's CLI still runs, in order. Called once a tick, with no
   * turns too: a host also sends SIGKILL then to what a SIGTERM reached below
   * a stopped CLI once the grace period has passed, whatever its CLI did.
   * A remote host also answers `missing` for a turn its runner does not know,
   * `unavailable` for one it could not read, `draining` for a CLI that has
   * ended with the byte count of its larger remaining stream, and `output-cap` or `stderr-cap`
   * for a turn whose stream passed its cap (remote-limits.ts).
   */
  poll(
    turns: readonly TurnRef[],
  ): (
    | boolean
    | 'missing'
    | { draining: number }
    | 'unavailable'
    | 'output-cap'
    | 'stderr-cap'
  )[];
  /**
   * Signal a running turn's process group and every process below its CLI. A
   * SIGTERM's reach gets SIGKILL after the grace period (`poll`). A remote
   * host answers whether its runner still sees the turn running.
   */
  signal(turn: TurnRef, signal: 'SIGTERM' | 'SIGKILL'): boolean | void;
  /** A turn's CLI has ended: whatever it left in its group goes, when the host saw that CLI itself. */
  finish(turn: TurnRef): void;
  /** The process group leaders whose command line names a session's folder (adoption); throws when it cannot tell. */
  leaders(session: string): number[];
  /** Git in a clone or worktree there. */
  git(cwd: string, args: readonly string[], token?: string): RunResult;
  /** A remote runner reports evidence. The installation applies its retention policy. */
  scratchEntries?(
    skip?: (reason: string) => void,
    review?: string,
  ): {
    scratch: FolderReading[];
    worktrees: string[];
  };
  /** Revalidate the installation's choice on the runner before deleting. */
  readonly containers?: boolean;
  remove?(item: Removal): void | 'dirty';
}

/**
 * Variables that name a session of another runtime (a supervisor started
 * from a Paseo agent's shell has them): a turn must not pass for that
 * session, so a `crewmill verdict` it runs names its own (`CREWMILL_SESSION_ID`).
 */
const FOREIGN_SESSION = [
  ...SESSION_ID_VARIABLES.filter((name) => name !== 'CREWMILL_SESSION_ID'),
  'PASEO_AGENT_CWD',
  'PASEO_WORKSPACE_ID',
];

/** A session's own variables for its turns: its spec's, with its identity on this runtime. */
export function sessionVariables(record: {
  id: string;
  env?: Record<string, string>;
}): Record<string, string> {
  return {
    ...record.env,
    CREWMILL_RUNTIME: 'standalone',
    CREWMILL_SESSION_ID: record.id,
  };
}

/** A turn's environment: the adapter's, with only this session's identity. */
export function turnEnvironment(
  adapter: ProviderAdapter,
  base: NodeJS.ProcessEnv,
  record: { id: string; env?: Record<string, string> },
): NodeJS.ProcessEnv {
  return hostEnvironment(adapter, base, sessionVariables(record));
}

function withoutGitOverrides(variables: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(variables).filter(
      ([key]) => !/^GIT_(?:AUTHOR_|COMMITTER_|CONFIG)/i.test(key),
    ),
  );
}

function hostEnvironment(
  adapter: ProviderAdapter,
  base: NodeJS.ProcessEnv,
  variables: Record<string, string>,
): NodeJS.ProcessEnv {
  // Only the two validated identity fields can choose the turn's Git
  // identity. The runner supplies its own hook path and config precedence.
  const identity = turnIdentity(variables);
  const env = adapter.turnEnv(base, withoutGitOverrides(variables));
  if (identity) {
    for (const key of Object.keys(env))
      if (/^GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_.*|VALUE_.*)$/.test(key))
        delete env[key];
    Object.assign(env, commitEnvironment(identity));
  }
  for (const name of FOREIGN_SESSION) delete env[name];
  delete env.GEMINI_API_KEY;
  return env;
}

/**
 * The only session variables a turn on a remote host gets: its identity, its
 * relay token, configured Git author, its role and its scratch root (always the host's own, when
 * the host has one, and never the installation's). The host
 * builds the rest of the turn's environment from its own user's, so the
 * supervisor's environment (provider keys, a token exported to its job) and
 * the spec's other variables (installation paths such as `FACTORY_HOME`)
 * stay on the installation.
 */
export const REMOTE_SESSION_VARIABLES = [
  'CREWMILL_SESSION_ID',
  'CREWMILL_RUNTIME',
  'CREWMILL_RELAY_TOKEN',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'FACTORY_AGENT_ROLE',
  'FACTORY_SCRATCH',
] as const;

/** A session's variables as a turn on this host gets them. */
export function launchVariables(
  host: Pick<TurnHost, 'name' | 'scratch'>,
  variables: Record<string, string>,
): Record<string, string> {
  if (host.name === LOCAL_HOST) return { ...variables };
  const kept: Record<string, string> = {};
  for (const name of REMOTE_SESSION_VARIABLES)
    if (Object.hasOwn(variables, name)) kept[name] = variables[name]!;
  // The installation's scratch root means nothing there: a session gets the
  // host's own, whether or not its spec named one, or none.
  delete kept.FACTORY_SCRATCH;
  if (host.scratch) {
    const folder = basename(variables.FACTORY_SCRATCH ?? '');
    const seat =
      sessionName(folder) && variables.TMPDIR === variables.FACTORY_SCRATCH;
    const review =
      REVIEW_FOLDER.test(folder) &&
      variables.FACTORY_SCRATCH === join(host.scratch, folder);
    kept.FACTORY_SCRATCH =
      seat || review ? join(host.scratch, folder) : host.scratch;
    if (seat) kept.TMPDIR = kept.FACTORY_SCRATCH;
  }
  return kept;
}

/** A process's full command line as `ps` prints it, or '' when it is gone. */
export function processCommand(pid: number): string {
  try {
    return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/**
 * Signal a turn's process group; false when nothing in it can take one. macOS
 * answers EPERM for a group whose only member is an exited CLI not yet reaped.
 */
export function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH' || code === 'EPERM') return false;
    throw error;
  }
}

/** Every process below `pid`, by parent pid, as `ps` lists them now. */
export function descendants(pid: number): number[] {
  let table: string;
  try {
    table = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const line of table.split('\n')) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (!child || !parent) continue;
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found: number[] = [];
  const queue = [...(children.get(pid) ?? [])];
  while (queue.length) {
    const next = queue.shift()!;
    if (found.includes(next)) continue;
    found.push(next);
    queue.push(...(children.get(next) ?? []));
  }
  return found;
}

/**
 * Signal a running turn: its CLI's process group, and every process below the
 * CLI, since a CLI may run its tools in groups of their own (Claude Code does).
 * Call it only for a CLI just checked to be the turn's own.
 */
export function signalTurn(pid: number, signal: NodeJS.Signals): number[] {
  const below = descendants(pid);
  signalGroup(pid, signal);
  const reached: number[] = [];
  for (const child of below)
    try {
      process.kill(child, signal);
      reached.push(child);
    } catch {
      // Gone already, or no longer ours to signal.
    }
  return reached;
}

/**
 * The process group leaders whose command line holds `marker`, as `ps` lists
 * them now: a turn's CLI leads its own group (spawned `detached`), and its
 * command line names a file in its session's folder. Throws when `ps` cannot
 * list them, since an empty answer would read as no CLI running.
 */
export function groupLeadersNaming(marker: string): number[] {
  const table = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,pgid=,command='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 16 * 1024 * 1024,
  });
  const found: number[] = [];
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match && match[1] === match[2] && match[3]!.includes(marker))
      found.push(Number(match[1]));
  }
  return found;
}

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** How long a stopped turn's group gets between SIGTERM and SIGKILL. */
export const STOP_GRACE_MS = 10_000;

export interface LocalTurnHostOptions {
  wrapTurn?: (launch: TurnLaunch) => {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
  };
  /** A local supervisor settles the cwd itself, so wait for its child to
   * be reaped. A remote runner reports CLI liveness to its caller. */
  waitForExit?: boolean;
  /** The installation's session store: the local host's paths are its folders. */
  store: Pick<SessionStore, 'folder' | 'mcpConfigPath' | 'turnPath'>;
  /** The environment turns start from; the session's own variables go on top. */
  env: NodeJS.ProcessEnv;
  adapters: Record<string, ProviderAdapter>;
  now?: () => Date;
  stopGraceMs?: number;
  /** A process's full command line, or '' when it has none. */
  processCommand?: (pid: number) => string;
  /** The group leaders whose command line holds a marker (`groupLeadersNaming`); throws when it cannot tell. */
  groupLeaders?: (marker: string) => number[];
  /** Runs git. */
  run?: Runner;
}

/** The installation's own host: today's processes, in its own session folders. */
export function createLocalTurnHost(options: LocalTurnHostOptions): TurnHost {
  const { store, env: base, adapters } = options;
  const now = options.now ?? (() => new Date());
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  const command = options.processCommand ?? processCommand;
  const groupLeaders = options.groupLeaders ?? groupLeadersNaming;
  const run = options.run ?? realRunner;
  /**
   * The turn pids this host has seen alive as their CLI. Only these groups get
   * a signal when their CLI has ended: a pid seen only in a record may belong
   * to another process by now.
   */
  const seen = new Set<number>();
  // A child can lose its command line on exit before Node reaps it.
  // Keep its workspace until the exit event confirms it is gone.
  const children = new Map<number, string>();
  /**
   * Processes below a stopped turn's CLI that SIGTERM reached, each with its
   * start time: a tool may ignore SIGTERM after its CLI has exited and been
   * reparented, where `descendants` no longer finds it, so it gets SIGKILL
   * at the end of the grace period whatever its CLI did.
   */
  const stopping: { pid: number; start: string; killAt: number }[] = [];
  const marker = (session: string) => `${store.folder(session)}/`;
  const adapter = (provider: string) => {
    const found = adapters[provider];
    if (!found)
      throw new Error(`no standalone adapter runs provider ${provider}`);
    return found;
  };

  /** SIGKILL what SIGTERM reached below a stopped CLI and still runs past the grace period. */
  const killLeftovers = () => {
    const at = now().getTime();
    for (const entry of [...stopping]) {
      if (at < entry.killAt) continue;
      stopping.splice(stopping.indexOf(entry), 1);
      // The same process: a pid reused since has another start time.
      if (!entry.start || processStart(entry.pid) !== entry.start) continue;
      try {
        process.kill(entry.pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
  };

  return {
    name: LOCAL_HOST,
    sessionFolder: (session) => store.folder(session),
    mcpConfigPath: (session) => store.mcpConfigPath(session),
    turnFolder: (session, n) => store.turnPath(session, n),

    refusal(provider, variables, turn) {
      // The CLI's own environment, the session's variables (`HOME` included)
      // over the supervisor's, is what decides what it loads.
      const one = adapter(provider);
      const why = one.hostRefusal(hostEnvironment(one, base, variables));
      if (why || provider !== 'gemini' || !turn) return why;
      return geminiWorkspaceRefusal(turn.cwd, turn.args);
    },

    start(launch) {
      let env: NodeJS.ProcessEnv = {
        ...hostEnvironment(adapter(launch.provider), base, launch.variables),
        ...withoutGitOverrides(launch.turnVariables),
      };
      let command = launch.command;
      let args = [...launch.args];
      if (launch.provider === 'gemini') {
        // Node starts the filter even when there is no Gemini executable.
        // Hold the messages before claiming a successful launch in that case.
        const search = (env.PATH ?? '/usr/bin:/bin')
          .split(delimiter)
          .filter(isAbsolute);
        // A node shebang may resolve its interpreter through PATH too.
        env.PATH = search.join(delimiter);
        const paths = command.includes('/')
          ? isAbsolute(command)
            ? ['']
            : []
          : search;
        const executable = paths
          .map((dir) => resolve(dir, command))
          .find((path) => {
            try {
              accessSync(path, constants.X_OK);
              return statSync(path).isFile();
            } catch {
              return false;
            }
          });
        if (!executable)
          return {
            error: 'Gemini CLI is missing or not executable on the turn host',
          };
        command = executable;
        const conflict = geminiWorkspaceRefusal(launch.cwd, args);
        if (conflict) return { error: conflict };
        args = [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          fileURLToPath(new URL('./gemini-turn.ts', import.meta.url)),
          command,
          ...args,
        ];
        command = process.execPath;
      }
      for (const file of launch.files) {
        if (
          launch.provider !== 'gemini' ||
          file.path !== store.mcpConfigPath(launch.session)
        ) {
          writeWhole(file.path, file.text);
          continue;
        }
        const home = join(store.folder(launch.session), 'gemini-home');
        const workspace = realpathSync(launch.cwd);
        const canonical = join(
          realpathSync(store.folder(launch.session)),
          'gemini-home',
        );
        if (
          workspace === canonical ||
          canonical.startsWith(workspace === '/' ? '/' : workspace + '/')
        )
          return { error: 'Gemini settings must live outside the workspace' };
        env.GEMINI_CLI_HOME = home;
        const settings = join(home, '.gemini');
        for (const dir of [home, settings]) {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const stat = lstatSync(dir);
          if (
            !stat.isDirectory() ||
            stat.mode & 0o077 ||
            stat.uid !== process.getuid?.()
          )
            return { error: 'Gemini settings require an owner-only directory' };
        }
        writeWhole(join(settings, 'settings.json'), file.text);
      }
      // Every descriptor opened is closed, and nothing after the spawn
      // throws, so a throw always means that no CLI started.
      const open: number[] = [];
      const close = () => {
        for (const fd of open)
          try {
            closeSync(fd);
          } catch {
            // Closed already; the CLI has its own copy.
          }
      };
      let input: number, output: number, errors: number;
      try {
        open.push((input = openSync(launch.stdin, 'r')));
        open.push(
          (output = openSync(join(launch.folder, 'output.jsonl'), 'a', 0o600)),
        );
        open.push(
          (errors = openSync(join(launch.folder, 'stderr.log'), 'a', 0o600)),
        );
      } catch (error) {
        close();
        throw error;
      }
      try {
        if (launch.provider === 'gemini') {
          const credentials = geminiCredentials(base.HOME);
          if (credentials.error) return { error: credentials.error };
          delete env.GOOGLE_API_KEY;
          Object.assign(env, credentials);
          const conflict = geminiWorkspaceRefusal(launch.cwd, launch.args);
          if (conflict) return { error: conflict };
        }
        if (options.wrapTurn)
          ({ command, args, env } = options.wrapTurn(launch));
        const child = spawn(command, args, {
          cwd: launch.cwd,
          env,
          detached: true,
          stdio: [input, output, errors],
        });
        child.on('error', () => {});
        child.unref();
        if (!child.pid) return { error: '' };
        const pid = child.pid;
        if (options.waitForExit) {
          children.set(pid, launch.session);
          child.once('exit', () => children.delete(pid));
        }
        seen.add(pid);
        return { pid };
      } catch (error) {
        return { error: (error as Error).message };
      } finally {
        close();
      }
    },

    poll(turns) {
      killLeftovers();
      return turns.map((turn) => {
        if (children.get(turn.pid) === turn.session) return true;
        // Alive and still that CLI, whose command line names a file in the
        // session's folder (every adapter's turn does: Claude Code's MCP
        // config, Codex's last message, Antigravity's log), since a
        // provider's own session ID is not known before a first turn.
        const alive =
          exists(turn.pid) && command(turn.pid).includes(marker(turn.session));
        if (alive) seen.add(turn.pid);
        return alive;
      });
    },

    signal(turn, signal) {
      const reached = signalTurn(turn.pid, signal);
      if (signal !== 'SIGTERM') return;
      const killAt = now().getTime() + stopGraceMs;
      for (const pid of reached)
        stopping.push({ pid, start: processStart(pid), killAt });
    },

    finish(turn) {
      // Whatever the CLI started and left behind goes with it, when this
      // host saw the CLI itself (so the group is still the turn's).
      if (seen.delete(turn.pid)) signalGroup(turn.pid, 'SIGKILL');
    },

    leaders(session) {
      const found = groupLeaders(marker(session));
      // The one leader naming the session's folder is the CLI the supervisor
      // adopts, seen alive; with several (someone following a turn's output)
      // none is adopted, and none is taken for a turn's CLI here either.
      if (found.length === 1) seen.add(found[0]!);
      return found;
    },

    git: (cwd, args) =>
      run('git', ['-C', cwd, ...args], { timeoutMs: 120_000 }),
  };
}
