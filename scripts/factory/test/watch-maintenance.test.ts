import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { scheduleLines } from '../watch-schedules.ts';
import { sweepLines, sweepReport } from '../sweep-report.ts';
import type { RuntimeSchedule } from '../runtime/runtime.ts';

const monday = Date.parse('2026-12-07T00:00:00Z');
const at = (minute: number) => new Date(monday + minute * 60000);
const day = (n: number) => at(n * 1440);

test('a finished runtime schedule stays expected after removal, recovers and can be deliberately retired', () => {
  const root = testTempDir('schedule-');
  let rows: RuntimeSchedule[] = [
    {
      id: 'daily',
      name: 'check',
      status: 'completed',
      lastRunAt: at(0).toISOString(),
    },
  ];
  const tick = (
    minute: number,
    expected: Record<string, number> = { check: 120 },
  ) => scheduleLines(root, at(minute), expected, () => rows, true);
  expect(tick(240)).toEqual([]);
  expect(tick(241)).toEqual([
    'INCIDENT schedule-missing schedule:check stale 241 last run: 2026-12-07T00:00:00.000Z (overdue)',
  ]);
  rows = [];
  expect(tick(300)[0]).toContain('2026-12-07T00:00:00.000Z (missing)');
  rows = [
    { name: 'check', status: 'active', lastRunAt: at(301).toISOString() },
  ];
  expect(tick(301)).toEqual([]);
  rows = [];
  expect(tick(542)[0]).toContain(at(301).toISOString());
  expect(tick(543, {})).toEqual([]);
  expect(tick(544)).toEqual([]);
  expect(tick(785)[0]).toContain('never observed');
});

test('a disabled expectation never reads the runtime; a missing first run gets two intervals', () => {
  const root = testTempDir('missing-');
  expect(
    scheduleLines(
      root,
      day(0),
      {},
      () => {
        throw Error('off');
      },
      true,
    ),
  ).toEqual([]);
  const read = (minute: number) =>
    scheduleLines(root, at(minute), { check: 60 }, () => [], true);
  expect(read(0)).toEqual([]);
  expect(read(120)).toEqual([]);
  expect(read(121)[0]).toContain('schedule:check stale 121');
});

test('falling free space despite completed passes names the largest folders, and recovery clears it', () => {
  const root = testTempDir('disk-');
  const free = (n: number, gb: number) => {
    const log = sweepReport('scratch', () => {});
    log.out('kept 2: open by a process');
    log.out(
      'largest kept "/scratch/large" private 10000 bytes: open by a process',
    );
    log.out('swept: 0 folders; free unread before, unread after');
    log.finish(root, root, day(n), gb * 2 ** 30);
    return sweepLines(root, day(n));
  };
  expect(free(0, 42)).toEqual([]);
  expect(free(1, 40)).toEqual([]);
  expect(free(2, 43)).toEqual([]);
  expect(free(3, 42)).toEqual([]);
  expect(free(4, 40)).toEqual([
    'ACTION disk-falling factory:disk falling 2 days of successful sweeps, free 43.00 GiB to 40.00 GiB, largest kept: large private 10000 bytes: open by a process',
  ]);
  expect(free(5, 45)).toEqual([]);
  expect(sweepLines(root, day(7))).toEqual([
    expect.stringMatching(
      /sweep-week .*removed 0 folders and 0 worktrees, archived 0 workspaces, kept .*2 open by a process, free 42.00 GiB to 45.00 GiB/,
    ),
  ]);
});

test('weekly counts come from successful pass output, including both workspace lanes', () => {
  const root = testTempDir('weekly-');
  const scratch = sweepReport('scratch', () => {});
  scratch.out('deleted "/scratch/old" own 1 MiB');
  scratch.finish(root, root, day(0), 2 ** 30);
  const ws = sweepReport('workspace', () => {});
  ws.out('kept worktree "/repo": dirty');
  ws.out('removed worktree "/old" (012345678): finished');
  ws.out(
    'swept: archived 2 workspaces, removed 1 worktrees, stopped 0 processes',
  );
  ws.out('quick: archived 1 workspaces, stopped 0 processes');
  ws.finish(root, root, day(1), 2 ** 31);
  expect(sweepLines(root, day(6))).toEqual([]);
  expect(sweepLines(root, day(7))[0]).toContain(
    'removed 1 folders and 1 worktrees, archived 3 workspaces, kept (last reasons): 1 dirty, free 1.00 GiB to 2.00 GiB',
  );
  expect(sweepLines(root, day(14))).toEqual([]);
});

test('a stable ID wins over a name and the newest valid same-name run wins over an old completion', () => {
  const root = testTempDir('reused-name-');
  const rows = [
    { id: 'old', name: 'check', lastRunAt: day(0).toISOString() },
    { id: 'new', name: 'check', lastRunAt: day(1).toISOString() },
    { id: 'future', name: 'check', lastRunAt: day(3).toISOString() },
    { id: 'check', name: 'other', lastRunAt: day(0).toISOString() },
  ];
  const read = () =>
    scheduleLines(root, day(1), { check: 60 }, () => rows, false);
  expect(read()[0]).toContain(day(0).toISOString());
  rows.pop();
  expect(read()).toEqual([]);
  expect(readdirSync(root)).toEqual([]);
  rows.splice(1, 1);
  expect(read()[0]).toContain(day(0).toISOString());
});

test('a failed publication leaves the alert usable and no partial report', () => {
  const root = testTempDir('schedule-full-');
  const file = join(root, 'watch-schedules.json');
  writeFileSync(
    file,
    JSON.stringify([['check', { since: monday, last: 'bad' }]]),
  );
  const warning = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true);
  try {
    const lines = scheduleLines(
      root,
      day(1),
      { check: 60 },
      () => {
        // A directory cannot be replaced by the final file rename.
        unlinkSync(file);
        mkdirSync(file);
        return [];
      },
      true,
    );
    expect(lines[0]).toContain('never observed');
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining('could not save'),
    );
    expect(readdirSync(root)).toEqual(['watch-schedules.json']);
  } finally {
    warning.mockRestore();
  }
});

test.each(['{', '[null]', '[{"at":42}]'])(
  'an unreadable pass history survives the next pass: %s',
  (raw) => {
    const root = testTempDir('bad-history-');
    const file = join(root, 'scratch-passes.json');
    writeFileSync(file, raw);
    const log: string[] = [];
    sweepReport('scratch', (line) => log.push(line)).finish(root, root, day(0));
    expect(log[0]).toContain('could not save');
    expect(readFileSync(file, 'utf8')).toEqual(raw);
    expect(() => sweepLines(root, day(7))).toThrow();
  },
);

test('keep paths cannot supply a reason or a second agent instruction', () => {
  const root = testTempDir('hostile-');
  const ws = sweepReport('workspace', () => {});
  ws.out('kept protected or unreadable worktree "/path: constructor"');
  ws.out('kept lock: end pending or unreadable "/path: hidden"');
  ws.out('kept: could not notify lead "/path: toString"');
  ws.finish(root, root, day(0), 800);
  for (let n = 0; n < 3; n++) {
    const report = sweepReport('scratch', () => {});
    report.out('largest kept "bad\\q" private 99 bytes: invalid');
    report.out(
      'largest kept "/a folder/a|b" private 99 bytes: busy|\nnext' +
        'a'.repeat(150),
    );
    report.finish(root, root, day(n), 700 - 100 * n);
  }
  const text = sweepLines(root, day(7)).join(' ');
  expect(text).toContain('a_b private 99 bytes');
  expect(text).toContain('1 protected or unreadable');
  expect(text).not.toMatch(
    /constructor|hidden|toString|[|\r\n]|invalid|a{101}/,
  );
  expect(statSync(join(root, 'scratch-passes.json')).mode & 0o777).toBe(0o600);
});

test('a gap or an unreadable day breaks the series and the week uses readable endpoints', () => {
  const root = testTempDir('gaps-');
  for (const [n, free] of [
    [0, null],
    [1, 500],
    [2, 400],
    [3, null],
    [4, 300],
    [6, 200],
    [7, null],
  ] as const) {
    sweepReport('scratch', () => {}).finish(
      root,
      root,
      day(n),
      free === null ? null : free * 2 ** 30,
    );
  }
  const result = sweepLines(root, day(7));
  expect(result).toHaveLength(1);
  expect(result[0]).toContain('free 500.00 GiB to 200.00 GiB');
});
