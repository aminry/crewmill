// The standalone runtime's session store (docs/plans/easy-setup-and-runtimes.md,
// section "The standalone runtime"): one record per session in
// `<home>/sessions/<id>.json`, its inbox, its turns and its log, all in the
// installation home. Nothing the supervisor knows lives only in its memory, so
// a restart of the supervisor or of the Mac loses no session.
//
// Layout, for a session <id>:
//   sessions/<id>.json               the record (written whole, by rename)
//   sessions/<id>.log                what happened, one line per event, for people
//   sessions/<id>/inbox/<m>.json     messages waiting for the next turn
//   sessions/<id>/turns/<n>/         a turn: its messages, prompt and CLI output
//   sessions/<id>/mcp.json           the role's MCP servers, written at each turn
//   sessions/<id>.lock               the record's writer lock (lock.ts)
//   sessions/.supervisor.lock        the supervisor's lock: one supervisor per home
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { withLock } from '../../lock.ts';
import { refuseRealSettings } from '../../installation-registry.ts';
import {
  RuntimeError,
  type SendBehavior,
  type SessionEntrySpec,
  type SharedFile,
} from '../runtime.ts';
import { sharedFilesRefusal } from './shared-files.ts';
import type { ModelTotals, QuotaWindow } from './usage.ts';

export const SESSION_STATUSES = [
  'starting',
  'running',
  'idle',
  'failed',
  'archived',
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export type TurnOutcome =
  'completed' | 'failed' | 'interrupted' | 'timed-out' | 'lost';

/** The turn a session is running now. */
export interface ActiveTurn {
  starting?: import('./turn-host.ts').TurnLaunch;
  n: number;
  /** The CLI's pid, which leads the turn's own process group. */
  pid: number;
  startedAt: string;
  /** When the role's time limit ends the turn. */
  deadline: string;
  /**
   * The sha256 of the turn's `CREWMILL_RELAY_TOKEN`, on a remote host: the
   * relay serves a request only for the running turn whose token it is.
   */
  relayTokenHash?: string;
  /** Set once the supervisor sent the group SIGTERM, and why; `killedAt` once it sent SIGKILL. */
  stopping?: {
    at: string;
    why: 'interrupted' | 'timed-out' | 'archived';
    killedAt?: string;
  };
  /**
   * When a remote host first answered that the turn's CLI had ended with
   * output still to hand over: the turn holds no slot from then, and gets
   * the drain grace to hand the rest over (remote-limits.ts).
   */
  exitedAt?: string;
  /** Fixed at first exit, before later polls can change the reported sizes. */
  drainGraceMs?: number;
}

export interface EndedTurn {
  n: number;
  outcome: TurnOutcome;
  endedAt: string;
  costUsd: number;
  error?: string;
  /**
   * The provider refused the turn at the account's usage limit, which resets
   * at `resetsAt` when the provider said when.
   */
  limit?: { resetsAt?: string };
}

/** The account's quota as one of this session's turns last read it. */
export interface QuotaSeen {
  observedAt: string;
  windows: QuotaWindow[];
}

export interface WorkspaceKept {
  path: string;
  reason: string;
}

export interface SessionRecord {
  version: 1;
  /** The factory's own session ID. */
  id: string;
  role: string;
  title?: string;
  labels: Record<string, string>;
  entry: SessionEntrySpec;
  /** The folder every turn runs in. */
  cwd: string;
  /** The runtime workspace the session runs in, when the runtime made one. */
  workspaceId?: string;
  /** Variables every turn gets on top of the supervisor's environment. */
  env: Record<string, string>;
  /** The provider's own session: its ID, and whether the CLI has recorded it. */
  provider: { sessionId: string; started: boolean };
  /** Unpredictable namespace for Gemini role servers across resumed turns. */
  geminiServerPrefix?: string;
  /** The provider session's cost at its last result, which the next turn's cost counts from. */
  providerCostUsd?: number;
  /** The provider session's tokens by model at its last result, which the next turn's count from. */
  providerUsage?: Record<string, ModelTotals>;
  /**
   * The session's tokens by billing class and their cost, per UTC day of the
   * turn that reported them, then by model (the cost report prices a model
   * whose cost the CLI did not report from the price table).
   */
  tokens?: Record<string, Record<string, ModelTotals>>;
  /** The account's quota at the last turn that read it. */
  quota?: QuotaSeen;
  contact?: import('../runtime.ts').BuilderContact;
  released?: import('../runtime.ts').BuilderRelease;
  status: SessionStatus;
  /** Why the session failed or how its archive went. */
  reason?: string;
  costUsd: number;
  turns: number;
  turn?: ActiveTurn;
  /**
   * A remote turn the supervisor stopped waiting for, which may still run on
   * its host: SIGKILL goes to its key every tick, through a host that was
   * unreachable too, until the host answers that it no longer runs. No turn
   * starts for the session meanwhile.
   */
  pendingStop?: number;
  lastTurn?: EndedTurn;
  /** A worktree that archiving kept, and why. */
  workspaceKept?: WorkspaceKept;
  /**
   * Archived with its workspace left for the caller (`archive` with
   * `keepWorkspace`): the workspace is not settled with the session.
   */
  keepWorkspace?: true;
  /**
   * Why no turn starts until `resume`: a turn could not start (no CLI, no
   * folder, an entry the adapter refuses), and its messages are back in the inbox.
   */
  held?: string;
  /** The owner talks to this session: its turns start past the turn cap (SessionSpec.interactive). */
  interactive?: true;
  /** The host its turns run on (SessionSpec.host); omitted, `local`. */
  host?: string;
  /** The files outside its worktree it shares with the factory (SessionSpec.files). */
  files?: SharedFile[];
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  archivedAt?: string;
}

export interface InboxMessage {
  id: string;
  behavior: SendBehavior;
  text: string;
  at: string;
  /** How many times a lost turn handed this message back. */
  redelivered?: number;
}

/** A session ID this runtime hands out: a UUID, so it is also a safe file name. */
export const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `<ms>-<sequence>-<id>.json`: by time, then in the order one process sent them. */
const MESSAGE_FILE = /^\d{15}-\d{9}-[0-9a-f-]{36}\.json$/;

/** This process's message count, so two messages in one millisecond keep their order. */
let sent = 0;

function requireId(id: string): string {
  if (!SESSION_ID.test(id))
    throw new RuntimeError(
      `not a standalone session ID: ${JSON.stringify(id)}`,
      {
        reason: 'invalid-shape',
      },
    );
  return id;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A host a record may name: `local`, or a name installation-settings.json can list. */
export const isHostName = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value);

/** Write a file whole: a reader sees the old text or the new, never part of one. */
export function writeWhole(path: string, text: string | Uint8Array) {
  const staged = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(staged, text, { flag: 'wx', mode: 0o600 });
    renameSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}

/** A file's JSON, or undefined when there is no such file. */
function readJsonIfThere(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new RuntimeError(`${what} is not valid JSON`, {
      reason: 'invalid-json',
    });
  }
}

function readJson(path: string, what: string): unknown {
  const raw = readJsonIfThere(path, what);
  if (raw === undefined)
    throw new RuntimeError(`no ${what}`, { reason: 'invalid-shape' });
  return raw;
}

function parseRecord(raw: unknown, id: string): SessionRecord {
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    raw.id !== id ||
    typeof raw.role !== 'string' ||
    typeof raw.cwd !== 'string' ||
    !isRecord(raw.entry) ||
    typeof raw.entry.provider !== 'string' ||
    !isRecord(raw.provider) ||
    typeof raw.provider.sessionId !== 'string' ||
    !(SESSION_STATUSES as readonly unknown[]).includes(raw.status) ||
    (raw.host !== undefined && !isHostName(raw.host)) ||
    sharedFilesRefusal(raw.files) !== null
  )
    throw new RuntimeError(`session record ${id} is not a readable record`, {
      reason: 'invalid-shape',
    });
  return raw as unknown as SessionRecord;
}

function parseMessage(raw: unknown, file: string): InboxMessage {
  if (
    !isRecord(raw) ||
    typeof raw.id !== 'string' ||
    typeof raw.text !== 'string' ||
    typeof raw.at !== 'string' ||
    !['queue', 'steer', 'interrupt'].includes(raw.behavior as string)
  )
    throw new RuntimeError(`message ${file} is not a readable message`, {
      reason: 'invalid-shape',
    });
  return raw as unknown as InboxMessage;
}

/**
 * The order a turn takes its messages in: `steer` and `interrupt` first, as
 * they came, then `queue`, as it came.
 */
export function deliveryOrder(
  messages: readonly InboxMessage[],
): InboxMessage[] {
  const urgent = (message: InboxMessage) => message.behavior !== 'queue';
  return [
    ...messages.filter(urgent),
    ...messages.filter((message) => !urgent(message)),
  ];
}

export interface SessionStoreOptions {
  /** The installation home. */
  home: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export type SessionStore = ReturnType<typeof createSessionStore>;

/** The store of an installation home's standalone sessions. */
export function createSessionStore(options: SessionStoreOptions) {
  const { home } = options;
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const root = join(home, 'sessions');
  refuseRealSettings(root, env);

  const recordPath = (id: string) => join(root, `${requireId(id)}.json`);
  const folder = (id: string) => join(root, requireId(id));
  const inboxPath = (id: string) => join(folder(id), 'inbox');
  const turnPath = (id: string, n: number) =>
    join(folder(id), 'turns', String(n));
  const lockPath = (id: string) => join(root, `${requireId(id)}.lock`);

  /**
   * The messages in a folder of them (an inbox or a turn's), in name order. The
   * supervisor moves messages between those folders at any time, by rename, so
   * a file gone between the listing and its read was moved to the other one
   * and is left to it.
   */
  const messagesIn = (
    dir: string,
  ): { file: string; message: InboxMessage }[] => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const found: { file: string; message: InboxMessage }[] = [];
    for (const name of names.filter((one) => MESSAGE_FILE.test(one)).sort()) {
      const raw = readJsonIfThere(join(dir, name), `message ${name}`);
      if (raw !== undefined)
        found.push({ file: name, message: parseMessage(raw, name) });
    }
    return found;
  };

  const ensureRoot = () => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
  };

  const store = {
    root,
    now,
    ensureRoot,
    folder,
    turnPath,
    /** The lock the running supervisor holds (lock.ts), which tells whether one runs. */
    supervisorLock: join(root, '.supervisor.lock'),
    mcpConfigPath: (id: string) => join(folder(id), 'mcp.json'),
    logPath: (id: string) => join(root, `${requireId(id)}.log`),

    /** Make a new session's record and folders; the ID must be new. */
    create(record: SessionRecord): SessionRecord {
      ensureRoot();
      mkdirSync(inboxPath(record.id), { recursive: true, mode: 0o700 });
      mkdirSync(join(folder(record.id), 'turns'), { mode: 0o700 });
      const text = `${JSON.stringify(record, null, 2)}\n`;
      // `wx`: a second start with the same ID fails instead of replacing one.
      writeFileSync(recordPath(record.id), text, { flag: 'wx', mode: 0o600 });
      return record;
    },

    read(id: string): SessionRecord {
      return parseRecord(readJson(recordPath(id), `session ${id}`), id);
    },

    exists(id: string): boolean {
      return SESSION_ID.test(id) && existsSync(recordPath(id));
    },

    /**
     * Whether the store holds no record of that ID: only a sessions folder
     * that is there and answers it has no such file. A folder that is missing
     * (a moved or unmounted home) or cannot be read says nothing of one
     * (`exists` is false for all three).
     */
    gone(id: string): boolean {
      try {
        if (!lstatSync(root).isDirectory()) return false;
      } catch {
        return false;
      }
      try {
        lstatSync(recordPath(id));
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
      }
    },

    /** Every session ID with a record, in ID order (random, not by age). */
    ids(): string[] {
      let names: string[];
      try {
        names = readdirSync(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      return names
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -'.json'.length))
        .filter((id) => SESSION_ID.test(id))
        .sort();
    },

    /** Change a record under its lock: `change` gets the current one and returns the next. */
    update(
      id: string,
      change: (record: SessionRecord) => SessionRecord,
    ): SessionRecord {
      return withLock(
        lockPath(id),
        () => {
          const next = change(store.read(id));
          next.updatedAt = now().toISOString();
          writeWhole(recordPath(id), `${JSON.stringify(next, null, 2)}\n`);
          return next;
        },
        { timeoutMs: 10_000 },
      );
    },

    /**
     * Delete an archived session whose turn has ended, under its record's
     * lock: its folder (inbox, turns, MCP file), its log and, last, its
     * record, so a removal cut short leaves a record that the next one
     * finishes. Refuses any other session.
     */
    remove(id: string): void {
      withLock(
        lockPath(id),
        () => {
          const record = store.read(id);
          const active = store.activeTurn(record);
          if (record.released)
            throw Error('keep the released session and its workspace');
          if (record.status !== 'archived' || active !== undefined)
            throw new RuntimeError(
              `session ${id} is ${active !== undefined ? `running turn ${active}` : record.status}; only an archived session whose turn has ended is deleted`,
              { reason: 'invalid-shape' },
            );
          rmSync(folder(id), { recursive: true, force: true });
          rmSync(store.logPath(id), { force: true });
          rmSync(recordPath(id));
        },
        { timeoutMs: 10_000 },
      );
    },

    /** Add one line to the session's log. */
    log(id: string, line: string) {
      ensureRoot();
      const text = line.replace(/\r?\n/g, '\n  ');
      appendFileSync(store.logPath(id), `${now().toISOString()} ${text}\n`, {
        mode: 0o600,
      });
    },

    /** Put a message in the inbox; it is complete before it can be seen. */
    enqueue(
      id: string,
      text: string,
      behavior: SendBehavior,
      extra: Partial<InboxMessage> = {},
    ): InboxMessage {
      const message: InboxMessage = {
        id: randomUUID(),
        behavior,
        text,
        at: now().toISOString(),
        ...extra,
      };
      sent = (sent + 1) % 1_000_000_000;
      const name = `${String(now().getTime()).padStart(15, '0')}-${String(sent).padStart(9, '0')}-${message.id}.json`;
      writeWhole(
        join(inboxPath(id), name),
        `${JSON.stringify(message, null, 2)}\n`,
      );
      return message;
    },

    /** Whether any message waits in the inbox, without reading one. */
    waiting(id: string): boolean {
      try {
        return readdirSync(inboxPath(id)).some((name) =>
          MESSAGE_FILE.test(name),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    },

    /** The waiting messages, in arrival order. */
    inbox(id: string): { file: string; message: InboxMessage }[] {
      return messagesIn(inboxPath(id));
    },

    /**
     * Move every waiting message into turn `n`'s folder and return them in
     * delivery order. A rename is atomic, so a message is in the inbox or in
     * exactly one turn.
     */
    claim(id: string, n: number): InboxMessage[] {
      // Archive checks the claim under this same lock. If it won, even a
      // supervisor with an older snapshot must leave the inbox alone.
      return withLock(
        lockPath(id),
        () => {
          const current = store.read(id);
          if (
            current.status === 'archived' ||
            current.turn ||
            current.turns + 1 !== n
          )
            return [];
          const target = join(turnPath(id, n), 'messages');
          mkdirSync(target, { recursive: true, mode: 0o700 });
          const taken: InboxMessage[] = [];
          for (const { file, message } of store.inbox(id)) {
            try {
              renameSync(join(inboxPath(id), file), join(target, file));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
              throw error;
            }
            taken.push(message);
          }
          return deliveryOrder(taken);
        },
        { timeoutMs: 10_000 },
      );
    },

    /**
     * Put back in the inbox every message turn `n` took, for a turn that never
     * started, under their own names so they keep their place; `redelivered`
     * counts one more delivery on each, for a turn whose CLI may have seen them.
     */
    unclaim(id: string, n: number, redelivered = false): number {
      const source = join(turnPath(id, n), 'messages');
      let names: string[];
      try {
        names = readdirSync(source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
      }
      let moved = 0;
      for (const name of names.filter((one) => MESSAGE_FILE.test(one))) {
        if (redelivered) {
          const message = parseMessage(
            readJson(join(source, name), `message ${name}`),
            name,
          );
          writeWhole(
            join(inboxPath(id), name),
            `${JSON.stringify({ ...message, redelivered: (message.redelivered ?? 0) + 1 }, null, 2)}\n`,
          );
          rmSync(join(source, name));
        } else renameSync(join(source, name), join(inboxPath(id), name));
        moved++;
      }
      return moved;
    },

    /** The messages turn `n` took, in delivery order. */
    turnMessages(id: string, n: number): InboxMessage[] {
      return deliveryOrder(
        messagesIn(join(turnPath(id, n), 'messages')).map(
          ({ message }) => message,
        ),
      );
    },

    /** Claimed messages protect the cwd until the supervisor publishes the
     * turn or confirms no CLI runs. Waiting inbox messages alone do not. */
    activeTurn(record: SessionRecord): number | undefined {
      if (record.turn) return record.turn.n;
      const n = record.turns + 1;
      return store.turnMessages(record.id, n).length ? n : undefined;
    },

    /**
     * Whether messages wait for a turn of the session: in its inbox, or
     * claimed for a turn the supervisor has not recorded yet.
     *
     * The supervisor moves messages between the inbox and a turn's folder
     * while this reads, so the inbox is read again after the turn's folder: a
     * message a claim took is in the folder by then, and one a turn that never
     * started handed back is in the inbox.
     */
    pending(record: SessionRecord): boolean {
      return (
        store.waiting(record.id) ||
        (!record.turn &&
          store.turnMessages(record.id, record.turns + 1).length > 0) ||
        store.waiting(record.id)
      );
    },

    /**
     * Whether a session has no turn running, starting or waiting. An archived
     * or held session counts as settled, as no turn runs for it until
     * `resume`; held comes first, since a turn that could not start hands its
     * messages back and holds.
     */
    settled(record: SessionRecord): boolean {
      return (
        record.status === 'archived' ||
        !!record.held ||
        (!record.turn && !store.pending(record))
      );
    },

    /** The turn numbers that have a folder, in order. */
    turnNumbers(id: string): number[] {
      let names: string[];
      try {
        names = readdirSync(join(folder(id), 'turns'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
      return names
        .filter((name) => /^\d+$/.test(name))
        .map(Number)
        .sort((a, b) => a - b);
    },
  };
  return store;
}
