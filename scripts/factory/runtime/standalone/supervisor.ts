import { geminiPrefix } from './gemini-workspace.ts';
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
// - Every spawn, signal, process listing and git call goes through the
//   supervisor's turn host (turn-host.ts): the installation's own, or, in a
//   later step, a remote host's runner.
import { geminiSettingsError } from './gemini.ts';
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { takeLock } from '../../lock.ts';
import { relayTokenHash as tokenHash } from '../../relay/protocol.ts';
import type { Runner } from '../../runner.ts';
import { readInstallationSettings, type RemoteHost } from '../settings.ts';
import { RunnerRefusal, sshHost, sshCall, type Call } from './ssh.ts';
import {
  formatBytes,
  REMOTE_TURN_LIMITS,
  type RemoteTurnLimits,
} from './remote-limits.ts';
import { hostOf } from '../runtime.ts';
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
import {
  createLocalTurnHost,
  launchVariables,
  LOCAL_HOST,
  sessionVariables,
  STOP_GRACE_MS,
  type TurnHost,
  type TurnRef,
  type TurnStart,
} from './turn-host.ts';
import { addTokens, costGrowth, turnTokens } from './usage.ts';
import {
  hostAnswersChanged,
  nextHostAnswers,
  readHostAnswers,
  writeHostAnswers,
  type HostAnswers,
} from './host-answers.ts';
import { createWorkspaceStore, type WorkspaceStore } from './workspaces.ts';

export {
  descendants,
  groupLeadersNaming,
  processCommand,
  signalGroup,
  signalTurn,
  STOP_GRACE_MS,
  turnEnvironment,
} from './turn-host.ts';

/** The note a turn's prompt starts with when it carries messages a lost turn handed back. */
export const REDELIVERY_NOTE =
  'The previous turn ended before it finished (the supervisor or the machine stopped), so the messages below may repeat ones you already saw.';

export type SupervisorOptions = {
  home: string;
  remoteCall?: (host: RemoteHost) => Call;
  /** The environment turns start from; the session's own variables go on top. */
  env?: NodeJS.ProcessEnv;
  adapters?: Record<string, ProviderAdapter>;
  /** The executable each adapter runs (tests run a stand-in). */
  command?: (adapter: ProviderAdapter) => string;
  now?: () => Date;
  stopGraceMs?: number;
  /** The bounds on a remote host's turns (remote-limits.ts); tests use smaller ones. */
  remoteLimits?: Partial<RemoteTurnLimits>;
  /** Where the supervisor's own lines go. */
  say?: (line: string) => void;
} & (
  | {
      /**
       * The host every turn runs on, and that runs git for archived
       * sessions' worktrees.
       */
      host: TurnHost;
      processCommand?: never;
      groupLeaders?: never;
      run?: never;
    }
  | {
      /** Without one, the installation's own (`createLocalTurnHost`), set up by the options below. */
      host?: undefined;
      /** A process's full command line, or '' when it has none. */
      processCommand?: (pid: number) => string;
      /** The group leaders whose command line holds a marker (`groupLeadersNaming`); throws when it cannot tell. */
      groupLeaders?: (marker: string) => number[];
      /** Runs git for archived sessions' worktrees. */
      run?: Runner;
    }
);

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
  private readonly remoteCall;
  private readonly hosts = new Map<string, TurnHost>();
  readonly store: SessionStore;
  private readonly workspaces: WorkspaceStore;
  private readonly home: string;
  private readonly adapters: Record<string, ProviderAdapter>;
  private readonly command: (adapter: ProviderAdapter) => string;
  private readonly now: () => Date;
  private readonly stopGraceMs: number;
  private readonly remoteLimits: RemoteTurnLimits;
  /**
   * When a pending stop's SIGKILL goes again (`<session>/<n>`), after a host
   * answered that the turn still runs: once a kill grace, not every tick.
   */
  private readonly stopRetryAt = new Map<string, number>();
  /** Where every turn runs, and every process and git call goes. */
  private readonly host: TurnHost;
  private readonly say: (line: string) => void;
  /** The turns already sent SIGKILL (`<session>/<n>`), so it is sent and logged once. */
  private readonly killed = new Set<string>();
  /** The roles file's last error, so it is said once. */
  private rolesError: string | undefined;
  /**
   * This tick's calls to each remote host: `true` once one was answered,
   * `false` while every one failed (host-answers.ts).
   */
  private readonly called = new Map<string, boolean>();
  /** The hosts' readings as of the last tick, and as last written. */
  private answers: HostAnswers | undefined;
  private answersWritten: HostAnswers | undefined;
  /** The answers file's last error, so it is said once. */
  private answersError: string | undefined;
  /** The last failure said for each host (`sayHost`). */
  private readonly hostSaid = new Map<string, string>();
  /** The remote hosts this tick's settings list; undefined until read, or when unreadable. */
  private listed: string[] | undefined;

  constructor(options: SupervisorOptions) {
    this.home = options.home;
    this.remoteCall =
      options.remoteCall ??
      ((host: RemoteHost) => sshCall(options.home, host, options.env));
    const env = options.env ?? process.env;
    this.now = options.now ?? (() => new Date());
    this.store = createSessionStore({
      home: options.home,
      env,
      now: this.now,
    });
    this.adapters = options.adapters ?? STANDALONE_ADAPTERS;
    this.command = options.command ?? ((adapter) => adapter.command);
    this.stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
    this.remoteLimits = { ...REMOTE_TURN_LIMITS, ...options.remoteLimits };
    this.host =
      options.host ??
      createLocalTurnHost({
        waitForExit: true,
        store: this.store,
        env,
        adapters: this.adapters,
        now: this.now,
        stopGraceMs: this.stopGraceMs,
        ...(options.processCommand
          ? { processCommand: options.processCommand }
          : {}),
        ...(options.groupLeaders ? { groupLeaders: options.groupLeaders } : {}),
        ...(options.run ? { run: options.run } : {}),
      });
    this.workspaces = createWorkspaceStore({
      home: options.home,
      git: (cwd, args) => this.host.git(cwd, args),
      host: this.host.name,
      remote: (name) =>
        name === this.host.name ? undefined : this.hosts.get(name),
      env,
      now: this.now,
    });
    this.say = options.say ?? ((line) => console.log(line));
  }

  /** One pass over every session: end, stop and start turns as their state says. */
  tick(): void {
    this.called.clear();
    this.listed = undefined;
    try {
      this.pass();
    } finally {
      // Unreadable settings name no hosts: their readings stay as they were.
      if (this.listed) this.recordAnswers(this.listed);
    }
  }

  /** A remote host's runner calls, each answer or failure noted for this tick. */
  private noted(name: string, call: Call): Call {
    return (request) => {
      try {
        const answer = call(request);
        this.called.set(name, true);
        return answer;
      } catch (error) {
        // A refusal is an answer: the runner is there.
        if (error instanceof RunnerRefusal) this.called.set(name, true);
        else if (!this.called.has(name)) this.called.set(name, false);
        throw error;
      }
    };
  }

  /** A host's failure, said once until it changes or the host answers again. */
  private sayHost(name: string, text: string) {
    if (this.hostSaid.get(name) === text) return;
    this.hostSaid.set(name, text);
    this.say(`host ${name}: ${text}`);
  }

  /** Keep when each listed host last answered, for the watch (host-answers.ts). */
  private recordAnswers(listed: string[]) {
    for (const [name, answered] of this.called)
      if (answered && this.hostSaid.delete(name))
        this.say(`host ${name} answers again`);
    let prior = this.answers;
    if (!prior)
      try {
        prior = readHostAnswers(this.home);
        this.answersWritten = prior;
      } catch (error) {
        // Written afresh from this tick on.
        this.say(`host answers unreadable: ${(error as Error).message}`);
        prior = {};
      }
    try {
      const now = this.now();
      const next = nextHostAnswers(prior, this.called, listed, now);
      this.answers = next;
      if (hostAnswersChanged(this.answersWritten, next, now)) {
        writeHostAnswers(this.home, next);
        this.answersWritten = next;
      }
      this.answersError = undefined;
    } catch (error) {
      const message = (error as Error).message;
      if (message !== this.answersError)
        this.say(`host answers not recorded: ${message}`);
      this.answersError = message;
    }
  }

  /** The tick's work. */
  private pass(): void {
    let roles: RolesFile | Error;
    try {
      roles = readRolesFile(this.home);
    } catch (error) {
      roles = error as Error;
    }
    let settingsFailed = false;
    const limits = new Map<string, number>();
    this.hosts.clear();
    this.hosts.set(this.host.name, this.host);
    try {
      const listed = readInstallationSettings(this.home).hosts;
      this.listed = listed.map((config) => config.name);
      for (const config of listed) {
        limits.set(config.name, config.maxTurns);
        this.hosts.set(
          config.name,
          sshHost(
            config.name,
            this.store,
            this.noted(config.name, this.remoteCall(config)),
            this.remoteLimits,
          ),
        );
      }
    } catch (error) {
      settingsFailed = true;
      this.say(String(error));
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
        records.set(id, record);
      } catch (error) {
        this.say(`session ${id}: ${(error as Error).message}`);
      }
    }
    // One poll covers every running turn (and the host's own timers, so it
    // runs with none too); a turn it cannot answer for stays as recorded,
    // counted as running, until a poll does.
    const unavailable = new Set<string>();
    for (const name of new Set([
      this.host.name,
      ...Array.from(records.values(), hostOf),
    ])) {
      const host = this.hosts.get(name);
      const running = [...records.values()].filter(
        (r) => r.turn && hostOf(r) === name,
      );
      if (settingsFailed && name !== this.host.name) continue;
      for (const record of records.values()) {
        if (hostOf(record) !== name || !record.pendingStop || !host) continue;
        const n = record.pendingStop;
        const key = `${record.id}/${n}`;
        if ((this.stopRetryAt.get(key) ?? 0) > this.now().getTime()) continue;
        try {
          // The key stays until the host answers that the turn no longer
          // runs, so a host that was unreachable, or whose turn ignored a
          // SIGKILL, gets it again.
          const stillRuns = host.signal(
            { session: record.id, n, pid: 0 },
            'SIGKILL',
          );
          if (stillRuns !== false) {
            this.stopRetryAt.set(
              key,
              this.now().getTime() + this.remoteLimits.killGraceMs,
            );
            continue;
          }
          this.stopRetryAt.delete(key);
          records.set(
            record.id,
            this.store.update(record.id, (current) =>
              current.pendingStop === n
                ? { ...current, pendingStop: undefined }
                : current,
            ),
          );
          this.store.log(
            record.id,
            `turn ${n}: host ${name} answers that it no longer runs`,
          );
        } catch (error) {
          this.say('pending stop ' + record.id + ': ' + String(error));
        }
      }
      if (!running.length && !host) continue;
      const polled: SessionRecord[] = [];
      for (const record of running) {
        try {
          if (!host) throw Error('host removed');
          if (record.turn?.starting) {
            if (record.status === 'archived' || record.held) {
              records.set(
                record.id,
                this.loseRemote(record, record.held ?? 'archived'),
              );
              continue;
            }
            const confirmed = this.sendStart(record, unavailable);
            if (confirmed.turn) polled.push(confirmed);
            records.set(record.id, confirmed);
          } else polled.push(record);
        } catch (error) {
          unavailable.add(name);
          records.set(record.id, this.offline(record, error));
        }
      }
      if (!host) continue;
      try {
        const alive = host.poll(polled.map((r) => this.turnRef(r)));
        if (alive.length !== polled.length)
          throw Error(
            `answered for ${alive.length} of ${polled.length} running turns`,
          );
        polled.forEach((record, i) => {
          try {
            const state = alive[i]!;
            if (state === 'output-cap' || state === 'stderr-cap') {
              records.set(record.id, this.overCap(record, state));
              return;
            }
            // A CLI that has ended cannot run again: a host that answers
            // so after it said the CLI ended gets only the drain grace.
            if (
              typeof state === 'object' ||
              (state === true && record.turn?.exitedAt)
            ) {
              records.set(
                record.id,
                this.drain(record, state === true ? 0 : state.draining),
              );
              return;
            }
            if (state === 'unavailable') {
              records.set(
                record.id,
                this.offline(record, Error('runner unable to poll turn')),
              );
              return;
            }
            records.set(
              record.id,
              this.watchTurn(record, state === 'missing' ? false : state),
            );
          } catch (error) {
            records.delete(record.id);
            this.say(String(error));
          }
        });
      } catch (error) {
        unavailable.add(name);
        this.sayHost(name, (error as Error).message);
        for (const record of polled)
          records.set(record.id, this.offline(record));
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
    // A turn whose CLI has ended and is handing over the rest of its output
    // takes no slot: the next turn can start beside it.
    const counts = new Map<string, number>();
    for (const record of records.values())
      if (record.turn && !record.turn.exitedAt)
        counts.set(hostOf(record), (counts.get(hostOf(record)) ?? 0) + 1);
    // Free slots go to the sessions whose oldest waiting message is oldest
    // (inbox file names start with their time), so none waits behind the rest;
    // an interactive session (the lead the owner talks to) goes first and
    // starts its turn even when the cap is full.
    const waiting: { record: SessionRecord; first: string }[] = [];
    for (const record of records.values()) {
      if (
        record.turn ||
        record.pendingStop ||
        (settingsFailed && hostOf(record) !== this.host.name) ||
        record.held ||
        record.status === 'archived'
      )
        continue;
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
      const name = hostOf(record);
      const turns = counts.get(name) ?? 0;
      if (
        (unavailable.has(name) && this.hosts.has(name)) ||
        (turns >= (limits.get(name) ?? roles.maxTurns) && !record.interactive)
      )
        continue;
      try {
        if (this.startTurn(record, roles, unavailable))
          counts.set(name, turns + 1);
      } catch (error) {
        if (name === this.host.name) {
          this.say(`session ${record.id}: ${(error as Error).message}`);
          continue;
        }
        unavailable.add(name);
        this.say(
          `session ${record.id} on host ${name}: ${(error as Error).message}, retry next tick`,
        );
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
    const leaders =
      hostOf(record) === this.host.name ? this.host.leaders(record.id) : [];
    if (leaders.length > 1)
      throw new Error(
        `turn ${n} was never recorded, and processes ${leaders.join(', ')} all name the session's folder, so none is adopted as its CLI`,
      );
    const [pid] = leaders;
    if (pid === undefined) {
      this.setTurnAside(
        record,
        n,
        'was never recorded, and no CLI runs for it',
      );
      this.settleAfterFailedStart(record.id);
      return this.store.read(record.id);
    }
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

  private settleAfterFailedStart(id: string): void {
    if (this.store.read(id).status === 'archived')
      settleArchivedWorkspace(this.store, this.workspaces, id);
  }

  /** The turn a record names, as its host knows it. */
  private turnRef(record: SessionRecord): TurnRef {
    return {
      session: record.id,
      n: record.turn!.n,
      pid: record.turn!.pid,
      ...(record.files?.length ? { files: record.files } : {}),
    };
  }

  private stopTurn(
    record: SessionRecord,
    why: NonNullable<ActiveTurn['stopping']>['why'],
  ): SessionRecord {
    const turn = record.turn!;
    this.signalTurn(record, 'SIGTERM');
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

  /**
   * Signal a running turn through its host. A remote host's failed or
   * malformed answer does not stop the stop: the grace periods run from the
   * attempt, so a host that answers no signal still meets the kill grace,
   * and its key then keeps getting SIGKILL (`pendingStop`).
   */
  private signalTurn(record: SessionRecord, signal: 'SIGTERM' | 'SIGKILL') {
    const host = this.hosts.get(hostOf(record))!;
    if (host === this.host) {
      host.signal(this.turnRef(record), signal);
      return;
    }
    try {
      host.signal(this.turnRef(record), signal);
    } catch (error) {
      this.say(
        `session ${record.id} on host ${host.name}: ${signal} to turn ${record.turn!.n} failed: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Check a running turn, by whether its host says its CLI still runs: end it
   * when its CLI is gone, stop it when it must stop.
   */
  private watchTurn(record: SessionRecord, alive: boolean): SessionRecord {
    const turn = record.turn!;
    if (!alive) return this.endTurn(record);
    const now = this.now().getTime();
    const key = `${record.id}/${turn.n}`;
    if (turn.stopping) {
      if (
        now - Date.parse(turn.stopping.at) >= this.stopGraceMs &&
        !this.killed.has(key)
      ) {
        this.signalTurn(record, 'SIGKILL');
        this.killed.add(key);
        this.store.log(
          record.id,
          `turn ${turn.n}: SIGKILL to its process group and the processes below it`,
        );
        if (turn.stopping.killedAt) return record;
        return this.store.update(record.id, (current) =>
          current.turn?.n === turn.n && current.turn.stopping
            ? {
                ...current,
                turn: {
                  ...current.turn,
                  stopping: {
                    ...current.turn.stopping,
                    killedAt: new Date(now).toISOString(),
                  },
                },
              }
            : current,
        );
      }
      // Only a remote host's answer can say that a turn outlived SIGKILL;
      // past the kill grace the supervisor stops waiting for it, and its
      // key keeps getting SIGKILL (`pendingStop`).
      const killedAt = turn.stopping.killedAt;
      if (
        hostOf(record) !== this.host.name &&
        killedAt &&
        now - Date.parse(killedAt) >= this.remoteLimits.killGraceMs
      )
        return this.loseRemote(
          record,
          `turn ${turn.n} still ran on host ${hostOf(record)} ${Math.round(this.remoteLimits.killGraceMs / 1000)} seconds after SIGKILL: stopped waiting for it`,
        );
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
    this.hosts.get(hostOf(record))!.finish(this.turnRef(record));
    this.killed.delete(`${record.id}/${turn.n}`);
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
    const diagnostics = readText(join(folder, 'stderr.log'));
    const stderr = tail(diagnostics);
    const settingsFailure =
      record.entry.provider === 'gemini' &&
      diagnostics.split('\n').find(geminiSettingsError);
    const result = settingsFailure
      ? {
          ...reading.result,
          isError: true,
          errors: [...(reading.result?.errors ?? []), tail(settingsFailure)],
        }
      : reading.result;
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

  private offline(record: SessionRecord, error?: unknown) {
    if (error)
      this.sayHost(
        hostOf(record),
        error instanceof Error ? error.message : String(error),
      );
    const turn = record.turn!;
    const expiresAt = turn.exitedAt
      ? Date.parse(turn.exitedAt) +
        (turn.drainGraceMs ?? this.remoteLimits.drainGraceMs)
      : Date.parse(turn.deadline) + 600000;
    if (hostOf(record) !== this.host.name && this.now().getTime() >= expiresAt)
      return this.loseRemote(record, 'host-unreachable');
    return record;
  }

  /**
   * A remote turn whose CLI has ended with output still to hand over: it
   * holds no slot from the first such answer, and gets the drain grace,
   * counted from that answer (in the record, so a restart does not renew it).
   */
  private drain(record: SessionRecord, remaining: number): SessionRecord {
    const turn = record.turn!;
    const now = this.now();
    if (!turn.exitedAt) {
      // Both streams advance in parallel. Allow two seconds per poll at
      // the smallest share even if more turns join this host later.
      const polls = Math.ceil(remaining / this.remoteLimits.chunkMinBytes);
      const drainGraceMs = Math.max(
        this.remoteLimits.drainGraceMs,
        polls * 2000,
      );
      return this.store.update(record.id, (current) =>
        current.turn?.n === turn.n
          ? {
              ...current,
              turn: {
                ...current.turn,
                exitedAt: now.toISOString(),
                drainGraceMs,
              },
            }
          : current,
      );
    }
    const grace = turn.drainGraceMs ?? this.remoteLimits.drainGraceMs;
    if (now.getTime() - Date.parse(turn.exitedAt) < grace) return record;
    return this.loseRemote(
      record,
      `turn ${turn.n} ended on host ${hostOf(record)}, but the rest of its output did not arrive within ${Math.round(grace / 60_000)} minutes: stopped waiting for it`,
    );
  }

  /** A remote turn whose stream passed its cap: what arrived stays, and the turn is stopped. */
  private overCap(
    record: SessionRecord,
    state: 'output-cap' | 'stderr-cap',
  ): SessionRecord {
    const turn = record.turn!;
    const [file, cap] =
      state === 'output-cap'
        ? ['output.jsonl', this.remoteLimits.outputBytes]
        : ['stderr.log', this.remoteLimits.stderrBytes];
    return this.loseRemote(
      record,
      `turn ${turn.n} on host ${hostOf(record)} wrote more than the ${formatBytes(cap)} cap on its ${file}: stopped it and kept what arrived`,
    );
  }

  private loseRemote(record: SessionRecord, reason: string) {
    const n = record.turn!.n;
    this.store.unclaim(record.id, n, true);
    const endedAt = this.now().toISOString();
    const lost = this.store.update(record.id, (current) =>
      current.turn?.n !== n
        ? current
        : {
            ...current,
            turn: undefined,
            pendingStop: n,
            status: current.status === 'archived' ? 'archived' : 'failed',
            held: reason,
            reason,
            lastTurn: {
              n,
              outcome: 'lost',
              endedAt,
              costUsd: 0,
              error: reason,
            },
          },
    );
    if (lost.lastTurn?.n === n)
      this.store.log(record.id, `turn ${n} lost: ${reason}`);
    return lost;
  }

  /** Only a confirmed refusal can give back a key whose start may already have run. */
  private sendStart(record: SessionRecord, unavailable: Set<string>) {
    const turn = record.turn!;
    const host = this.hosts.get(hostOf(record))!;
    const result = (() => {
      try {
        return host.start(turn.starting!, record.files);
      } catch (error) {
        if (error instanceof RunnerRefusal) return { error: error.message };
        throw error;
      }
    })();
    if ('error' in result) {
      if (result.retryLater) unavailable.add(host.name);
      this.store.unclaim(record.id, turn.n);
      return this.store.update(record.id, (current) =>
        current.turn?.n !== turn.n
          ? current
          : {
              ...current,
              turn: undefined,
              turns: result.retryLater ? turn.n - 1 : current.turns,
              status:
                current.status === 'archived'
                  ? 'archived'
                  : result.retryLater
                    ? 'idle'
                    : 'failed',
              reason: result.error,
              held: result.retryLater ? undefined : result.error,
            },
      );
    }
    const confirmed = this.store.update(record.id, (current) =>
      current.turn?.n !== turn.n
        ? current
        : {
            ...current,
            reason: undefined,
            turn: { ...current.turn, pid: result.pid, starting: undefined },
          },
    );
    if (confirmed.turn?.n !== turn.n) return confirmed;
    for (const message of this.store.turnMessages(record.id, turn.n))
      this.store.log(record.id, `${message.behavior}: ${message.text}`);
    this.store.log(record.id, `turn ${turn.n} started (pid ${result.pid})`);
    return confirmed;
  }
  /** Start the session's next turn with every waiting message; false when none started. */
  private startTurn(
    record: SessionRecord,
    roles: RolesFile,
    unavailable: Set<string>,
  ): boolean {
    // A session placed on another host never runs on this one (SessionSpec.host).
    const host = this.hosts.get(hostOf(record));
    if (!host)
      return this.hold(
        record,
        `its turns run on host ${hostOf(record)}, and this supervisor runs turns only on ${this.host.name}`,
      );
    const adapter = this.adapters[record.entry.provider];
    if (!adapter)
      return this.hold(
        record,
        `no standalone adapter runs provider ${record.entry.provider}`,
      );
    const n = record.turns + 1;
    const role = roleConfig(roles, record.role);
    const roleRefusal = adapter.roleRefusal(role);
    if (roleRefusal)
      return this.hold(record, `role ${record.role}: ${roleRefusal}`);
    let geminiServerPrefix: string | undefined;
    if (adapter.provider === 'gemini') {
      // Workspace settings override user servers by name. Keep a private,
      // stable namespace across restarts even for pre-existing records.
      const prefix =
        record.geminiServerPrefix ??
        this.store.update(record.id, (current) => ({
          ...current,
          geminiServerPrefix:
            current.geminiServerPrefix ??
            geminiPrefix + randomBytes(16).toString('hex') + '_',
        })).geminiServerPrefix!;
      geminiServerPrefix = prefix;
      role.mcpServers = Object.fromEntries(
        Object.entries(role.mcpServers).map(([name, server]) => [
          prefix + name,
          server,
        ]),
      );
    }

    // The session's variables as its host gets them: on a remote host only
    // the allow-listed ones, so the supervisor's environment and the spec's
    // other variables stay on the installation.
    const variables = launchVariables(host, sessionVariables(record));
    // A turn on a remote host reaches the installation only through the
    // relay, with a token of its own that the record holds as a hash: the
    // relay serves it only while this turn runs (relay/server.ts). The
    // record keeps the token itself only in the start it may send again.
    let relayTokenHash: string | undefined;
    if (host.name !== LOCAL_HOST) {
      variables.CREWMILL_RELAY_TOKEN = randomBytes(32).toString('base64url');
      relayTokenHash = tokenHash(variables.CREWMILL_RELAY_TOKEN);
    } else delete variables.CREWMILL_RELAY_TOKEN;
    // The paths the CLI is given are the host's, so an adapter does not know
    // where its turn runs.
    const mcpConfigPath = host.mcpConfigPath(record.id);
    const hostFolder = host.turnFolder(record.id, n);
    // Everything that can refuse comes before the messages leave the inbox.
    const turnInput: TurnInput = {
      providerSessionId: record.provider.sessionId,
      resume: record.provider.started,
      unattended:
        !record.interactive &&
        record.role !== 'lead' &&
        record.role !== 'onboarding',
      entry: record.entry,
      ...(record.title ? { title: record.title } : {}),
      mcpConfigPath,
      geminiServerPrefix,
      turnFolder: hostFolder,
      role,
    };
    let args: string[];
    let turnVariables: Record<string, string>;
    try {
      args = adapter.turnArgs(turnInput);
      turnVariables = { ...adapter.turnVariables?.(turnInput) };
    } catch (error) {
      return this.hold(record, (error as Error).message);
    }
    const hostRefusal = host.refusal(adapter.provider, variables, {
      cwd: record.cwd,
      args,
    });
    if (hostRefusal) return this.hold(record, hostRefusal);
    const marker = `${host.sessionFolder(record.id)}/`;
    if (!args.some((arg) => arg.includes(marker)))
      return this.hold(
        record,
        `the ${adapter.provider} adapter's turn names no file in the session folder, so its CLI could not be told from another process`,
      );
    const messages = this.store.claim(record.id, n);
    if (!messages.length) return false;
    const prompt = turnPrompt(messages);
    writeWhole(join(this.store.turnPath(record.id, n), 'prompt.txt'), prompt);
    // The CLI's standard input: the prompt, or the adapter's framing of it.
    const text = adapter.turnInput(prompt);
    const stdin = join(
      hostFolder,
      text === prompt ? 'prompt.txt' : 'input.txt',
    );
    const command = this.command(adapter);
    let started: TurnStart;
    try {
      const launch = {
        session: record.id,
        n,
        provider: adapter.provider,
        command,
        args,
        cwd: record.cwd,
        variables,
        turnVariables,
        files: [
          { path: mcpConfigPath, text: mcpConfigText(role, adapter.provider) },
          { path: stdin, text },
        ],
        stdin,
        folder: hostFolder,
      };
      if (host !== this.host) {
        const at = this.now();
        const pending = this.store.update(record.id, (current) => ({
          ...current,
          turns: n,
          status: current.status === 'archived' ? 'archived' : 'running',
          lastActivityAt: at.toISOString(),
          turn: {
            n,
            pid: 0,
            starting: launch,
            ...(relayTokenHash ? { relayTokenHash } : {}),
            startedAt: at.toISOString(),
            deadline: new Date(
              at.getTime() + role.turnMinutes * 60000,
            ).toISOString(),
          },
        }));
        return !!this.sendStart(pending, unavailable).turn;
      }
      started = host.start(launch);
    } catch (error) {
      // Nothing started (the host could not write the turn's files): the
      // messages go back, and the next tick tries again.
      if (!this.store.read(record.id).turn) {
        this.store.unclaim(record.id, n);
        this.settleAfterFailedStart(record.id);
      }
      throw error;
    }
    const startedAt = this.now();
    if (!('pid' in started)) {
      // The messages reached no CLI: they go back, and turns wait for resume
      // instead of failing again every tick.
      this.store.unclaim(record.id, n);
      this.settleAfterFailedStart(record.id);
      return this.hold(
        record,
        `turn ${n} could not start ${command} in ${record.cwd}${started.error ? `: ${started.error}` : ''}`,
        n,
      );
    }
    const { pid } = started;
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
        ...(relayTokenHash ? { relayTokenHash } : {}),
      },
      lastActivityAt: startedAt.toISOString(),
    }));
    for (const message of messages)
      this.store.log(record.id, `${message.behavior}: ${message.text}`);
    this.store.log(record.id, `turn ${n} started (pid ${pid})`);
    return true;
  }
}
