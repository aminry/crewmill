import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  nightlyAdmission,
  nightlyPriorityLines,
} from '../nightly-admission.ts';
import { fixState, withHeavyRuns } from '../heavy-runs.ts';
import type { CIRun } from '../release-ci.ts';
import type { Runner } from '../runner.ts';

const project = {
  repo: 'owner/repo',
  base: 'main',
  workflow: 'ci.yml',
  pool: 'nightly',
};
const first = new Date('2026-12-16T03:05:00Z');
const release: CIRun = {
  id: 49807386455,
  path: '.github/workflows/ci.yml',
  event: 'workflow_dispatch',
  head_branch: 'main',
  head_sha: 'a'.repeat(40),
  display_title: 'Full CI',
  status: 'queued',
  conclusion: null,
  created_at: first.toISOString(),
  updated_at: first.toISOString(),
};
const nightly = {
  ...release,
  id: 49816315313,
  event: 'schedule',
  display_title: 'Nightly full CI',
};

function harness() {
  const root = testTempDir('nightly-admission-');
  const dispatches: CIRun[] = [];
  const schedules: CIRun[] = [];
  const now = new Date(first);
  const run = vi.fn<Runner>((_, args) => ({
    code: 0,
    stderr: '',
    stdout: args[1]?.includes('/git/ref/')
      ? release.head_sha
      : JSON.stringify({
          workflow_runs: args[1]?.includes('event=schedule')
            ? schedules
            : dispatches,
        }),
  }));
  const freeze = vi.fn<() => boolean | null>(() => false);
  const out = vi.fn();
  const tick = (fixes?: Parameters<typeof nightlyAdmission>[0]['fixes']) =>
    nightlyAdmission({ root, now, run, project, freeze, out, fixes });
  const commands = (kind: string) =>
    run.mock.calls.filter(([, args]) => args[0] === kind);
  return { root, dispatches, schedules, now, run, freeze, out, tick, commands };
}

test('a safety net after expiry covers a nightly even when its first tick is late', () => {
  const h = harness();
  const at = first.getTime();
  withHeavyRuns(
    h.root,
    (heavy) =>
      (heavy.record.fixHold = { reason: 'replay', until: at, pulls: [91] }),
  );
  withHeavyRuns(h.root, (heavy) => heavy.dispatched('safety-net', at));
  h.now.setUTCMinutes(50);
  h.tick(() => ({}));
  expect(h.commands('workflow')).toEqual([]);
});

test('a held night is recorded through restart, suppresses the missing alert and accepts one safety net', () => {
  const h = harness();
  const at = first.getTime();
  writeFileSync(
    join(h.root, 'nightly-admission.json'),
    JSON.stringify({ firstObserved: at - 48 * 3600000 }),
  );
  withHeavyRuns(
    h.root,
    (heavy) =>
      (heavy.record.fixHold = {
        reason: 'replay',
        pulls: [10, 11],
        until: at + 3600000,
      }),
  );
  h.tick(() => ({
    hold: { reason: 'replay', pulls: [10, 11], until: at + 3600000 },
  }));
  expect(h.commands('workflow')).toEqual([]);
  expect(
    nightlyPriorityLines(h.root, h.now, [
      'ACTION nightly-missing run:101 stale 2200',
    ]),
  ).toEqual([]);
  withHeavyRuns(h.root, (heavy) => {
    heavy.dispatched('safety-net', at + 60000);
  });
  h.now.setUTCMinutes(45);
  h.tick(() => ({}));
  expect(h.commands('workflow')).toEqual([]);
});

test('when the nightly sees the last landing first it sends one dispatch and holds back the safety net', () => {
  const h = harness();
  const at = first.getTime();
  h.tick(() => ({
    hold: { reason: 'replay', until: at + 3600000, pulls: [12] },
  }));
  h.now.setUTCMinutes(10);
  withHeavyRuns(h.root, (heavy) => {
    heavy.record.fixHold = {
      reason: 'replay',
      until: at + 3600000,
      pulls: [12],
      landed: true,
      released: true,
    };
  });
  h.tick(() => ({ due: true }));
  expect(h.commands('workflow')).toHaveLength(1);
  expect(
    withHeavyRuns(h.root, (heavy) => heavy.hold('safety-net', h.now.getTime())),
  ).toContain('nightly full CI');
  h.now.setUTCMinutes(55);
  h.tick(() => ({}));
  expect(h.commands('workflow')).toHaveLength(1);
});

test('an open release window defers the nightly, and it dispatches once the tool removes the window', async () => {
  const { rmSync, utimesSync } = await import('node:fs');
  const h = harness();
  const file = join(h.root, 'release-window.json');
  writeFileSync(
    file,
    JSON.stringify({
      name: 'release-25',
      branch: 'release/25',
      opened: first.toISOString(),
      expires: new Date(first.getTime() + 12 * 3_600_000).toISOString(),
    }),
  );
  utimesSync(file, first, first);
  h.tick();
  expect(h.out).toHaveBeenCalledWith(
    'Deferred the nightly: release window release-25 open until 2026-12-16T15:05:00.000Z.',
  );
  expect(h.commands('workflow')).toEqual([]);
  // The release tool refreshes the window: the same deferral, no new line.
  h.now.setUTCMinutes(20);
  writeFileSync(
    file,
    JSON.stringify({
      name: 'release-25',
      expires: new Date(h.now.getTime() + 12 * 3_600_000).toISOString(),
    }),
  );
  utimesSync(file, h.now, h.now);
  h.tick();
  expect(h.out).toHaveBeenCalledTimes(1);
  rmSync(file);
  h.now.setUTCHours(12);
  h.tick();
  expect(h.commands('workflow')).toHaveLength(1);
});

test('a release freeze defers the nightly and it dispatches on the same day after the freeze lifts', () => {
  const h = harness();
  h.freeze.mockReturnValue(true);
  h.tick();
  expect(h.out).toHaveBeenCalledWith(
    'Deferred the nightly: Mergify release freeze.',
  );
  expect(h.commands('workflow')).toEqual([]);
  h.freeze.mockReturnValue(false);
  h.now.setUTCHours(12);
  h.tick();
  h.tick();
  expect(h.commands('workflow')).toEqual([
    [
      'gh',
      [
        'workflow',
        'run',
        'ci.yml',
        '-R',
        'owner/repo',
        '--ref',
        'main',
        '-f',
        'nightly=true',
        '-f',
        'pool=nightly',
      ],
      { timeoutMs: 20_000 },
    ],
  ]);
});

test('preempts a queued nightly during the rollout and suppresses only its release cancellation', () => {
  const h = harness();
  h.dispatches.push(release);
  h.schedules.push(nightly);
  h.tick();
  expect(h.commands('workflow')).toEqual([]);
  expect(h.commands('run')).toHaveLength(1);
  const other = 'ACTION nightly-red run:101 failed 0';
  expect(
    nightlyPriorityLines(h.root, h.now, [
      `ACTION nightly-red run:${nightly.id} failed 0`,
      other,
    ]),
  ).toEqual([other]);

  h.dispatches[0] = { ...release, status: 'completed', conclusion: 'failure' };
  h.schedules[0] = { ...nightly, status: 'completed', conclusion: 'cancelled' };
  h.now.setUTCHours(9);
  h.tick();
  expect(h.commands('workflow')).toHaveLength(1);
});

test('credits a deferred nightly only when a successful release still tests current main', () => {
  const h = harness();
  h.dispatches.push(release);
  h.tick();
  h.now.setUTCHours(9);
  h.dispatches[0] = {
    ...release,
    status: 'completed',
    conclusion: 'success',
    updated_at: h.now.toISOString(),
  };
  h.tick();
  expect(h.out).toHaveBeenCalledWith(
    'Skipped the nightly: release run 49807386455 passed on the current base (release full CI run 49807386455).',
  );
  expect(h.commands('workflow')).toEqual([]);
  h.now.setTime(first.getTime() + 30 * 3_600_000);
  expect(nightlyPriorityLines(h.root, h.now, [])).toEqual([]);

  const stale = harness();
  stale.dispatches.push(release);
  stale.tick();
  stale.dispatches[0] = h.dispatches[0]!;
  stale.now.setUTCHours(10);
  stale.run
    .mockImplementationOnce(() => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify({ workflow_runs: stale.dispatches }),
    }))
    .mockImplementationOnce(() => ({
      code: 0,
      stderr: '',
      stdout: '{"workflow_runs":[]}',
    }))
    // The release branches' Full CI runs: none.
    .mockImplementationOnce(() => ({
      code: 0,
      stderr: '',
      stdout: '{"workflow_runs":[]}',
    }))
    .mockImplementationOnce(() => ({
      code: 0,
      stderr: '',
      stdout: 'b'.repeat(40),
    }));
  stale.tick();
  expect(stale.commands('workflow')).toHaveLength(1);
});

test('reports a 30-hour gap even if a nightly failed or release priority is still active', () => {
  const h = harness();
  h.schedules.push({ ...nightly, status: 'completed', conclusion: 'failure' });
  h.tick();
  h.freeze.mockReturnValue(true);
  h.now.setTime(first.getTime() + 30 * 3_600_000 - 1);
  h.tick();
  expect(nightlyPriorityLines(h.root, h.now, [])).toEqual([]);
  h.now.setTime(first.getTime() + 30 * 3_600_000);
  expect(nightlyPriorityLines(h.root, h.now, [])).toEqual([
    'INCIDENT nightly-overdue workflow:ci stale 1800 no passing nightly or recorded release substitute in 30 hours',
  ]);
  h.schedules[0] = {
    ...nightly,
    status: 'completed',
    conclusion: 'success',
    updated_at: h.now.toISOString(),
  };
  h.tick();
  expect(nightlyPriorityLines(h.root, h.now, [])).toEqual([]);
});

test.each([
  ['missing', undefined],
  ['malformed JSON', '{'],
  ['missing timestamps', '{}'],
  ['non-numeric time', '{"firstObserved":"yesterday"}'],
  ['non-finite time', '{"latestPassed":1e999}'],
  ['future time', JSON.stringify({ latestPassed: first.getTime() + 1 })],
  [
    'bad cancellation ID',
    JSON.stringify({ firstObserved: first.getTime(), cancelled: [0] }),
  ],
  [
    'future release substitute',
    JSON.stringify({
      firstObserved: first.getTime(),
      skipped: {
        day: first.getTime(),
        at: first.getTime() + 1,
        releaseId: release.id,
        reason: 'Mergify release freeze',
      },
    }),
  ],
])('keeps legacy alarms when the nightly record is %s', (_, contents) => {
  const root = testTempDir('nightly-admission-fallback-');
  if (contents !== undefined)
    writeFileSync(join(root, 'nightly-admission.json'), contents);
  const alerts = [
    'ACTION nightly-missing run:101 stale 2200',
    'ACTION nightly-unreadable workflow:ci stale 2200',
    'ACTION nightly-red run:101 failed 0',
  ];
  expect(nightlyPriorityLines(root, first, alerts)).toEqual(alerts);
});

test('an active main CI safety net defers the nightly, which dispatches once the safety net finishes', () => {
  const h = harness();
  const safety: CIRun = {
    ...release,
    id: 49807386460,
    display_title: 'Main CI safety net',
    status: 'in_progress',
  };
  h.dispatches.push(safety);
  h.tick();
  expect(h.out).toHaveBeenCalledWith(
    `Deferred the nightly: main CI safety net run ${safety.id} is active.`,
  );
  expect(h.commands('workflow')).toEqual([]);
  h.dispatches[0] = { ...safety, status: 'completed', conclusion: 'success' };
  h.now.setUTCHours(6);
  h.tick();
  expect(h.commands('workflow')).toHaveLength(1);
});

test('an active release run on a release branch defers the nightly', () => {
  const h = harness();
  const branch: CIRun = {
    ...release,
    id: 10738729309,
    head_branch: 'release-24-rc1',
    status: 'in_progress',
  };
  h.dispatches.push(branch);
  h.tick();
  expect(h.out).toHaveBeenCalledWith(
    `Deferred the nightly: release full CI run ${branch.id}.`,
  );
  expect(h.commands('workflow')).toEqual([]);
  h.dispatches[0] = { ...branch, status: 'completed', conclusion: 'success' };
  h.now.setUTCHours(6);
  h.tick();
  expect(h.commands('workflow')).toHaveLength(1);
});

test('a safety net the other job dispatched or is waiting to dispatch keeps the nightly back', () => {
  const h = harness();
  // GitHub lists nothing yet: only the shared record has the safety net.
  withHeavyRuns(h.root, (heavy) =>
    heavy.dispatched('safety-net', h.now.getTime() - 60_000),
  );
  h.tick();
  expect(h.out).toHaveBeenCalledWith(
    `Deferred the nightly: main CI safety net was dispatched at ${new Date(h.now.getTime() - 60_000).toISOString()}.`,
  );
  expect(h.commands('workflow')).toEqual([]);

  // Once that has passed, a due safety net waiting on a hold goes first.
  h.now.setUTCHours(5);
  withHeavyRuns(h.root, (heavy) =>
    heavy.waiting('safety-net', h.now.getTime()),
  );
  h.tick();
  expect(h.out).toHaveBeenCalledWith(
    'Deferred the nightly: a due main CI safety net waits to go first.',
  );
  expect(h.commands('workflow')).toEqual([]);

  // With neither, it dispatches, and records that it did.
  h.now.setUTCHours(6);
  h.tick();
  expect(h.commands('workflow')).toHaveLength(1);
  withHeavyRuns(h.root, (heavy) =>
    expect(heavy.hold('safety-net', h.now.getTime() + 60_000)).toContain(
      'nightly full CI was dispatched at',
    ),
  );
});

test("once today's nightly runs, a later safety net neither defers it again nor reads the release branches", () => {
  const h = harness();
  h.schedules.push({ ...nightly, status: 'in_progress' });
  h.dispatches.push({
    ...release,
    id: 49807386461,
    display_title: 'Main CI safety net',
    status: 'in_progress',
  });
  h.tick();
  expect(h.out).not.toHaveBeenCalledWith(
    expect.stringContaining('Deferred the nightly'),
  );
  const reads = h.run.mock.calls.filter(([, args]) =>
    String(args[1]).includes('/runs?'),
  );
  expect(reads.every(([, args]) => String(args[1]).includes('branch='))).toBe(
    true,
  );
  expect(h.commands('workflow')).toEqual([]);
});

test('a lead can name pulls during the red pause', () => {
  const h = harness();
  h.tick(() => ({ pause: first.getTime() + 30 * 60_000 }));
  expect(h.commands('workflow')).toEqual([]);
  h.now.setUTCMinutes(10);
  withHeavyRuns(h.root, (h) => {
    h.record.fixHold = {
      reason: 'replay',
      pulls: [91],
      until: first.getTime() + 3600000,
    };
  });
  h.tick(() => ({
    hold: { reason: 'replay', pulls: [91], until: first.getTime() + 3600000 },
  }));
  expect(h.commands('workflow')).toEqual([]);
  h.now.setUTCMinutes(40);
  h.tick(() => ({
    hold: { reason: 'replay', pulls: [91], until: first.getTime() + 3600000 },
  }));
  expect(h.commands('workflow')).toEqual([]);
});

test('the pause expires at thirty minutes and the regular nightly is dispatched', () => {
  const h = harness();
  h.tick(() => ({ pause: first.getTime() + 30 * 60_000 }));
  expect(h.commands('workflow')).toEqual([]);
  h.now.setUTCMinutes(35);
  h.tick(() => ({}));
  expect(h.commands('workflow')).toHaveLength(1);
});
test('a refusal after a hold retries in 30 minutes and no longer suppresses overdue', () => {
  const h = harness();
  const at = first.getTime();
  writeFileSync(
    join(h.root, 'nightly-admission.json'),
    JSON.stringify({ firstObserved: at - 48 * 3600000 }),
  );
  const hold = { reason: 'replay', pulls: [10], until: at + 60000 };
  withHeavyRuns(h.root, (heavy) => (heavy.record.fixHold = hold));
  h.tick(() => ({ hold }));
  const read = h.run.getMockImplementation()!;
  h.run.mockImplementation((cmd, args, opts) =>
    args[0] === 'workflow'
      ? { code: 1, stdout: '', stderr: 'refused' }
      : read(cmd, args, opts),
  );
  const released = () => ({ due: Boolean(fixState(h.root).fixHold) });
  h.now.setUTCMinutes(10);
  h.tick(released);
  expect(h.commands('workflow')).toHaveLength(1);
  expect(fixState(h.root).fixHold).toEqual(hold);
  expect(nightlyPriorityLines(h.root, h.now, [])[0]).toContain(
    'nightly-overdue',
  );
  h.now.setUTCMinutes(39);
  h.tick(released);
  expect(h.commands('workflow')).toHaveLength(1);
  h.now.setUTCMinutes(40);
  h.run.mockImplementation(read);
  h.tick(released);
  expect(h.commands('workflow')).toHaveLength(2);
  expect(fixState(h.root).fixHold).toBeUndefined();
});

test('a queued nightly after a hold still yields to a release freeze', () => {
  const h = harness();
  h.tick(() => ({
    hold: { reason: 'replay', until: first.getTime() + 3600000, pulls: [10] },
  }));
  h.now.setUTCMinutes(10);
  h.tick(() => ({ due: true }));
  expect(h.commands('workflow')).toHaveLength(1);
  h.schedules.push({
    ...nightly,
    status: 'queued',
    created_at: h.now.toISOString(),
  });
  h.freeze.mockReturnValue(true);
  h.tick(() => ({}));
  expect(h.commands('run')).toHaveLength(1);
  expect(h.commands('workflow')).toHaveLength(1);
});
test('a held night counts across 03:00 and the following nightly start window', () => {
  const h = harness();
  writeFileSync(
    join(h.root, 'nightly-admission.json'),
    JSON.stringify({ firstObserved: first.getTime() - 48 * 3600000 }),
  );
  h.tick(() => ({
    hold: { reason: 'replay', until: first.getTime() + 3600000, pulls: [10] },
  }));
  for (const minute of [1434, 1435, 1440]) {
    expect(
      nightlyPriorityLines(
        h.root,
        new Date(first.getTime() + minute * 60000),
        [],
      ),
    ).toEqual([]);
  }
  h.now.setTime(first.getTime() + 24 * 3600000);
  h.tick(() => ({}));
  expect(h.commands('workflow')).toHaveLength(1);
  expect(nightlyPriorityLines(h.root, h.now, [])).toEqual([]);
  h.schedules.push({
    ...nightly,
    created_at: h.now.toISOString(),
    status: 'in_progress',
  });
  h.now.setUTCMinutes(20);
  h.tick(() => ({}));
  expect(nightlyPriorityLines(h.root, h.now, [])).toEqual([]);
  expect(
    nightlyPriorityLines(
      h.root,
      new Date(first.getTime() + 30 * 3600000),
      [],
    )[0],
  ).toContain('nightly-overdue');
});
