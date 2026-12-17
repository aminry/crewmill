import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import {
  nightlyAdmission,
  nightlyPriorityLines,
} from '../nightly-admission.ts';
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
  const tick = () => nightlyAdmission({ root, now, run, project, freeze, out });
  const commands = (kind: string) =>
    run.mock.calls.filter(([, args]) => args[0] === kind);
  return { root, dispatches, schedules, now, run, freeze, out, tick, commands };
}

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
