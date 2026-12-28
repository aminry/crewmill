// A standalone session's conversation, read from the store as it grows
// (store.ts): the messages each turn took, the session's text and tool calls
// as its CLI writes them, how each turn ended, and the session's state.
// `crewmill chat` prints it in a terminal and the dashboard's chat page shows
// it in a browser, so both read one session the same way.
//
// It reads each turn's `output.jsonl` from where it last stopped, a line once
// it is complete, so a poll costs only what was added since the last.
// Nothing here loads a project file: the dashboard reads every project's
// sessions from one process.
import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { STANDALONE_ADAPTERS } from './adapters.ts';
import type { FeedReader, ProviderAdapter } from './adapter.ts';
import type { SessionRecord, SessionStore, TurnOutcome } from './store.ts';

/** One thing that happened in a session, in the order it happened. */
export type SessionEvent =
  | { kind: 'turn'; n: number }
  | {
      kind: 'message';
      text: string;
      at: string;
      /** A text this reader's own sender sent (`sent`): the owner's own line. */
      own: boolean;
    }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; detail?: string }
  | {
      kind: 'ended';
      n: number;
      outcome: TurnOutcome;
      at: string;
      costUsd: number;
      error?: string;
    }
  | { kind: 'held'; why: string }
  | { kind: 'failed'; why: string }
  | { kind: 'archived' };

export interface SessionFeedOptions {
  store: SessionStore;
  /** The session read. */
  id: string;
  adapters?: Readonly<Record<string, ProviderAdapter>>;
  /**
   * The texts the reader's own sender sent and the feed has not seen a turn
   * take yet: a turn's message with one of these texts is marked `own` and
   * taken off the list.
   */
  sent: string[];
  /** Restrict dashboard reads to the most recent turn folders. The terminal follows all. */
  historyTurns?: number;
}

interface TurnView {
  /** Whether the turn's messages have been read. */
  opened: boolean;
  /** How far `output.jsonl` has been read, in bytes. */
  offset: number;
  /** The start of a line the CLI has not finished writing. */
  partial: string;
  /** Whether how the turn ended has been read. */
  ended: boolean;
  /** The adapter's reader of this turn's output, made at its first line. */
  reader?: FeedReader;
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
 * A session's events, read as they grow: `poll` returns what is new since the
 * last call; the first call returns everything so far.
 */
export function createSessionFeed(options: SessionFeedOptions) {
  const { store, id, sent } = options;
  const adapters = options.adapters ?? STANDALONE_ADAPTERS;
  const turns = new Map<number, TurnView>();
  let held: string | undefined;
  let failed: string | undefined;
  let archived = false;

  const outputEvents = (
    record: SessionRecord,
    n: number,
    view: TurnView,
    final: boolean,
  ): SessionEvent[] => {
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
    return lines.filter((line) => line.trim()).flatMap((line) => reader(line));
  };

  return {
    poll(): SessionEvent[] {
      const record = store.read(id);
      const events: SessionEvent[] = [];
      const numbers = store.turnNumbers(id);
      const recent = options.historyTurns
        ? numbers.slice(-options.historyTurns)
        : numbers;
      if (options.historyTurns && recent.length)
        for (const n of turns.keys()) if (n < recent[0]!) turns.delete(n);
      for (const n of recent) {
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
          events.push({ kind: 'turn', n });
          for (const message of messages) {
            const mine = sent.indexOf(message.text);
            if (mine >= 0) sent.splice(mine, 1);
            events.push({
              kind: 'message',
              text: message.text,
              at: message.at,
              own: mine >= 0,
            });
          }
        }
        // Ended: a later turn exists, or the record says this one ended.
        const ended = record.turn?.n !== n && (record.lastTurn?.n ?? 0) >= n;
        events.push(...outputEvents(record, n, view, ended));
        if (!ended) continue;
        view.ended = true;
        const last = record.lastTurn;
        if (last?.n === n)
          events.push({
            kind: 'ended',
            n,
            outcome: last.outcome,
            at: last.endedAt,
            costUsd: last.costUsd,
            ...(last.error ? { error: last.error } : {}),
          });
      }
      if (record.held !== held) {
        held = record.held;
        if (held) events.push({ kind: 'held', why: held });
      }
      const why =
        record.status === 'failed' ? (record.reason ?? 'failed') : undefined;
      if (why !== failed) {
        failed = why;
        if (why) events.push({ kind: 'failed', why });
      }
      if ((record.status === 'archived') !== archived) {
        archived = !archived;
        if (archived) events.push({ kind: 'archived' });
      }
      return events;
    },
  };
}
