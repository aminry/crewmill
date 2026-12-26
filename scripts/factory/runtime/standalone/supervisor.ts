// The standalone runtime's supervisor (docs/plans/easy-setup-and-runtimes.md,
// "Supervisor" and "Turns"): one long-running process (the `agents` launchd
// agent) that runs each session as a series of turns.
//
// - A turn is one provider CLI process that resumes the provider's session
//   with the messages waiting in the inbox. It runs in its own process group
//   (a new session, `detached`), with its prompt on standard input and its
//   output going straight to files in the turn's folder, so it needs nothing
//   from the supervisor while it runs.
// - A session runs one turn at a time, and the installation runs at most the
//   roles file's `maxTurns` at once, besides an interactive session's (the
//   lead the owner talks to), which never waits for a free one.
// - A turn that passes its role's time limit, or that an `interrupt` message
//   is waiting behind, gets SIGTERM on its whole group and every process
//   below its CLI (a CLI may give its tools groups of their own), then SIGKILL
//   after a grace period. The interrupt message goes in the next turn.
// - Everything the supervisor knows is in the session records: a supervisor
//   that restarts finds each running turn by its pid (checked against its
//   command line, so a reused pid is never taken for it), waits for it, and
//   reads its output when it ends. A turn that died with the Mac hands its
//   messages back to the inbox once. A turn that took messages but that no
//   record names (a supervisor stopped as it spawned the CLI) is adopted
//   when its CLI still runs, and its messages go back when none does.
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { processStart, takeLock } from '../../lock.ts';
import { realRunner, type Runner } from '../../runner.ts';
import { hostOf, LOCAL_HOST, SESSION_ID_VARIABLES } from '../runtime.ts';
import { settleArchivedWorkspace } from './archive.ts';
import {
  UUID,
  type ProviderAdapter,
  type TurnInput,
  type TurnReading,
} from './adapter.ts';
import { STANDALONE_ADAPTERS } from './adapters.ts';
import {
  DEFAULT_TURN_MINUTES,
  mcpConfigText,
  readRolesFile,
  roleConfig,
  type RolesFile,
} from './roles.ts';
import {
  createSessionStore,
  writeWhole,
  type ActiveTurn,
  type InboxMessage,
  type SessionRecord,
  type SessionStore,
  type TurnOutcome,
} from './store.ts';
import { addTokens, costGrowth, turnTokens } from './usage.ts';
import { createWorkspaceStore, type WorkspaceStore } from './workspaces.ts';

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

/** A turn's environment: the adapter's, with only this session's identity. */
export function turnEnvironment(
  adapter: ProviderAdapter,
  base: NodeJS.ProcessEnv,
  record: Pick<SessionRecord, 'id' | 'env'>,
): NodeJS.ProcessEnv {
  const env = adapter.turnEnv(base, {
    ...record.env,
    CREWMILL_RUNTIME: 'standalone',
    CREWMILL_SESSION_ID: record.id,
  });
  for (const name of FOREIGN_SESSION) delete env[name];
  return env;
}

/** How long a stopped turn's group gets between SIGTERM and SIGKILL. */
export const STOP_GRACE_MS = 10_000;

/** The note a turn's prompt starts with when it carries messages a lost turn handed back. */
export const REDELIVERY_NOTE =
  'The previous turn ended before it finished (the supervisor or the machine stopped), so the messages below may repeat ones you already saw.';

export interface SupervisorOptions {
  home: string;
  /** The environment turns start from; the session's own variables go on top. */
  env?: NodeJS.ProcessEnv;
  adapters?: Record<string, ProviderAdapter>;
  /** The executable each adapter runs (tests run a stand-in). */
  command?: (adapter: ProviderAdapter) => string;
  now?: () => Date;
  stopGraceMs?: number;
  /** A process's full command line, or '' when it has none. */
  processCommand?: (pid: number) => string;
  /** The group leaders whose command line holds a marker (`groupLeadersNaming`); throws when it cannot tell. */
  groupLeaders?: (marker: string) => number[];
  /** Where the supervisor's own lines go. */
  say?: (line: string) => void;
  /** Runs git for archived sessions' worktrees. */
  run?: Runner;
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

/**
 * The provider session after a turn: an ID the turn's output named fills one
 * the runtime could not fix up front, and the session counts as recorded by
 * the CLI once its output showed it started and the ID is known.
 */
export function providerAfter(
  provider: SessionRecord['provider'],
  reading: Pick<TurnReading, 'sawInit' | 'providerSessionId'>,
): SessionRecord['provider'] {
  const sessionId =
    provider.sessionId ||
    (reading.providerSessionId && UUID.test(reading.providerSessionId)
      ? reading.providerSessionId
      : '');
  return {
    sessionId,
    started: sessionId !== '' && (provider.started || reading.sawInit),
  };
}

/** One turn's prompt from the messages it took, in delivery order. */
export function turnPrompt(messages: readonly InboxMessage[]): string {
  const texts = messages.map((message) => message.text);
  const body = texts.join('\n\n---\n\n');
  return messages.some((message) => (message.redelivered ?? 0) > 0)
    ? `${REDELIVERY_NOTE}\n\n${body}`
    : body;
}

const tail = (text: string, lines = 5) =>
  text.trim().split('\n').slice(-lines).join('\n');

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export class Supervisor {
  readonly store: SessionStore;
  private readonly workspaces: WorkspaceStore;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly adapters: Record<string, ProviderAdapter>;
  private readonly command: (adapter: ProviderAdapter) => string;
  private readonly now: () => Date;
  private readonly stopGraceMs: number;
  private readonly processCommand: (pid: number) => string;
  private readonly groupLeaders: (marker: string) => number[];
  private readonly say: (line: string) => void;
  /**
   * The turn pids this supervisor has seen alive as their CLI. Only these
   * groups get a signal when their CLI has ended: a pid seen only in a record
   * may belong to another process by now.
   */
  private readonly seen = new Set<number>();
  /**
   * Processes below a stopped turn's CLI that SIGTERM reached, each with its
   * start time: a tool may ignore SIGTERM after its CLI has exited and been
   * reparented, where `descendants` no longer finds it, so it gets SIGKILL
   * at the end of the grace period whatever its CLI did.
   */
  private readonly stopping: { pid: number; start: string; killAt: number }[] =
    [];
  /** The turn pids already sent SIGKILL, so it is sent and logged once. */
  private readonly killed = new Set<number>();
  /** The roles file's last error, so it is said once. */
  private rolesError: string | undefined;

  constructor(options: SupervisorOptions) {
    this.home = options.home;
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => new Date());
    this.store = createSessionStore({
      home: options.home,
      env: this.env,
      now: this.now,
    });
    this.workspaces = createWorkspaceStore({
      home: options.home,
      run: options.run ?? realRunner,
      env: this.env,
      now: this.now,
    });
    this.adapters = options.adapters ?? STANDALONE_ADAPTERS;
    this.command = options.command ?? ((adapter) => adapter.command);
    this.stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
    this.processCommand = options.processCommand ?? processCommand;
    this.groupLeaders = options.groupLeaders ?? groupLeadersNaming;
    this.say = options.say ?? ((line) => console.log(line));
  }

  /** One pass over every session: end, stop and start turns as their state says. */
  tick(): void {
    this.killLeftovers();
    let roles: RolesFile | Error;
    try {
      roles = readRolesFile(this.home);
    } catch (error) {
      roles = error as Error;
    }
    const ids = this.store.ids();
    const records = new Map<string, SessionRecord>();
    for (const id of ids) {
      try {
        let record = this.store.read(id);
        if (!record.turn)
          record = this.settleUnrecorded(
            record,
            roles instanceof Error ? undefined : roles,
          );
        if (record.turn) record = this.watchTurn(record);
        records.set(id, record);
      } catch (error) {
        this.say(`session ${id}: ${(error as Error).message}`);
      }
    }
    if (roles instanceof Error) {
      // Said once, not every tick, until the file changes or is fixed.
      if (roles.message !== this.rolesError)
        this.say(
          `no turn starts until the roles file is fixed: ${roles.message}`,
        );
      this.rolesError = roles.message;
      return;
    }
    this.rolesError = undefined;
    let running = [...records.values()].filter((record) => record.turn).length;
    // Free slots go to the sessions whose oldest waiting message is oldest
    // (inbox file names start with their time), so none waits behind the rest;
    // an interactive session (the lead the owner talks to) goes first and
    // starts its turn even when the cap is full.
    const waiting: { record: SessionRecord; first: string }[] = [];
    for (const record of records.values()) {
      if (record.turn || record.held || record.status === 'archived') continue;
      try {
        const first = this.store.inbox(record.id)[0];
        if (first) waiting.push({ record, first: first.file });
      } catch (error) {
        this.say(`session ${record.id}: ${(error as Error).message}`);
      }
    }
    waiting.sort(
      (a, b) =>
        Number(!!b.record.interactive) - Number(!!a.record.interactive) ||
        a.first.localeCompare(b.first),
    );
    for (const { record } of waiting) {
      if (running >= roles.maxTurns && !record.interactive) break;
      try {
        if (this.startTurn(record, roles)) running++;
      } catch (error) {
        this.say(`session ${record.id}: ${(error as Error).message}`);
      }
    }
  }

  /**
   * Run until `signal` aborts, a tick every `intervalMs`. Holds the
   * supervisor lock, so one supervisor runs per home. Turns keep running when
   * it stops; the next supervisor picks them up.
   */
  async run(
    options: {
      intervalMs?: number;
      signal?: AbortSignal;
      stopWhen?: () => boolean;
    } = {},
  ): Promise<void> {
    // A new installation's home has no sessions folder until its first start.
    this.store.ensureRoot();
    const release = takeLock(this.store.supervisorLock, {
      timeoutMs: 15_000,
    });
    try {
      while (!options.signal?.aborted && !options.stopWhen?.()) {
        try {
          this.tick();
        } catch (error) {
          this.say(`tick failed: ${(error as Error).message}`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.intervalMs ?? 1000);
          options.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
    } finally {
      release();
    }
  }

  /**
   * Settle a turn that took messages but that no record names: a supervisor
   * stopped in the short span around its CLI's spawn, or the record could not
   * be written after it (`startTurn`). Only a supervisor claims, and within
   * one tick, so a claim a tick finds is such a turn. Left as it is, the
   * session would list as `running` with no turn ever coming. A CLI that
   * still runs for the session (it leads its own group, so it outlives the
   * supervisor) is adopted as that turn, which `watchTurn` then ends from its
   * output or stops at its deadline, so a second CLI never runs beside it;
   * with none, the messages go back to the inbox (`setTurnAside`). A turn
   * that cannot be settled throws, and the tick starts none for the session.
   */
  private settleUnrecorded(
    record: SessionRecord,
    roles: RolesFile | undefined,
  ): SessionRecord {
    const n = record.turns + 1;
    if (!this.store.turnMessages(record.id, n).length) return record;
    // Unsettled when it cannot be told which process is the turn's CLI: a
    // listing that failed, or more than one leader naming the folder (someone
    // following a turn's output), so neither a second CLI nor the wrong one.
    const leaders = this.groupLeaders(`${this.store.folder(record.id)}/`);
    if (leaders.length > 1)
      throw new Error(
        `turn ${n} was never recorded, and processes ${leaders.join(', ')} all name the session's folder, so none is adopted as its CLI`,
      );
    const [pid] = leaders;
    if (pid === undefined) {
      // An archived session's messages reach no turn: they stay where they are.
      if (record.status === 'archived') return record;
      this.setTurnAside(
        record,
        n,
        'was never recorded, and no CLI runs for it',
      );
      return this.store.read(record.id);
    }
    this.seen.add(pid);
    const startedAt = this.now();
    const minutes = roles
      ? roleConfig(roles, record.role).turnMinutes
      : DEFAULT_TURN_MINUTES;
    const adopted = this.store.update(record.id, (current) =>
      current.turn
        ? current
        : {
            ...current,
            turns: n,
            status: current.status === 'archived' ? 'archived' : 'running',
            reason: undefined,
            turn: {
              n,
              pid,
              startedAt: startedAt.toISOString(),
              deadline: new Date(
                startedAt.getTime() + minutes * 60_000,
              ).toISOString(),
            },
            lastActivityAt: startedAt.toISOString(),
          },
    );
    this.store.log(
      record.id,
      `turn ${n} was never recorded, but its CLI still runs (pid ${pid}): adopted as turn ${n}`,
    );
    return adopted;
  }

  /**
   * Put back in the inbox the messages turn `n` took, for a turn that no
   * record names and no CLI runs: in their own places, and marked as
   * redelivered when its CLI wrote output, since it may have seen them. The
   * turn's folder moves aside, so the turn that takes them starts in a clean one.
   */
  private setTurnAside(record: SessionRecord, n: number, why: string): void {
    const folder = this.store.turnPath(record.id, n);
    const ran = readText(join(folder, 'output.jsonl')).trim() !== '';
    const moved = this.store.unclaim(record.id, n, ran);
    renameSync(folder, `${folder}.orphaned-${this.now().getTime()}`);
    this.store.log(
      record.id,
      `turn ${n} took ${moved} message(s) and ${why}: back in the inbox${ran ? ', marked as redelivered, since its CLI wrote output' : ''}`,
    );
  }

  /** SIGKILL what SIGTERM reached below a stopped CLI and still runs past the grace period. */
  private killLeftovers(): void {
    const now = this.now().getTime();
    for (const entry of [...this.stopping]) {
      if (now < entry.killAt) continue;
      this.stopping.splice(this.stopping.indexOf(entry), 1);
      // The same process: a pid reused since has another start time.
      if (!entry.start || processStart(entry.pid) !== entry.start) continue;
      try {
        process.kill(entry.pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
  }

  /**
   * Whether the turn's CLI still runs: its pid is alive and is still that CLI,
   * whose command line names a file in the session's folder (every adapter's
   * turn does: Claude Code's MCP config, Codex's last message, Antigravity's
   * log), since a provider's own session ID is not known before a first turn.
   */
  private leaderAlive(record: SessionRecord, turn: ActiveTurn): boolean {
    if (!exists(turn.pid)) return false;
    return this.processCommand(turn.pid).includes(
      `${this.store.folder(record.id)}/`,
    );
  }

  private stopTurn(
    record: SessionRecord,
    why: NonNullable<ActiveTurn['stopping']>['why'],
  ): SessionRecord {
    const turn = record.turn!;
    const killAt = this.now().getTime() + this.stopGraceMs;
    for (const pid of signalTurn(turn.pid, 'SIGTERM'))
      this.stopping.push({ pid, start: processStart(pid), killAt });
    this.store.log(
      record.id,
      `turn ${turn.n}: ${why}, SIGTERM to its process group and the processes below it`,
    );
    return this.store.update(record.id, (current) =>
      current.turn?.n === turn.n
        ? {
            ...current,
            turn: {
              ...current.turn,
              stopping: { at: this.now().toISOString(), why },
            },
          }
        : current,
    );
  }

  /** Check a running turn: end it when its CLI is gone, stop it when it must stop. */
  private watchTurn(record: SessionRecord): SessionRecord {
    const turn = record.turn!;
    if (!this.leaderAlive(record, turn)) return this.endTurn(record);
    this.seen.add(turn.pid);
    const now = this.now().getTime();
    if (turn.stopping) {
      if (
        now - Date.parse(turn.stopping.at) >= this.stopGraceMs &&
        !this.killed.has(turn.pid)
      ) {
        this.killed.add(turn.pid);
        signalTurn(turn.pid, 'SIGKILL');
        this.store.log(
          record.id,
          `turn ${turn.n}: SIGKILL to its process group and the processes below it`,
        );
      }
      return record;
    }
    if (record.status === 'archived') return this.stopTurn(record, 'archived');
    if (now >= Date.parse(turn.deadline))
      return this.stopTurn(record, 'timed-out');
    if (
      this.store
        .inbox(record.id)
        .some(({ message }) => message.behavior === 'interrupt')
    )
      return this.stopTurn(record, 'interrupted');
    return record;
  }

  /** A turn's CLI has ended: read its output, settle the record, hand back what a lost turn took. */
  private endTurn(record: SessionRecord): SessionRecord {
    const turn = record.turn!;
    // Whatever the CLI started and left behind goes with it, when this
    // supervisor saw the CLI itself (so the group is still the turn's).
    if (this.seen.delete(turn.pid)) signalGroup(turn.pid, 'SIGKILL');
    this.killed.delete(turn.pid);
    const folder = this.store.turnPath(record.id, turn.n);
    const adapter = this.adapters[record.entry.provider];
    const endedAt = this.now().toISOString();
    const day = endedAt.slice(0, 10);
    const reading = adapter?.readOutput(
      readText(join(folder, 'output.jsonl')),
      record.entry,
      day,
    ) ?? {
      sawInit: false,
      texts: [],
    };
    const stderr = tail(readText(join(folder, 'stderr.log')));
    const result = reading.result;
    let outcome: TurnOutcome;
    if (turn.stopping)
      outcome = turn.stopping.why === 'timed-out' ? 'timed-out' : 'interrupted';
    else if (result) outcome = result.isError ? 'failed' : 'completed';
    else outcome = 'lost';
    // A CLI that reports its turn's tokens gives the turn's own cost. Claude
    // Code reports its session's total; a turn costs what the total grew by
    // since the last result, which also counts a stopped turn's cost (it has no
    // result of its own). A total that went down started again: all of it is
    // new, unless it is the same total in different last digits (costGrowth).
    const before = record.providerCostUsd ?? 0;
    const total =
      reading.turnCostUsd === undefined ? result?.sessionCostUsd : undefined;
    const costUsd =
      reading.turnCostUsd ??
      (total === undefined ? 0 : costGrowth(before, total));
    // The tokens by billing class, counted the same way, per model.
    const models = result?.modelUsage;
    const tokens = models ? turnTokens(record.providerUsage, models) : {};
    // A turn the provider refused at the usage limit, by its own word; a turn
    // that still completed (on overage) is no limit, as Paseo reads limits
    // only from failed sessions.
    const limit = outcome === 'failed' ? reading.quota?.rejected : undefined;

    let error: string | undefined;
    let handedBack = 0;
    if (outcome === 'failed')
      error =
        [...(result?.errors ?? []), result?.text ?? '']
          .filter(Boolean)
          .join('; ') ||
        stderr ||
        `the CLI reported an error (${result?.subtype ?? 'no detail'})`;
    else if (outcome === 'timed-out')
      error = `turn ${turn.n} passed its time limit (deadline ${turn.deadline})`;
    else if (outcome === 'lost' && record.status !== 'archived') {
      const messages = this.store.turnMessages(record.id, turn.n);
      const again = messages.filter(
        (message) => (message.redelivered ?? 0) < 1,
      );
      for (const message of again) {
        this.store.enqueue(record.id, message.text, message.behavior, {
          redelivered: (message.redelivered ?? 0) + 1,
        });
        handedBack++;
      }
      if (handedBack < messages.length || !messages.length)
        error = `turn ${turn.n} ended without a result${stderr ? `: ${stderr}` : ''}`;
    }

    // A resumed session the CLI says it never recorded would fail every later
    // turn the same way: forget its ID and hold its turns, with all of the
    // turn's messages back in the inbox (a lost turn's once-redelivered ones
    // too: the CLI kept none of them, so nothing can repeat), so `resume`
    // starts a new provider session knowingly, without the old one's history.
    const forgotten =
      outcome !== 'completed' &&
      record.provider.started &&
      !!record.provider.sessionId &&
      !!adapter?.sessionUnknown?.(
        [stderr, ...(result?.errors ?? [])].join('\n'),
        record.provider.sessionId,
      );
    if (forgotten) {
      error = `${adapter!.command} has no record of its session ${record.provider.sessionId}, so the session starts a new one at its next turn${error ? `: ${error}` : ''}`;
      // The lost branch above already handed back those not yet redelivered.
      const lost = outcome === 'lost';
      if (record.status !== 'archived')
        for (const message of this.store.turnMessages(record.id, turn.n))
          if (!lost || (message.redelivered ?? 0) >= 1) {
            this.store.enqueue(record.id, message.text, message.behavior, {
              redelivered: (message.redelivered ?? 0) + 1,
            });
            handedBack++;
          }
    }

    for (const text of reading.texts)
      this.store.log(record.id, `assistant: ${text}`);
    this.store.log(
      record.id,
      `turn ${turn.n} ${outcome}, $${costUsd.toFixed(4)}${handedBack ? `, ${handedBack} message(s) back in the inbox` : ''}${limit ? `, at the usage limit${limit.resetsAt ? ` until ${limit.resetsAt}` : ''}` : ''}${error ? `: ${error}` : ''}`,
    );
    const quota = reading.quota && {
      observedAt: reading.quota.observedAt ?? endedAt,
      windows: reading.quota.windows,
    };
    const ended = this.store.update(record.id, (current) => {
      if (current.turn?.n !== turn.n) return current;
      const rest = { ...current };
      delete rest.turn;
      const failed = outcome === 'failed' || outcome === 'timed-out' || !!error;
      const newerQuota =
        quota?.windows.length &&
        (!current.quota || current.quota.observedAt <= quota.observedAt);
      return {
        ...rest,
        provider: forgotten
          ? { sessionId: '', started: false }
          : providerAfter(current.provider, reading),
        costUsd: current.costUsd + costUsd,
        ...(total === undefined ? {} : { providerCostUsd: total }),
        // A model a result leaves out keeps its totals, so its next turn
        // counts from them and not from zero.
        ...(models
          ? { providerUsage: { ...current.providerUsage, ...models } }
          : {}),
        ...(Object.keys(tokens).length
          ? {
              tokens: {
                ...current.tokens,
                [day]: addTokens(current.tokens?.[day], tokens),
              },
            }
          : {}),
        ...(newerQuota ? { quota } : {}),
        lastTurn: {
          n: turn.n,
          outcome,
          endedAt,
          costUsd,
          ...(error ? { error } : {}),
          ...(limit ? { limit } : {}),
        },
        lastActivityAt: endedAt,
        ...(current.status === 'archived'
          ? {}
          : failed
            ? {
                status: 'failed' as const,
                reason: error,
                ...(forgotten ? { held: error } : {}),
              }
            : { status: 'idle' as const, reason: undefined }),
      };
    });
    if (ended.status === 'archived')
      settleArchivedWorkspace(this.store, this.workspaces, record.id);
    return ended;
  }

  /** Mark a session failed with turns held until `resume`; its messages stay in the inbox. */
  private hold(record: SessionRecord, reason: string, n?: number): false {
    this.store.log(record.id, `turns held until resume: ${reason}`);
    this.store.update(record.id, (current) => ({
      ...current,
      ...(n === undefined ? {} : { turns: n }),
      status: current.status === 'archived' ? 'archived' : 'failed',
      reason,
      held: reason,
    }));
    return false;
  }

  /** Start the session's next turn with every waiting message; false when none started. */
  private startTurn(record: SessionRecord, roles: RolesFile): boolean {
    // A session placed on another host never runs here (SessionSpec.host).
    if (hostOf(record) !== LOCAL_HOST)
      return this.hold(
        record,
        `its turns run on host ${hostOf(record)}, and this supervisor runs turns only on ${LOCAL_HOST}`,
      );
    const adapter = this.adapters[record.entry.provider];
    if (!adapter)
      return this.hold(
        record,
        `no standalone adapter runs provider ${record.entry.provider}`,
      );
    const n = record.turns + 1;
    const role = roleConfig(roles, record.role);
    // The CLI's own environment, the session's variables (`HOME` included)
    // over the supervisor's, is what decides what it loads.
    const env = turnEnvironment(adapter, this.env, record);
    const hostRefusal = adapter.hostRefusal(env);
    if (hostRefusal) return this.hold(record, hostRefusal);
    const roleRefusal = adapter.roleRefusal(role);
    if (roleRefusal)
      return this.hold(record, `role ${record.role}: ${roleRefusal}`);
    const mcpConfigPath = this.store.mcpConfigPath(record.id);
    const folder = this.store.turnPath(record.id, n);
    // Everything that can refuse comes before the messages leave the inbox.
    const turnInput: TurnInput = {
      providerSessionId: record.provider.sessionId,
      resume: record.provider.started,
      entry: record.entry,
      ...(record.title ? { title: record.title } : {}),
      mcpConfigPath,
      turnFolder: folder,
      role,
    };
    let args: string[];
    let cliEnv: NodeJS.ProcessEnv;
    try {
      args = adapter.turnArgs(turnInput);
      cliEnv = { ...env, ...adapter.turnVariables?.(turnInput) };
    } catch (error) {
      return this.hold(record, (error as Error).message);
    }
    const marker = `${this.store.folder(record.id)}/`;
    if (!args.some((arg) => arg.includes(marker)))
      return this.hold(
        record,
        `the ${adapter.provider} adapter's turn names no file in the session folder, so its CLI could not be told from another process`,
      );
    writeWhole(mcpConfigPath, mcpConfigText(role));
    const messages = this.store.claim(record.id, n);
    if (!messages.length) return false;
    const prompt = turnPrompt(messages);
    writeWhole(join(folder, 'prompt.txt'), prompt);
    // The CLI's standard input: the prompt, or the adapter's framing of it.
    const stdin = adapter.turnInput(prompt);
    if (stdin !== prompt) writeWhole(join(folder, 'input.txt'), stdin);
    const input = openSync(
      join(folder, stdin === prompt ? 'prompt.txt' : 'input.txt'),
      'r',
    );
    const output = openSync(join(folder, 'output.jsonl'), 'a', 0o600);
    const errors = openSync(join(folder, 'stderr.log'), 'a', 0o600);
    let pid: number | undefined;
    let spawnError = '';
    try {
      const child = spawn(this.command(adapter), args, {
        cwd: record.cwd,
        env: cliEnv,
        detached: true,
        stdio: [input, output, errors],
      });
      child.on('error', () => {});
      child.unref();
      pid = child.pid;
    } catch (error) {
      spawnError = (error as Error).message;
    } finally {
      closeSync(input);
      closeSync(output);
      closeSync(errors);
    }
    const startedAt = this.now();
    if (!pid) {
      // The messages reached no CLI: they go back, and turns wait for resume
      // instead of failing again every tick.
      this.store.unclaim(record.id, n);
      return this.hold(
        record,
        `turn ${n} could not start ${this.command(adapter)} in ${record.cwd}${spawnError ? `: ${spawnError}` : ''}`,
        n,
      );
    }
    this.seen.add(pid);
    // The record names the turn first, so nothing after this can leave a CLI
    // no record tracks; should this write fail, the next tick adopts the CLI
    // (`settleUnrecorded`), and no turn starts for the session until then.
    this.store.update(record.id, (current) => ({
      ...current,
      turns: n,
      status: current.status === 'archived' ? 'archived' : 'running',
      reason: undefined,
      turn: {
        n,
        pid,
        startedAt: startedAt.toISOString(),
        deadline: new Date(
          startedAt.getTime() + role.turnMinutes * 60_000,
        ).toISOString(),
      },
      lastActivityAt: startedAt.toISOString(),
    }));
    for (const message of messages)
      this.store.log(record.id, `${message.behavior}: ${message.text}`);
    this.store.log(record.id, `turn ${n} started (pid ${pid})`);
    return true;
  }
}
