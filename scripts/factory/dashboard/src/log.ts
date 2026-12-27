/**
 * Reading `events.jsonl`, which the dashboard never writes. `state.json` names
 * the byte offset it folded up to (`log_offset`) and the file's identity
 * (`log_id`, its inode); reading on from that offset joins the snapshot and
 * the stream with no gap and no duplicate (step1-design.md section 9, item 6).
 *
 * Only whole lines are read: a writer appends a line in one `write` under its
 * lock, so a line without its newline yet is left for the next read. A line
 * that does not parse is skipped and counted, as the fold does.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { FactoryEvent, LoggedEvent } from './types.ts';

/** At most this much of the log is read per call. */
export const READ_LIMIT = 512 * 1024;

export interface LogRead {
  /** The log's identity, or null when there is no log yet. */
  logId: string | null;
  events: LoggedEvent[];
  /** The offset to read from next time. */
  next: number;
  /**
   * The log is not the one the caller read before (another inode, or shorter
   * than the caller's offset): the caller must reload `state.json`.
   */
  reset: boolean;
  malformed: number;
}

export function logIdOf(ino: number | bigint) {
  return `inode:${ino}`;
}

/** Normalizes a `log_id` written as `inode:N` or as the bare number. */
export function sameLog(a: string | undefined | null, b: string | null) {
  const norm = (value: string | undefined | null) =>
    value == null ? null : String(value).replace(/^inode:/, '');
  return norm(a) === norm(b);
}

function size(path: string): { ino: number; size: number } | null {
  try {
    const stat = statSync(path);
    return { ino: stat.ino, size: stat.size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function readRange(path: string, from: number, to: number): Buffer {
  const buffer = Buffer.alloc(Math.max(0, to - from));
  if (!buffer.length) return buffer;
  const fd = openSync(path, 'r');
  try {
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, from + read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** Whether a parsed log line is an event: an object with a string time, op and subject. */
export function isEvent(value: unknown): value is FactoryEvent {
  const event = value as FactoryEvent | null;
  return (
    typeof event === 'object' &&
    event !== null &&
    typeof event.ts === 'string' &&
    typeof event.op === 'string' &&
    typeof event.subject === 'string'
  );
}

/** Parses the whole lines of `buffer`, which starts at byte `start`. */
function parseLines(buffer: Buffer, start: number) {
  const events: LoggedEvent[] = [];
  let malformed = 0;
  let lineStart = 0;
  for (;;) {
    const end = buffer.indexOf(0x0a, lineStart);
    if (end < 0) break;
    const text = buffer.subarray(lineStart, end).toString('utf8').trim();
    if (text) {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        value = undefined;
      }
      if (isEvent(value))
        events.push({
          at: start + lineStart,
          next: start + end + 1,
          event: value,
        });
      else malformed += 1;
    }
    lineStart = end + 1;
  }
  return { events, malformed, next: start + lineStart };
}

/**
 * The events after `from`, when the log is still `logId`. With a different
 * log, or one shorter than `from`, it reports `reset` and reads nothing.
 */
export function readLog(
  path: string,
  from: number,
  logId: string | null | undefined,
  limit = READ_LIMIT,
): LogRead {
  const file = size(path);
  if (!file)
    return { logId: null, events: [], next: 0, reset: from > 0, malformed: 0 };
  const id = logIdOf(file.ino);
  if ((logId != null && !sameLog(logId, id)) || from > file.size)
    return { logId: id, events: [], next: from, reset: true, malformed: 0 };
  const buffer = readRange(path, from, Math.min(file.size, from + limit));
  const parsed = parseLines(buffer, from);
  return { logId: id, ...parsed, reset: false };
}

/**
 * The last `count` events that end at or before `end` (the snapshot's
 * offset), for the Log tab's first screen.
 */
export function tailLog(
  path: string,
  end: number,
  count: number,
  limit = READ_LIMIT,
): LogRead {
  const file = size(path);
  if (!file)
    return { logId: null, events: [], next: 0, reset: false, malformed: 0 };
  const stop = Math.min(end, file.size);
  let start = Math.max(0, stop - limit);
  let buffer = readRange(path, start, stop);
  if (start > 0) {
    // Begin at the first whole line.
    const first = buffer.indexOf(0x0a);
    if (first < 0) buffer = Buffer.alloc(0);
    else {
      buffer = buffer.subarray(first + 1);
      start += first + 1;
    }
  }
  const parsed = parseLines(buffer, start);
  return {
    logId: logIdOf(file.ino),
    events: parsed.events.slice(-count),
    next: parsed.next,
    reset: false,
    malformed: parsed.malformed,
  };
}
