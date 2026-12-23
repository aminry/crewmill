import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  RELEASE_WINDOW_MAX_MS,
  releaseWindowHold,
  greenReleaseRuns,
  standingReleases,
  safetyNetReleaseHold,
  headRunHold,
  heavyRunHold,
  releaseHold,
  releaseHoldRuns,
  releaseQueueLines,
  type CIRun,
} from '../release-ci.ts';
import { lineKey } from '../watch-notify.ts';
import type { Runner } from '../runner.ts';

const project = { repo: 'owner/repo', base: 'main', workflow: 'ci.yml' };
// Recorded API timestamps from the first job of a hotfix release.
const created = '2026-12-16T13:25:57Z';
const release: CIRun = {
  id: 49807386455,
  path: '.github/workflows/ci.yml',
  event: 'workflow_dispatch',
  head_branch: 'main',
  head_sha: 'a'.repeat(40),
  display_title: 'Full CI',
  status: 'queued',
  conclusion: null,
  created_at: created,
  updated_at: created,
};

test('blocks both queued and running releases, and blocks a freeze before the run exists', () => {
  expect(releaseHold([release], false)).toContain(String(release.id));
  expect(releaseHold([{ ...release, status: 'in_progress' }], false)).toContain(
    String(release.id),
  );
  expect(releaseHold([], true)).toBe('Mergify release freeze');
  expect(releaseHold(null, false)).toBe('release priority could not be read');
  expect(releaseHold([], null)).toBe('release priority could not be read');
  expect(
    releaseHold(
      [
        { ...release, status: 'completed', conclusion: 'success' },
        { ...release, display_title: 'Nightly full CI' },
        { ...release, display_title: 'Main CI safety net' },
        { ...release, event: 'push' },
      ],
      false,
    ),
  ).toBeNull();
});

test('attributes an incident job queued for over ten minutes to the jobs holding the registered release runners', () => {
  const unassigned = {
    id: 153455018131,
    created_at: created,
    status: 'queued',
    runner_id: null,
    runner_name: null,
  };
  const safety = {
    ...release,
    id: 49789952510,
    display_title: 'Main CI safety net',
  };
  const push = { ...release, id: 49807009712, event: 'push' };
  const nightly = { ...release, id: 49816315313, event: 'schedule' };
  const branchRun = { ...release, id: 49816315314, head_branch: 'test-branch' };
  const active = [safety, push, nightly, branchRun];
  const read = vi.fn<Runner>((_, args) => {
    const path = args[1]!.split('/actions/')[1]!;
    const label = ['self-hosted', 'Linux', 'X64', 'example-release'].map(
      (name) => ({ name }),
    );
    const data =
      path === 'variables/RELEASE_CI_RUNNER'
        ? { value: '["self-hosted","linux","x64","example-release"]' }
        : path === 'runners?per_page=100&page=1'
          ? {
              total_count: 101,
              runners: [
                { id: 12, busy: true, labels: label },
                { id: 13, busy: true, labels: label },
                { id: 15, busy: true, labels: label },
                { id: 16, busy: true, labels: [{ name: 'other' }] },
              ],
            }
          : path === 'runners?per_page=100&page=2'
            ? {
                total_count: 101,
                runners: [{ id: 14, busy: true, labels: label }],
              }
            : path === 'runs?status=in_progress&per_page=100'
              ? { workflow_runs: active }
              : path.includes(String(release.id))
                ? {
                    jobs: [
                      unassigned,
                      { ...unassigned, id: 2, runner_id: 11 },
                      { ...unassigned, id: 3, status: 'in_progress' },
                      {
                        ...unassigned,
                        id: 4,
                        created_at: '2026-12-16T14:10:00Z',
                      },
                    ],
                  }
                : {
                    jobs: [
                      {
                        id: 40,
                        runner_id:
                          active.findIndex(({ id }) =>
                            path.includes(String(id)),
                          ) + 12,
                        status: 'in_progress',
                        labels: ['some-other-lane'],
                      },
                    ],
                  };
    return { code: 0, stdout: JSON.stringify(data), stderr: '' };
  });
  expect(
    releaseQueueLines(
      read,
      project,
      [release],
      new Date('2026-12-16T13:55:57Z'),
    ),
  ).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  expect(
    releaseQueueLines(
      read,
      project,
      [release],
      new Date('2026-12-16T14:15:00Z'),
    ),
  ).toEqual([
    'ACTION release-runner-wait run:49807386455 queued 49 (1 job), release pool holders: safety-net run:49789952510 job:40 runner:12, main-push run:49807009712 job:40 runner:13, nightly run:49816315313 job:40 runner:14, other run:49816315314 job:40 runner:15',
  ]);
  expect(
    releaseQueueLines(
      read,
      project,
      [release],
      new Date('2026-12-16T14:15:00Z'),
      { perRun: false, waitMin: 10, skipOwnHolders: false },
    ),
  ).toEqual([
    'ACTION release-runner-wait job:153455018131 queued 49 release run:49807386455, release pool holders: safety-net run:49789952510 job:40 runner:12, main-push run:49807009712 job:40 runner:13, nightly run:49816315313 job:40 runner:14, other run:49816315314 job:40 runner:15',
  ]);
});

test('release-runner-wait batches per run, waits 30m, skips own-holder runs, and respects settings turned off', () => {
  let ownHolding = false;
  const label = ['self-hosted', 'release'].map((name) => ({ name }));
  const read: Runner = (_, args) => {
    const path = args[1]!.split('/actions/')[1]!;
    const data =
      path === 'variables/RELEASE_CI_RUNNER'
        ? { value: '["self-hosted","release"]' }
        : path === 'runners?per_page=100&page=1'
          ? { total_count: 1, runners: [{ id: 12, busy: true, labels: label }] }
          : path === 'runs?status=in_progress&per_page=100'
            ? {
                workflow_runs: [
                  ownHolding ? release : { ...release, id: 99, event: 'push' },
                ],
              }
            : path.includes(String(release.id))
              ? {
                  jobs: [
                    {
                      id: 101,
                      created_at: created,
                      status: 'queued',
                      runner_id: null,
                      runner_name: null,
                    },
                    {
                      id: 102,
                      created_at: '2026-12-16T13:30:00Z',
                      status: 'queued',
                      runner_id: null,
                      runner_name: null,
                    },
                    ...(ownHolding
                      ? [
                          {
                            id: 103,
                            created_at: created,
                            status: 'in_progress',
                            runner_id: 12,
                            runner_name: 'r-12',
                          },
                        ]
                      : []),
                  ],
                }
              : {
                  jobs: [
                    {
                      id: 40,
                      created_at: created,
                      status: 'in_progress',
                      runner_id: 12,
                      runner_name: 'r-12',
                    },
                  ],
                };
    return { code: 0, stdout: JSON.stringify(data), stderr: '' };
  };
  const at15m = new Date('2026-12-16T13:41:00Z');
  const at45m = new Date('2026-12-16T14:11:00Z');
  // Default 30m threshold holds at 15m; lowered waitMin=10 fires at 15m.
  expect(releaseQueueLines(read, project, [release], at15m)).toEqual([]);
  expect(
    releaseQueueLines(read, project, [release], at15m, { waitMin: 10 }),
  ).toHaveLength(1);
  // Default perRun emits 1 line for 2 waiting jobs; perRun=false emits 2 lines.
  const perRunLines = releaseQueueLines(read, project, [release], at45m);
  expect(perRunLines).toEqual([
    'ACTION release-runner-wait run:49807386455 queued 45 (2 jobs), release pool holders: main-push run:99 job:40 runner:12',
  ]);
  expect(lineKey(perRunLines[0]!)).toBe(
    'release-runner-wait run:49807386455 queued',
  );
  expect(
    releaseQueueLines(read, project, [release], at45m, { perRun: false }),
  ).toHaveLength(2);
  // When the waiting run already holds a release runner, skip by default; emit when disabled.
  ownHolding = true;
  expect(releaseQueueLines(read, project, [release], at45m)).toEqual([]);
  expect(
    releaseQueueLines(read, project, [release], at45m, {
      skipOwnHolders: false,
    }),
  ).toEqual([
    'ACTION release-runner-wait run:49807386455 queued 45 (2 jobs), release pool holders: release run:49807386455 job:103 runner:12',
  ]);
  // API failures on RELEASE_CI_RUNNER or runs?status=in_progress fail safe and still emit alerts.
  for (const failingPath of [
    'variables/RELEASE_CI_RUNNER',
    'runs?status=in_progress&per_page=100',
  ]) {
    const partialRead: Runner = (cmd, args) =>
      args[1]!.includes(failingPath)
        ? { code: 1, stdout: '', stderr: 'api error' }
        : read(cmd, args);
    expect(releaseQueueLines(partialRead, project, [release], at45m)).toEqual([
      'ACTION release-runner-wait run:49807386455 queued 45 (2 jobs), release pool holders: unavailable',
    ]);
  }
});

test('at most one heavy full run: the nightly waits for a safety net and the safety net for a nightly', () => {
  const base: CIRun = {
    id: 1,
    path: '.github/workflows/ci.yml',
    event: 'workflow_dispatch',
    head_branch: 'main',
    head_sha: 'a'.repeat(40),
    display_title: 'Main CI safety net',
    status: 'in_progress',
    conclusion: null,
    created_at: '2026-12-20T03:53:00Z',
    updated_at: '2026-12-20T03:53:00Z',
  };
  const safety = { ...base, id: 11 };
  const nightly = { ...base, id: 12, display_title: 'Nightly full CI' };
  const scheduled = { ...nightly, id: 13, event: 'schedule' };
  expect(heavyRunHold([safety], 'nightly')).toBe(
    'main CI safety net run 11 is active',
  );
  expect(heavyRunHold([nightly], 'safety-net')).toBe(
    'nightly full CI run 12 is active',
  );
  expect(heavyRunHold([scheduled], 'safety-net')).toBe(
    'nightly full CI run 13 is active',
  );
  // A run of its own kind, a finished one or unreadable runs hold nothing.
  expect(heavyRunHold([safety], 'safety-net')).toBeNull();
  expect(heavyRunHold([nightly], 'nightly')).toBeNull();
  expect(
    heavyRunHold([{ ...safety, status: 'completed' }], 'nightly'),
  ).toBeNull();
  expect(heavyRunHold(null, 'nightly')).toBeNull();
});

test('a full run waits for a run already queued or in progress for the same commit', () => {
  const head = 'cd745e6e4'.padEnd(40, '0');
  const push: CIRun = {
    id: 10900408548,
    path: '.github/workflows/ci.yml',
    event: 'push',
    head_branch: 'main',
    head_sha: head,
    display_title: 'Land #1',
    status: 'queued',
    conclusion: null,
    created_at: '2026-12-21T21:13:00Z',
    updated_at: '2026-12-21T21:13:00Z',
  };
  expect(headRunHold([push], head)).toBe(
    'push run 10900408548 is queued for cd745e6e4',
  );
  const dispatch = {
    ...push,
    id: 10906437933,
    event: 'workflow_dispatch',
    status: 'in_progress',
  };
  expect(headRunHold([dispatch], head)).toBe(
    'workflow_dispatch run 10906437933 is in_progress for cd745e6e4',
  );
  // Another commit's run, a finished one, an unknown head or unreadable runs
  // hold nothing.
  expect(headRunHold([push], 'b'.repeat(40))).toBeNull();
  expect(headRunHold([{ ...push, status: 'completed' }], head)).toBeNull();
  expect(headRunHold([push], undefined)).toBeNull();
  expect(headRunHold(null, head)).toBeNull();
});

test('a release-candidate dispatch on a release branch or tag takes release priority while it runs', () => {
  const run = (over: Partial<CIRun>): CIRun => ({
    id: 10738729309,
    path: '.github/workflows/ci.yml',
    event: 'workflow_dispatch',
    head_branch: 'release-24-rc1',
    head_sha: 'b'.repeat(40),
    display_title: 'Full CI',
    status: 'in_progress',
    conclusion: null,
    created_at: '2026-12-21T05:54:10Z',
    updated_at: '2026-12-21T05:54:10Z',
    ...over,
  });
  const listed: CIRun[] = [
    run({}),
    // Any title on a release branch or tag is a release-candidate run
    // (issue 505, fold-in 7): the release flow's smaller re-verification.
    run({ id: 2, display_title: 'Lean CI' }),
    run({ id: 6, display_title: 'Re-verify', head_branch: 'release/25' }),
    run({ id: 7, display_title: 'Re-verify', head_branch: 'release-25.1' }),
    // Another branch's dispatch under another title is not.
    run({ id: 8, display_title: 'Lean CI', head_branch: 'feature/release' }),
    run({ id: 3, status: 'completed', conclusion: 'success' }),
    // The base's own run is the base list's, and another workflow's is not this one's.
    run({ id: 4, head_branch: 'main' }),
    run({ id: 5, path: '.github/workflows/other.yml' }),
  ];
  const runner = ((_: string, args: string[]) => ({
    code: 0,
    stderr: '',
    stdout: JSON.stringify({
      workflow_runs: args[1]?.includes('branch=') ? [] : listed,
    }),
  })) as Runner;
  const project = { repo: 'owner/repo', base: 'main', workflow: 'ci.yml' };
  const runs = releaseHoldRuns(runner, project);
  expect(runs?.map(({ id }) => id)).toEqual([10738729309, 2, 6, 7]);
  expect(releaseHold(runs, false)).toBe('release full CI run 10738729309');
  const unreadable = (() => ({ code: 1, stderr: '', stdout: '' })) as Runner;
  expect(releaseHoldRuns(unreadable, project)).toBeNull();
  // The base list read but the release branches' did not: still unreadable,
  // so release priority holds (releaseHold says it could not be read).
  const branchesUnreadable = ((_: string, args: string[]) =>
    args[1]?.includes('branch=')
      ? { code: 0, stderr: '', stdout: '{"workflow_runs":[]}' }
      : { code: 1, stderr: '', stdout: '' }) as Runner;
  expect(releaseHoldRuns(branchesUnreadable, project)).toBeNull();
  expect(releaseHold(releaseHoldRuns(branchesUnreadable, project), false)).toBe(
    'release priority could not be read',
  );
});

test('the hold names a release-candidate run on a release branch whatever its title', () => {
  const run: CIRun = {
    id: 9,
    path: '.github/workflows/ci.yml',
    event: 'workflow_dispatch',
    head_branch: 'release/25',
    head_sha: 'c'.repeat(40),
    display_title: 'Re-verify',
    status: 'queued',
    conclusion: null,
    created_at: '2026-12-22T18:00:00Z',
    updated_at: '2026-12-22T18:00:00Z',
  };
  expect(releaseHold([run], false)).toBe('release full CI run 9');
  expect(releaseHold([{ ...run, head_branch: 'main' }], false)).toBeNull();
  expect(releaseHold([{ ...run, event: 'push' }], false)).toBeNull();
});

test('an open release window holds the full runs until it expires, at most 12 hours after it was written', () => {
  const root = testTempDir('release-window-');
  const file = join(root, 'release-window.json');
  const at = new Date('2026-12-22T20:00:00Z');
  const hour = 3_600_000;
  const write = (window: unknown, written = at) => {
    writeFileSync(
      file,
      typeof window === 'string' ? window : JSON.stringify(window),
    );
    utimesSync(file, written, written);
  };
  const later = (hours: number) => new Date(at.getTime() + hours * hour);
  // No file: nothing holds.
  expect(releaseWindowHold(root, at)).toBeNull();
  write({
    name: 'release-25',
    branch: 'release/25',
    opened: at.toISOString(),
    expires: later(12).toISOString(),
  });
  expect(releaseWindowHold(root, later(1))).toBe(
    'release window release-25 open until 2026-12-23T08:00:00.000Z',
  );
  expect(releaseWindowHold(root, later(12))).toBeNull();
  // An expiry far ahead still ends 12 hours after the last write.
  write({ name: 'release-25', expires: later(100).toISOString() });
  expect(releaseWindowHold(root, later(11))).toContain(
    'open until 2026-12-23T08:00',
  );
  expect(
    releaseWindowHold(root, new Date(at.getTime() + RELEASE_WINDOW_MAX_MS)),
  ).toBeNull();
  // An odd name is not printed.
  write({ name: 'x y\nz', expires: later(2).toISOString() });
  expect(releaseWindowHold(root, at)).toBe(
    'release window unnamed open until 2026-12-22T22:00:00.000Z',
  );
  // A damaged file holds, but only until it is 12 hours old.
  write('{damaged');
  expect(releaseWindowHold(root, later(1))).toContain('unreadable');
  expect(releaseWindowHold(root, later(12))).toBeNull();
  write({ name: 'release-25' });
  expect(releaseWindowHold(root, later(1))).toContain('unreadable');
});

test('a window ends at its expires when that comes well before the 12-hour cap', () => {
  const root = testTempDir('release-window-');
  const file = join(root, 'release-window.json');
  const at = new Date('2026-12-22T20:00:00Z');
  writeFileSync(
    file,
    JSON.stringify({
      name: 'release-25',
      expires: new Date(at.getTime() + 2 * 3_600_000).toISOString(),
    }),
  );
  utimesSync(file, at, at);
  expect(releaseWindowHold(root, new Date(at.getTime() + 3_600_000))).toContain(
    'open until 2026-12-22T22:00',
  );
  expect(
    releaseWindowHold(root, new Date(at.getTime() + 3 * 3_600_000)),
  ).toBeNull();
});

test('a write time in the future never stretches the hold past 12 hours', () => {
  const root = testTempDir('release-window-');
  const file = join(root, 'release-window.json');
  const at = new Date('2026-12-22T20:00:00Z');
  const hour = 3_600_000;
  const far = new Date(at.getTime() + 100 * hour).toISOString();
  writeFileSync(file, JSON.stringify({ name: 'release-25', expires: far }));
  // An hour ahead is not clock skew: no hold.
  utimesSync(
    file,
    new Date(at.getTime() + hour),
    new Date(at.getTime() + hour),
  );
  expect(releaseWindowHold(root, at)).toBeNull();
  // Five minutes ahead counts from now, so it ends 12 hours from now.
  const skew = new Date(at.getTime() + 5 * 60_000);
  utimesSync(file, skew, skew);
  expect(releaseWindowHold(root, at)).toBe(
    'release window release-25 open until 2026-12-23T08:00:00.000Z',
  );
});

test('a window file that exists but cannot be read holds as a damaged one does', () => {
  const root = testTempDir('release-window-');
  const at = new Date();
  // A directory of that name: stat succeeds and the read fails.
  mkdirSync(join(root, 'release-window.json'));
  expect(releaseWindowHold(root, at)).toContain('unreadable');
  expect(
    releaseWindowHold(
      root,
      new Date(at.getTime() + RELEASE_WINDOW_MAX_MS + 60_000),
    ),
  ).toBeNull();
});

test('the safety net asks the window first and reads nothing from GitHub while it holds', () => {
  const root = testTempDir('release-window-');
  const at = new Date('2026-12-22T20:00:00Z');
  const freeze = vi.fn<() => boolean | null>(() => false);
  const runs = vi.fn<() => CIRun[] | null>(() => []);
  const hold = (releasePriority: boolean) =>
    safetyNetReleaseHold({ root, now: at, releasePriority, freeze, runs });
  // No window: a project without release priority holds nothing and reads nothing.
  expect(hold(false)).toBeNull();
  expect(freeze).not.toHaveBeenCalled();
  // With release priority the freeze and the runs decide.
  expect(hold(true)).toBeNull();
  expect(freeze).toHaveBeenCalledTimes(1);
  expect(runs).toHaveBeenCalledTimes(1);
  const file = join(root, 'release-window.json');
  writeFileSync(
    file,
    JSON.stringify({
      name: 'release-25',
      expires: new Date(at.getTime() + 3_600_000).toISOString(),
    }),
  );
  utimesSync(file, at, at);
  for (const releasePriority of [false, true])
    expect(hold(releasePriority)).toBe(
      'release window release-25 open until 2026-12-22T21:00:00.000Z',
    );
  expect(freeze).toHaveBeenCalledTimes(1);
  expect(runs).toHaveBeenCalledTimes(1);
});

test.each([
  ['a release tag', { head_branch: 'release-25-rc3' }, true],
  ['a release branch', { head_branch: 'release/25' }, true],
  ['the base branch', { head_branch: 'main' }, false],
  ['another branch', { head_branch: 'feature/release-notes' }, false],
  [
    'a short commit id',
    { head_branch: 'release/25', head_sha: 'abc123' },
    false,
  ],
  [
    'another workflow',
    { head_branch: 'release/25', path: '.github/workflows/other.yml' },
    false,
  ],
  [
    'another title',
    { head_branch: 'release/25', display_title: 'Release recheck' },
    false,
  ],
  ['a red run', { head_branch: 'release/25', conclusion: 'failure' }, false],
])(
  'greenReleaseRuns keeps a green Full CI dispatch on %s: %s',
  (_, fields, kept) => {
    const run: Runner = (_command, args) => {
      expect(args[1]).toBe(
        'repos/owner/repo/actions/workflows/ci.yml/runs?event=workflow_dispatch&status=success&per_page=100',
      );
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          workflow_runs: [
            {
              ...release,
              status: 'completed',
              conclusion: 'success',
              ...fields,
            },
          ],
        }),
      };
    };
    expect(greenReleaseRuns(run, project)!.length).toBe(kept ? 1 : 0);
  },
);

test('greenReleaseRuns is null when the runs cannot be read', () => {
  expect(
    greenReleaseRuns(() => ({ code: 1, stdout: '', stderr: 'x' }), project),
  ).toBeNull();
});

test('standingReleases keeps a covered release run at or after the newest other run, in history', () => {
  const at = (sha: string) => ({ head_sha: sha });
  const history = ['c', 'b', 'a'];
  const all = () => true;
  expect(standingReleases([at('c'), at('b')], history, ['b'], all)).toEqual([
    at('c'),
    at('b'),
  ]);
  expect(standingReleases([at('b')], history, ['c'], all)).toEqual([]);
  expect(standingReleases([at('z')], history, [], all)).toEqual([]);
  expect(standingReleases([at('c')], history, ['b'], () => false)).toEqual([]);
});
