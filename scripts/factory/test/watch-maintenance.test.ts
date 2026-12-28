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
    return sweepLines(root, day(n + 1));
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

test('runner removals add to the local tally and kept tuples give only their explicit reason', () => {
  const root = testTempDir('remote-');
  const report = sweepReport('workspace', () => {});
  report.out('removed ["runner","/work/a","ws-a"]');
  report.out('removed ["runner","/work/b","ws-b"]');
  report.out(
    'kept ["runner","/work/c: secret","ws-c"]: uncommitted changes',
    'uncommitted changes',
  );
  report.out('swept: removed 0 worktrees, archived 0 workspace records');
  report.finish(root, root, day(0), 2 ** 30);
  const weekly = sweepLines(root, day(7))[0]!;
  expect(weekly).toContain('and 2 worktrees, archived 0 workspaces');
  expect(weekly).toContain('1 uncommitted changes');
  expect(weekly).not.toContain('secret');
});

test('two-part runner worktree and scratch keys keep their actual kind', () => {
  const root = testTempDir('runner-types-');
  const report = sweepReport('workspace', () => {});
  report.out('removed ["build-1","/scratch/stale"]', undefined, 'folder');
  report.out('removed ["build-1","/worktrees/orphan"]', undefined, 'worktree');
  report.out('swept: removed 1 worktrees, archived 0 workspace records');
  report.finish(root, root, day(0), 2 ** 30);
  expect(sweepLines(root, day(7))[0]).toContain(
    'removed 1 folders and 2 worktrees',
  );
});

test('different live sessions and change counts share one weekly reason per cause', () => {
  const root = testTempDir('causes-');
  const report = sweepReport('workspace', () => {});
  for (let i = 1; i <= 4; i++) {
    for (const why of [
      'used by live session sid' + i,
      'a turn of session sid' + i + ' is still stopping',
      'has ' + i + ' uncommitted ' + (i === 1 ? 'change' : 'changes'),
    ])
      report.out('kept workspace abc (label): ' + why, why);
  }
  report.finish(root, root, day(0), 2 ** 30);
  const line = sweepLines(root, day(7))[0]!;
  expect(line).toContain(
    '4 used by a live session, 4 session turn still stopping, 4 has uncommitted changes',
  );
  expect(line).not.toMatch(/sid[0-9]/);
});

test('weekly reasons group workspaces by cause before ranking and retain a finished daily pass on a quick refusal', () => {
  const root = testTempDir('grouped-');
  const report = sweepReport('workspace', () => {});
  for (let i = 1; i <= 8; i++) {
    const why =
      'shares its worktree with ws_' + i + ': HEAD belongs to open PR #' + i;
    report.out('kept workspace id (name): ' + why, why);
  }
  for (const reason of ['dirty', 'in use', 'recent'])
    for (let i = 0; i < 2; i++)
      report.out('kept workspace id (name): ' + reason, reason);
  report.out(
    'swept: archived 0 workspaces, removed 0 worktrees, stopped 0 processes',
  );
  report.workspaceResult('refused', root, root, day(0));
  const weekly = sweepLines(root, day(7))[0]!;
  expect(weekly).toContain('8 HEAD belongs to an open PR, 2 dirty, 2 in use');
  expect(weekly).not.toMatch(/ws_|PR #|shares its worktree/);
  expect(weekly).toContain('free unread to unread');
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
  ws.finish(root, root, day(0), 800 * 2 ** 30);
  for (let n = 0; n < 3; n++) {
    const report = sweepReport('scratch', () => {});
    report.out('largest kept "bad\\q" private 99 bytes: invalid');
    report.out(
      'largest kept "/a folder/a|b" private 99 bytes: busy|\nnext' +
        'a'.repeat(150),
    );
    report.finish(root, root, day(n), (700 - 100 * n) * 2 ** 30);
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

const GiB = 2 ** 30;
function spaceTick(root: string, minute: number, free: number, capacity = 100) {
  const pass = sweepReport('workspace', () => {});
  pass.finish(root, root, at(minute), Math.round(free * GiB), capacity * GiB);
  return sweepLines(root, at(minute)).filter((line) =>
    line.includes('disk-falling'),
  );
}

test('a single dip spanning midnight never reaches the lead', () => {
  const root = testTempDir('dip-');
  for (const [minute, gb] of [
    [0, 100],
    [1440 + 23 * 60, 90],
    [2880 + 30, 89],
    [2880 + 240, 100],
  ] as const)
    expect(spaceTick(root, minute, gb)).toEqual([]);
  expect(sweepLines(root, day(3))).toEqual([]);
});

test('hourly changes during one decline produce exactly one lead notice', () => {
  const root = testTempDir('hourly-');
  expect(spaceTick(root, 0, 100)).toEqual([]);
  expect(spaceTick(root, 1440, 98)).toEqual([]);
  for (const [i, gb] of [97.9, 98.1, 97.8, 98.2, 96].entries())
    expect(spaceTick(root, 2880 + 60 * i, gb)).toEqual([]);
  const lines = sweepLines(root, day(3));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('100.00 GiB to 96.00 GiB');
  expect(spaceTick(root, 4320 + 30, 99)).toEqual(lines);
  expect(spaceTick(root, 4320 + 60, 94)).toEqual(lines);
  expect(sweepLines(root, day(4))[0]).toContain('100.00 GiB to 94.00 GiB');
});

test.each([
  [50, 1],
  [1000, 10],
])(
  'on a %i GiB disk a decline must reach %i GiB over the series',
  (capacity, limit) => {
    const cases = [limit - 1 / GiB, limit, limit + 1 / GiB];
    for (const drop of cases) {
      const root = testTempDir('floor-');
      for (const n of [0, 1, 2])
        spaceTick(root, n * 1440, 40 - (drop * n) / 2, capacity);
      expect(sweepLines(root, day(3))).toHaveLength(drop < limit ? 0 : 1);
    }
  },
);

test('weekly counts survive a late refusal, while held reasons and the daily inventory survive hourly updates', () => {
  const root = testTempDir('held-');
  const ws = () => sweepReport('workspace', () => {});
  const daily = ws();
  daily.out(
    'kept workspace id (path: hidden): HEAD belongs to open PR #12',
    'HEAD belongs to open PR #12',
  );
  daily.out('kept worktree "/safe" (ab122ee): dirty', 'dirty');
  daily.out('kept worktree "/another": used by a live session');
  daily.out('removed worktree "/old" (aabccdd): completed');
  daily.out('archived workspace one (old): finished');
  daily.workspaceResult('refused', root, root, day(0));
  const quick = ws();
  quick.quickOnly();
  quick.out('kept workspace id (folder) in the quick lane: changed');
  quick.out('quick: archived 1 workspaces, stopped 0 processes');
  quick.workspaceResult('swept', root, root, day(1));
  const rows = JSON.parse(
    readFileSync(join(root, 'workspace-passes.json'), 'utf8'),
  );
  expect(rows[0].free).toBeNull();
  const weekly = sweepLines(root, day(7))[0]!;
  expect(weekly).toContain(
    'removed 0 folders and 1 worktrees, archived 2 workspaces',
  );
  expect(weekly).toContain('1 HEAD belongs to an open PR');
  expect(weekly).not.toContain('#12');
  expect(weekly).toContain('1 dirty');
  expect(weekly).toContain('1 used by a live session');
  expect(weekly).not.toMatch(/hidden|changed/);
  const held = ws();
  held.out('held: 5 listed items were used again');
  held.workspaceResult('held', root, root, day(2));
  expect(sweepLines(root, day(7))[0]).toMatch(/5 used again/);
});
