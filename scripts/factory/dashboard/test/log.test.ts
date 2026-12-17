import {
  appendFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { logIdOf, readLog, sameLog, tailLog } from '../src/log.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';

let dir: string;
let path: string;
const line = (n: number) =>
  JSON.stringify({
    v: 1,
    ts: `2026-12-01T10:0${n}:00Z`,
    op: 'set',
    subject: `pr:${n}`,
  }) + '\n';

beforeEach(() => {
  dir = testTempDir('dash-log-');
  path = join(dir, 'events.jsonl');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('reads on from an offset with no gap and no duplicate', () => {
  writeFileSync(path, line(1) + line(2));
  const id = logIdOf(statSync(path).ino);
  const first = readLog(path, 0, id);
  expect(first.events.map((e) => e.event.subject)).toEqual(['pr:1', 'pr:2']);
  appendFileSync(path, line(3));
  const second = readLog(path, first.next, id);
  expect(second.events.map((e) => e.event.subject)).toEqual(['pr:3']);
  expect(second.events[0]!.at).toBe(first.next);
  expect(readLog(path, second.next, id).events).toEqual([]);
});

test('leaves a line without its newline for the next read', () => {
  writeFileSync(path, line(1) + line(2).slice(0, 20));
  const read = readLog(path, 0, null);
  expect(read.events).toHaveLength(1);
  expect(read.next).toBe(Buffer.byteLength(line(1)));
  appendFileSync(path, line(2).slice(20));
  expect(readLog(path, read.next, null).events[0]!.event.subject).toBe('pr:2');
});

test('skips and counts malformed lines', () => {
  writeFileSync(path, line(1) + '{"torn\n' + '{"ts":"x"}\n' + line(2));
  const read = readLog(path, 0, null);
  expect(read.events.map((e) => e.event.subject)).toEqual(['pr:1', 'pr:2']);
  expect(read.malformed).toBe(2);
});

test('reports a reset when the log was replaced or truncated', () => {
  writeFileSync(path, line(1) + line(2));
  const id = logIdOf(statSync(path).ino);
  const end = readLog(path, 0, id).next;
  // Rotation: a new file with a new inode.
  writeFileSync(join(dir, 'new.jsonl'), line(3));
  renameSync(join(dir, 'new.jsonl'), path);
  expect(readLog(path, end, id).reset).toBe(true);
  // Truncation: the same file, shorter than the reader's offset.
  const now = logIdOf(statSync(path).ino);
  expect(readLog(path, end, now).reset).toBe(true);
});

test('reads nothing and asks for no reset before the log exists', () => {
  expect(readLog(path, 0, null)).toMatchObject({
    logId: null,
    events: [],
    reset: false,
  });
  // A reader that had a log and lost it must reload.
  expect(readLog(path, 10, 'inode:1').reset).toBe(true);
});

test('accepts a log_id written with or without its prefix', () => {
  expect(sameLog('inode:42', 'inode:42')).toBe(true);
  expect(sameLog('42', 'inode:42')).toBe(true);
  expect(sameLog('inode:41', 'inode:42')).toBe(false);
});

test('reads in bounded steps', () => {
  writeFileSync(path, line(1) + line(2) + line(3));
  const step = Buffer.byteLength(line(1)) + 5;
  const first = readLog(path, 0, null, step);
  expect(first.events).toHaveLength(1);
  const second = readLog(path, first.next, null, step);
  expect(second.events.map((e) => e.event.subject)).toEqual(['pr:2']);
});

test('tails the last events that end at the snapshot offset', () => {
  writeFileSync(path, line(1) + line(2) + line(3) + line(4));
  const snapshotEnd = Buffer.byteLength(line(1) + line(2) + line(3));
  const tail = tailLog(path, snapshotEnd, 2);
  expect(tail.events.map((e) => e.event.subject)).toEqual(['pr:2', 'pr:3']);
  expect(tail.next).toBe(snapshotEnd);
  // Reading on from there gives exactly the rest.
  expect(
    readLog(path, tail.next, tail.logId).events.map((e) => e.event.subject),
  ).toEqual(['pr:4']);
});

test('a bounded tail starts at a whole line', () => {
  writeFileSync(path, line(1) + line(2) + line(3));
  const end = statSync(path).size;
  const tail = tailLog(path, end, 10, Buffer.byteLength(line(3)) + 7);
  expect(tail.events.map((e) => e.event.subject)).toEqual(['pr:3']);
  expect(tail.malformed).toBe(0);
});
