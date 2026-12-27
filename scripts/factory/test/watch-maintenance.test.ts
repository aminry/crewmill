import { expect, test } from 'vitest';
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
