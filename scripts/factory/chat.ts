// `crewmill chat [<role>]`: a terminal front end over a standalone session's
// inbox and turns (docs/plans/easy-setup-and-runtimes.md, "The owner and the
// lead"), so the owner talks to the lead without Paseo. Each line typed goes
// to the role's roster session as `crewmill send` sends it; the session's
// turns show as they stream: the messages each turn took, the session's text
// and its tool calls, and how the turn ended.
//
// It reads the runtime's files directly (store.ts): a turn's CLI appends its
// output to `turns/<n>/output.jsonl` while it runs, and the feed reads each
// file from where it last stopped, a line once it is complete.
import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { sharedRoot, type Paths } from './log.ts';
import { printable } from './printable.ts';
import { readRoster } from './product.ts';
import type { Roster } from './product.ts';
import { runtimeFor, type AgentRuntime } from './runtime/index.ts';
import { STANDALONE_ADAPTERS } from './runtime/standalone/adapters.ts';
import type {
  FeedItem,
  FeedReader,
  ProviderAdapter,
} from './runtime/standalone/adapter.ts';
import {
  createSessionStore,
  type SessionRecord,
  type SessionStore,
} from './runtime/standalone/store.ts';
import type { Runner } from './runner.ts';
import { rosterPath } from './seat-state.ts';
import { commandRole, deskTag, ROLE_NAMES, sendToRole } from './send.ts';

/** How much of a message from someone else the feed shows. */
const MESSAGE_CHARS = 600;
/** How much of a tool call's input the feed shows. */
const TOOL_CHARS = 160;

/** One thing the feed shows, as the lines it prints. */
export interface ChatEntry {
  kind: 'turn' | 'message' | 'text' | 'tool' | 'ended' | 'state' | 'note';
  lines: string[];
}

const oneLine = (text: string, chars: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > chars ? `${flat.slice(0, chars - 1)}…` : flat;
};

const indented = (first: string, text: string) =>
  text
    .trimEnd()
    .split('\n')
    .map((line, index) =>
      index ? (line ? `  ${line}` : '') : `${first}${line}`,
    );

interface TurnView {
  /** Whether the turn's messages have been shown. */
  opened: boolean;
  /** How far `output.jsonl` has been read, in bytes. */
  offset: number;
  /** The start of a line the CLI has not finished writing. */
  partial: string;
  /** Whether how the turn ended has been shown. */
  ended: boolean;
  /** The adapter's reader of this turn's output, made at its first line. */
  reader?: FeedReader;
}

export interface ChatFeedOptions {
  store: SessionStore;
  /** The session followed. */
  id: string;
  /** What the session is called in the feed: its role. */
  name: string;
  adapters?: Readonly<Record<string, ProviderAdapter>>;
  /**
   * The texts this chat sent and the feed has not seen a turn take yet: a
   * turn's message with one of these texts is the owner's own line, already
   * on the screen, and is taken off the list instead of shown again.
   */
  sent: string[];
}

/** Read what was added to a file from `offset` on: the new text and the new offset. */
function readFrom(
  path: string,
  offset: number,
): { text: string; offset: number } {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { text: '', offset };
    throw error;
  }
  try {
    const chunks: Buffer[] = [];
    let at = offset;
    for (;;) {
      const buffer = Buffer.alloc(64 * 1024);
      const read = readSync(fd, buffer, 0, buffer.length, at);
      if (read === 0) break;
      chunks.push(buffer.subarray(0, read));
      at += read;
    }
    return { text: Buffer.concat(chunks).toString('utf8'), offset: at };
  } finally {
    closeSync(fd);
  }
}

/**
 * A session's turns as entries, read as they grow: `poll` returns what is new
 * since the last call; the first call returns everything so far.
 */
export function createChatFeed(options: ChatFeedOptions) {
  const { store, id, name, sent } = options;
  const adapters = options.adapters ?? STANDALONE_ADAPTERS;
  const turns = new Map<number, TurnView>();
  let held: string | undefined;
  let failed: string | undefined;
  let archived = false;

  const itemEntry = (item: FeedItem): ChatEntry =>
    item.kind === 'text'
      ? { kind: 'text', lines: indented(`${name}: `, item.text) }
      : {
          kind: 'tool',
          lines: [
            `  · ${item.name}${item.detail ? ` ${oneLine(item.detail, TOOL_CHARS)}` : ''}`,
          ],
        };

  const outputEntries = (
    record: SessionRecord,
    n: number,
    view: TurnView,
    final: boolean,
  ): ChatEntry[] => {
    const read = readFrom(
      join(store.turnPath(id, n), 'output.jsonl'),
      view.offset,
    );
    view.offset = read.offset;
    const lines = (view.partial + read.text).split('\n');
    view.partial = lines.pop() ?? '';
    // A turn that has ended writes no more: its last line counts as complete.
    if (final && view.partial.trim()) lines.push(view.partial);
    if (final) view.partial = '';
    const adapter = adapters[record.entry.provider];
    if (!adapter) return [];
    const reader = (view.reader ??= adapter.feedReader());
    return lines
      .filter((line) => line.trim())
      .flatMap((line) => reader(line).map(itemEntry));
  };

  return {
    poll(): ChatEntry[] {
      const record = store.read(id);
      const entries: ChatEntry[] = [];
      for (const n of store.turnNumbers(id)) {
        let view = turns.get(n);
        if (!view) {
          view = { opened: false, offset: 0, partial: '', ended: false };
          turns.set(n, view);
        }
        if (view.ended) continue;
        const messages = store.turnMessages(id, n);
        if (!view.opened) {
          // A turn's folder exists once the supervisor claims its messages.
          if (!messages.length) continue;
          view.opened = true;
          entries.push({ kind: 'turn', lines: [`── turn ${n} ──`] });
          for (const message of messages) {
            const own = sent.indexOf(message.text);
            if (own >= 0) {
              sent.splice(own, 1);
              entries.push({
                kind: 'message',
                lines: indented('you: ', message.text),
              });
            } else
              entries.push({
                kind: 'message',
                lines: [`» ${oneLine(message.text, MESSAGE_CHARS)}`],
              });
          }
        }
        // Ended: a later turn exists, or the record says this one ended.
        const ended = record.turn?.n !== n && (record.lastTurn?.n ?? 0) >= n;
        entries.push(...outputEntries(record, n, view, ended));
        if (!ended) continue;
        view.ended = true;
        const last = record.lastTurn;
        if (last?.n === n)
          entries.push({
            kind: 'ended',
            lines: [
              `── turn ${n} ${last.outcome}${last.costUsd ? `, $${last.costUsd.toFixed(2)}` : ''}${last.error ? `: ${oneLine(last.error, TOOL_CHARS)}` : ''} ──`,
            ],
          });
      }
      if (record.held !== held) {
        held = record.held;
        if (held)
          entries.push({
            kind: 'state',
            lines: [
              `${name} is held: ${held}; no turn starts until it is resumed`,
            ],
          });
      }
      const why =
        record.status === 'failed' ? (record.reason ?? 'failed') : undefined;
      if (why !== failed) {
        failed = why;
        if (why)
          entries.push({ kind: 'state', lines: [`${name} failed: ${why}`] });
      }
      if ((record.status === 'archived') !== archived) {
        archived = !archived;
        if (archived)
          entries.push({ kind: 'state', lines: [`${name} is archived`] });
      }
      return entries;
    },
  };
}

/** The last `count` entries of a history, without tool calls. */
export function historyEntries(entries: ChatEntry[], count: number) {
  const kept = entries.filter((entry) => entry.kind !== 'tool');
  return count > 0 ? kept.slice(-count) : [];
}

/**
 * Whether the session has nothing in hand: no turn running, nothing in its
 * inbox, and nothing claimed for a turn not recorded yet.
 */
export function settled(store: SessionStore, record: SessionRecord): boolean {
  return (
    record.status === 'archived' ||
    !!record.held ||
    (!record.turn &&
      !store.waiting(record.id) &&
      !store.turnMessages(record.id, record.turns + 1).length)
  );
}

export interface ChatDeps {
  /** The role's command-line name: `lead` by default. */
  role: string;
  /** How many earlier entries to show first. */
  history: number;
  paths: Paths;
  env: NodeJS.ProcessEnv;
  run: Runner;
  runtime?: AgentRuntime;
  input: NodeJS.ReadableStream;
  /** Writes text as it is; lines end with a newline. */
  write: (text: string) => void;
  /** An interactive terminal: a prompt, and Ctrl-D leaves at once. */
  tty: boolean;
  intervalMs?: number;
}

/** Run the chat until the input ends (and, from a pipe, the session settles): the exit status. */
export async function runChat(deps: ChatDeps): Promise<number> {
  const say = (line: string) => deps.write(`${line}\n`);
  const role = commandRole(deps.role);
  if (!role || ROLE_NAMES[deps.role.toLowerCase()] === 'releaseManager') {
    say(`crewmill chat: unknown role "${deps.role.slice(0, 40)}"`);
    return 2;
  }
  const home = sharedRoot(deps.paths, deps.env);
  const runtime = runtimeFor(deps.run, {
    runtime: deps.runtime,
    root: home,
    env: deps.env,
  });
  if (runtime.kind !== 'standalone') {
    say(
      `crewmill chat: the installation runs on the ${runtime.kind} runtime; talk to the ${deps.role} there (crewmill send ${deps.role} "<message>" from a shell)`,
    );
    return 1;
  }
  const roster = (): Roster | null => readRoster(rosterPath(deps.paths.root));
  const store = createSessionStore({ home, env: deps.env });
  const seated = () => {
    const id = roster()?.[role];
    return id && store.exists(id) ? id : undefined;
  };
  let id = seated();
  if (!id) {
    say(
      `crewmill chat: the roster names no standalone ${deps.role} session (crewmill roster shows the seats)`,
    );
    return 1;
  }
  const sent: string[] = [];
  const feedFor = (session: string) =>
    createChatFeed({ store, id: session, name: deps.role, sent });
  let feed = feedFor(id);

  // Every line is shown printable: the session's text and tool calls are a
  // model's, and its messages may quote a pull request or an issue, so an
  // escape sequence in them must not reach the terminal as one.
  const DIM = new Set<ChatEntry['kind']>(['tool', 'turn', 'ended', 'note']);
  const shown = (entry: ChatEntry) =>
    entry.lines.map((line) =>
      deps.tty && DIM.has(entry.kind)
        ? `\x1b[2m${printable(line)}\x1b[0m`
        : printable(line),
    );
  const lines = createInterface({
    input: deps.input,
    ...(deps.tty ? { output: process.stdout, prompt: 'you> ' } : {}),
    terminal: deps.tty,
  });
  const show = (entries: ChatEntry[] | string[]) => {
    const shownLines = entries.flatMap((entry) =>
      shown(
        typeof entry === 'string' ? { kind: 'state', lines: [entry] } : entry,
      ),
    );
    if (!shownLines.length) return;
    const text = shownLines.join('\n');
    // Above the line being typed, which the prompt then draws again.
    deps.write(deps.tty ? `\r\x1b[K${text}\n` : `${text}\n`);
    if (deps.tty) lines.prompt(true);
  };

  const record = store.read(id);
  show([
    `chatting with ${deps.role} ${id.slice(0, 8)} (${record.entry.provider}${record.entry.model ? `/${record.entry.model}` : ''}) in ${record.cwd}`,
    deps.tty
      ? 'Type a message and press Enter; end a line with \\ to go on to the next; Ctrl-D leaves.'
      : 'Sending each line of the input, then waiting for the session to settle.',
  ]);
  show(historyEntries(feed.poll(), deps.history));

  let pending = '';
  let inputEnded = false;
  // A line that did not reach the session: from a pipe, the chat then exits 1.
  let undelivered = false;
  /** The owner's lines no turn will take now, named once, then let go. */
  const notTaken = (why: string) => {
    if (!sent.length) return;
    const many = sent.length > 1;
    show([
      `${many ? `${sent.length} lines you sent were` : 'a line you sent was'} not taken: ${why}`,
    ]);
    sent.length = 0;
    undelivered = true;
  };
  const send = (text: string) => {
    const notes: string[] = [];
    const result = sendToRole(
      {
        run: deps.run,
        runtime,
        roster: roster(),
        env: deps.env,
        out: (line) => notes.push(line),
      },
      deps.role,
      text,
    );
    if (result.code === 0) sent.push(deskTag(deps.role, deps.env) + text);
    else undelivered = true;
    show([{ kind: 'note', lines: notes }]);
  };
  lines.on('line', (line) => {
    if (line.endsWith('\\')) {
      pending += `${line.slice(0, -1)}\n`;
      return;
    }
    const text = (pending + line).trim();
    pending = '';
    if (text) send(text);
    else if (deps.tty) lines.prompt();
  });

  return new Promise<number>((resolve) => {
    const finish = (code: number) => {
      clearInterval(timer);
      lines.close();
      resolve(code);
    };
    const tick = () => {
      try {
        // A restarted lead: the roster names its successor, which messages now reach.
        const now = seated();
        if (now && now !== id) {
          show(feed.poll());
          // The old session's inbox goes with it: what it did not take is lost.
          notTaken(
            `${id!.slice(0, 8)} was replaced first, and its inbox went with it; send again`,
          );
          show([
            `${deps.role} is now ${now.slice(0, 8)} (the roster moved from ${id!.slice(0, 8)})`,
          ]);
          id = now;
          feed = feedFor(id);
        }
        show(feed.poll());
        if (inputEnded && !deps.tty) {
          const current = store.read(id!);
          // Held or archived: no turn takes the lines left (a failed turn
          // does not stop the next), so the chat names them and ends.
          if (current.held || current.status === 'archived') {
            show(feed.poll());
            notTaken(
              current.held
                ? `${deps.role} is held, and its inbox keeps what you sent until it is resumed`
                : `${deps.role} is archived; send again once the roster names its successor`,
            );
            finish(1);
          } else if (settled(store, current) && !sent.length) {
            show(feed.poll());
            finish(undelivered || current.status === 'failed' ? 1 : 0);
          }
        }
      } catch (error) {
        show([`crewmill chat: ${(error as Error).message}`]);
        finish(1);
      }
    };
    lines.on('close', () => {
      if (pending.trim()) send(pending.trim());
      pending = '';
      inputEnded = true;
      if (deps.tty) finish(0);
    });
    const timer = setInterval(tick, deps.intervalMs ?? 500);
    if (deps.tty) lines.prompt();
  });
}
