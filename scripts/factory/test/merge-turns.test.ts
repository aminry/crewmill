import { expect, test } from 'vitest';
import type { Pull, Comparison } from '../factory-merge.ts';
import {
  readTurns,
  mergeTurns,
  turnLines,
  type Turns,
} from '../merge-turns.ts';

function scenario() {
  const state: Turns = { candidates: {}, waiting: {} };
  const pulls: Pull[] = [1, 2, 3, 4].map((number) => ({
    number,
    head: { sha: String(number) },
  }));
  const compare = (head: string): Comparison | null => ({
    files: [
      {
        filename: head === '4' ? 'other.ts' : 'shared.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
      },
    ],
  });
  const pass = (minute = 0, read = compare) =>
    mergeTurns(state, pulls, minute * 60000, 30, read);
  const conflict = (number: number, head: string, minute = 0) => {
    const job = pass(minute);
    job.approve(number, head, minute);
    job.conflict(number, head);
  };
  conflict(1, 'a');
  conflict(1, 'a');
  expect(pass().wait(2)).toBeUndefined();
  conflict(1, 'b');
  return { pass, state, pulls, conflict, compare };
}

test('the deadline is fixed and starts two hours without another turn', () => {
  const { pass, conflict, state, pulls, compare } = scenario();
  conflict(1, 'c', 20);
  expect(pass(29).wait(2)?.holder).toBe(1);
  expect(turnLines(state, 29 * 60000)).toEqual([
    '#1 has the turn until 1970-01-01T00:30:00.000Z',
    '#2 waits for #1 on shared.ts',
  ]);
  expect(pass(30).wait(2)).toBeUndefined();
  pass(35).forget(1);
  expect(state.candidates[1]?.cooldown).toBe(150 * 60000);
  const expired = structuredClone(state);
  mergeTurns(expired, pulls, 150 * 60000, 30, compare);
  expect(expired.candidates[1]).toBeUndefined();
  conflict(1, 'd', 40);
  conflict(1, 'e', 149);
  expect(pass(149).wait(2)).toBeUndefined();
  conflict(1, 'f', 150);
  conflict(1, 'g', 155);
  expect(pass(155).wait(2)?.holder).toBe(1);
});

test('a pass after the deadline and cooldown records a fresh first conflict', () => {
  const { pass, state, conflict } = scenario();
  conflict(1, 'next', 160);
  expect(state.candidates[1]).toMatchObject({
    approved: 160,
    conflict: 'next',
  });
  expect(state.candidates[1]?.cooldown).toBeUndefined();
  conflict(1, 'another', 165);
  expect(pass(165).wait(2)?.holder).toBe(1);
});

test('a failed read lets others through without granting a competing turn', () => {
  const { pass, conflict, state } = scenario();
  conflict(2, 'c', 5);
  const deadline = state.candidates[1]?.until;
  const job = pass(10);
  job.unavailable();
  expect(job.wait(2)).toBeUndefined();
  job.approve(2, 'd', 10);
  job.conflict(2, 'd');
  expect(state.candidates[2]?.until).toBeUndefined();
  expect(state.candidates[2]?.conflict).toBe('c');
  expect(state.candidates[1]?.until).toBe(deadline);
  expect(pass(15).wait(2)?.holder).toBe(1);
});

test('earliest approval wins even in reverse order and holders never wait', () => {
  const { pass, state, pulls } = scenario();
  state.candidates = {
    1: { head: 'a', approved: 2, conflict: 'a' },
    2: { head: 'b', approved: 1, conflict: 'b' },
  };
  const job = pass();
  for (const pull of job.order.slice(0, 2)) {
    job.approve(pull.number, 'c', 3);
    job.conflict(pull.number, 'c');
  }
  expect(pulls[0]?.number).toBe(1);
  expect(job.wait(1)?.holder).toBe(2);
  expect(job.wait(2)).toBeUndefined();
  expect(job.wait(4)).toBeUndefined();
});

test('a stack shares its paths and cannot wait on one of its own members', () => {
  const { pass, pulls } = scenario();
  pulls[0]!.body = 'Land together: #2';
  pulls[1]!.body = 'Land together: #3';
  const job = pass();
  expect(job.wait(2)).toBeUndefined();
  expect(job.wait(3)).toBeUndefined();
  expect(job.wait(4)).toBeUndefined();
  pulls[0]!.body = '';
  pulls[1]!.body = 'Land together: #4';
  expect(pass().wait(4)?.holder).toBe(1);
});

test.each(['priority', 'train-priority', 'incident-fix', 'main-red', 'revert'])(
  'exempts %s',
  (name) => {
    const { pass, pulls } = scenario();
    pulls[1]!.labels = [{ name }];
    expect(pass().wait(2)).toBeUndefined();
  },
);

test('a revert by title bypasses a turn', () => {
  const { pass, pulls } = scenario();
  pulls[1]!.title = 'Revert "an earlier change"';
  expect(pass().wait(2)).toBeUndefined();
});

test.each(['1', '2'])('no hold on an unreadable comparison for %s', (head) => {
  const { pass, compare } = scenario();
  expect(
    pass(0, (id) => (id === head ? null : compare(id))).wait(2),
  ).toBeUndefined();
  expect(
    pass(0, (id) => {
      if (id === head) throw new Error('comparison unavailable');
      return compare(id);
    }).wait(2),
  ).toBeUndefined();
});

test('untrusted members cannot join, expand, or bypass a turn by title', () => {
  const { pulls, state, compare } = scenario();
  const outsider = pulls[3]!;
  outsider.title = 'Revert a change';
  outsider.body = 'Land together: #1, #2';
  pulls[0]!.body = 'Land together: #4';
  const reads: string[] = [];
  const job = mergeTurns(
    state,
    pulls,
    0,
    30,
    (head) => {
      reads.push(head);
      return compare(head);
    },
    (pull) => pull !== outsider,
  );
  expect(job.wait(2)?.holder).toBe(1);
  expect(reads).not.toContain('4');
  expect(job.wait(4)).toBeUndefined();
  outsider.head!.sha = '3';
  expect(job.wait(4)?.holder).toBe(1);
});

test('renames cover the old path and incomplete comparisons never hold', () => {
  const { pass, compare } = scenario();
  const original = compare('1')!.files[0]!;
  const renamed = { ...original, status: 'renamed', filename: 'moved.ts' };
  const check = (files: Comparison['files']) =>
    pass(0, (id) => (id === '1' ? { files } : compare(id))).wait(2);
  expect(
    check([{ ...renamed, previous_filename: original.filename }])?.files,
  ).toEqual([original.filename]);
  expect(check([renamed])).toBeUndefined();
  expect(check(Array.from({ length: 300 }, () => original))).toBeUndefined();
});

test('corrupt receipts cannot supply a deadline or a wait', () => {
  const { state, pass } = scenario();
  pass().wait(2);
  state.waiting[2]!.files = null as unknown as string[];
  expect(readTurns(state)?.waiting).toEqual({});
  state.candidates[1]!.until = Number.MAX_VALUE;
  expect(readTurns(state)?.candidates).toEqual({});
  state.candidates[1] = null as never;
  expect(readTurns(state)?.candidates).toEqual({});
});
