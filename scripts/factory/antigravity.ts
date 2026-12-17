// Read-only access to Antigravity's local SQLite conversations.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { confinedTranscript, harnessSession } from './context.ts';

/** A conversation database, read-only; null when it cannot be opened. */
export function openConversation(file: string): DatabaseSync | null {
  // With its log open, the database is read as SQLite readers read a live
  // one; without, as immutable: a read-only open would create the log files.
  const live = existsSync(`${file}-wal`) && existsSync(`${file}-shm`);
  try {
    return live
      ? new DatabaseSync(file, { readOnly: true })
      : new DatabaseSync(new URL(`${pathToFileURL(file).href}?immutable=1`), {
          readOnly: true,
        });
  } catch {
    return null;
  }
}

/** One protocol buffer field: a varint, or the bytes of a length-delimited one. */
type Wire = { no: number; varint?: number; bytes?: Uint8Array };

/** The top-level fields of a protocol buffer, or null when it is not one. */
export function wire(buffer: Uint8Array): Wire[] | null {
  const fields: Wire[] = [];
  let at = 0;
  const varint = () => {
    let value = 0;
    let scale = 1;
    for (;;) {
      if (at >= buffer.length) throw new Error('truncated');
      const byte = buffer[at++]!;
      value += (byte & 0x7f) * scale;
      if (!(byte & 0x80)) return value;
      scale *= 128;
      if (scale > 2 ** 70) throw new Error('varint too long');
    }
  };
  try {
    while (at < buffer.length) {
      const key = varint();
      const no = Math.floor(key / 8);
      const type = key % 8;
      if (no === 0) return null;
      if (type === 0) fields.push({ no, varint: varint() });
      else if (type === 1) at += 8;
      else if (type === 5) at += 4;
      else if (type === 2) {
        const length = varint();
        if (at + length > buffer.length) return null;
        fields.push({ no, bytes: buffer.subarray(at, at + length) });
        at += length;
      } else return null;
      if (at > buffer.length) return null;
    }
  } catch {
    return null;
  }
  return fields;
}

export const field = (fields: Wire[] | null, no: number) =>
  fields?.find((one) => one.no === no);
export const nested = (fields: Wire[] | null, no: number) => {
  const bytes = field(fields, no)?.bytes;
  return bytes ? wire(bytes) : null;
};
const decoder = new TextDecoder('utf-8', { fatal: true });
export const textOf = (bytes: Uint8Array | undefined) => {
  if (!bytes) return '';
  try {
    return decoder.decode(bytes);
  } catch {
    return '';
  }
};

interface ConversationError {
  at: Date;
  message: string;
}

/**
 * Native error steps, independent of how Paseo displays them.
 * In the captured quota stop (product #3462), Antigravity stored step type
 * 17 with the error message at payload field 24/3/1. Paseo rendered this as
 * assistant text and left lastError empty. Read the provider error field so
 * quoted warnings in conversation text do not register as quota stops.
 */
export function conversationErrors(
  record: Record<string, unknown>,
  dirs: readonly string[],
): ConversationError[] {
  const cascade = harnessSession(record);
  if (!cascade) return [];
  const errors: ConversationError[] = [];
  for (const dir of dirs) {
    const file = confinedTranscript(join(dir, `${cascade}.db`), dir);
    const db = file ? openConversation(file) : null;
    if (!db) continue;
    try {
      const rows = db
        .prepare(
          'SELECT metadata, step_payload FROM steps WHERE step_type = 17',
        )
        .iterate();
      for (const row of rows) {
        if (
          !(row.metadata instanceof Uint8Array) ||
          !(row.step_payload instanceof Uint8Array)
        )
          continue;
        const created = nested(wire(row.metadata), 1);
        const seconds = field(created, 1)?.varint;
        const nanos = field(created, 2)?.varint ?? 0;
        if (seconds === undefined || nanos >= 1_000_000_000) continue;
        const at = new Date(seconds * 1000 + Math.floor(nanos / 1_000_000));
        if (!Number.isFinite(at.getTime())) continue;
        const error = nested(nested(wire(row.step_payload), 24), 3);
        const message = textOf(field(error, 1)?.bytes);
        if (message) errors.push({ at, message });
      }
    } catch {
      // Missing or changing provider schema: use any errors already read.
    } finally {
      db.close();
    }
  }
  return errors;
}
