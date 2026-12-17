import { exposeGit } from './project-fixture.ts';
// Standing roles can be stopped by the operator. Builder slots use the cap.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { testTempDir } from '../../testing/temp-dir.ts';
import { legacyStops } from '../seat-migration.ts';
import {
  readStoppedRoles,
  saveSeatState,
  type SeatDecision,
} from '../seat-state.ts';
import { ROLE_LABEL } from '../send.ts';
import { appendLines, factoryPaths } from '../log.ts';

const A = 'fff52a89-6e47-4ec5-84a6-0c1716ce985e';
const B = 'bbbc9939-8378-48d0-aa68-3bf8af7d3ceb';
const brief = (...notes: string[]) =>
  [
    '## Roster',
    '| Role | Agent ID | Model |',
    '| --- | --- | --- |',
    '| Lead | 9cf01db2-b5de-49f5-8044-3d6fb5e0b665 | Claude |',
    `| Backend A | ${A} | Claude |`,
    `| Backend B | ${B} | Claude |`,
    `| G5 reviewer | ${A} | Claude |`,
    '',
    ...notes,
    '',
  ].join('\n');
const AT = '2026-12-10T12:00:00.000Z';
const stopped = (...notes: string[]) =>
  legacyStops(brief(...notes), AT)
    .map(({ role }) => ROLE_LABEL[role])
    .sort();

test('imports only a standing stop for the matching roster session', () => {
  expect(
    stopped('- Stopped: Backend A `fff52a89`, G5 reviewer `fff52a89`.'),
  ).toEqual(['reviewer']);
  expect(
    stopped(`- Stopped: Backend A \`${A}\`, Backend B \`bbbc9939\`.`),
  ).toEqual([]);
  expect(stopped('- Stopped: Design `39966190`.')).toEqual([]);
  // A standing role without a roster row has only the line to go by.
  expect(stopped('- Stopped: G6 security reviewer `39966190`.')).toEqual([
    'security',
  ]);
});

test('prose, another line or an older standing session stops nobody', () => {
  expect(stopped('- Stopped: nobody; G5 reviewer carries on.')).toEqual([]);
  expect(stopped('- G5 reviewer `fff52a89` is stopped for a moment.')).toEqual(
    [],
  );
  expect(stopped('Stopped: G5 reviewer `fff52a89` at 12:00Z.')).toEqual([]);
  expect(stopped('- Stopped: G5 reviewer `0000aaaa` at 12:00Z.')).toEqual([]);
  expect(stopped('- Stopped: Alpha Backend A2 `fff52a89`.')).toEqual([]);
  expect(stopped()).toEqual([]);
});

test('the watch leaves out a stopped role and keeps the others', () => {
  const home = testTempDir('shop-stopped-');
  const hourAgo = `${new Date(Date.now() - 3_600_000).toISOString().slice(0, 19)}Z`;
  const until = `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)}Z`;
  const set = (subject: string, state: string, fields: object, by?: string) =>
    JSON.stringify({
      v: 1,
      ts: hourAgo,
      by: by ?? 'collector:test',
      op: 'set',
      subject,
      state,
      fields,
    });
  appendLines(factoryPaths({ FACTORY_HOME: home }), [
    set('agent:backend-a', 'gone', { status: 'closed', heartbeats: 1 }),
    set('agent:backend-b', 'gone', { status: 'closed', heartbeats: 1 }),
    set('agent:platform', 'gone', { status: 'closed' }),
    set('agent:g5', 'gone', { status: 'closed', heartbeats: 1 }),
    set(
      'agent:g5',
      'gone',
      { gate_ready: 'aaaaaaaa', recycle_due: 'tokens', context_k: 300 },
      'collector:recycle',
    ),
    set('issue:900', 'open', { task_role: 'backend' }),
    set('issue:901', 'open', { task_role: 'backend' }),
    set(
      'issue:902',
      'open',
      { claimed_by: 'platform:01234567', claim_until: until },
      'platform:01234567',
    ),
    // A pending heartbeat still alerts. A claim alone does not alert for a builder.
    set(
      'issue:900',
      'open',
      { claimed_by: 'backend-a:fff52a89', claim_until: until },
      'backend-a:fff52a89',
    ),
    set(
      'issue:901',
      'open',
      { claimed_by: 'backend-b:bbbc9939', claim_until: until },
      'backend-b:bbbc9939',
    ),
  ]);
  const watch = (...decisions: SeatDecision[]) => {
    const file = join(testTempDir('shop-brief-'), 'team-brief.md');
    writeFileSync(file, 'The roster moved. Run crewmill roster.\n');
    saveSeatState(home, decisions);
    return String(
      execFileSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          fileURLToPath(new URL('../factory.ts', import.meta.url)),
          'watch',
        ],
        {
          env: {
            PATH: exposeGit(testTempDir('shop-watch-tools-')),
            HOME: home,
            FACTORY_HOME: home,
            FACTORY_PRODUCT_DIR: process.env.FACTORY_PRODUCT_DIR!,
            FACTORY_TEAM_BRIEF: file,
            FACTORY_MERGE_DIR: testTempDir('shop-queue-'),
            FACTORY_SCRATCH: testTempDir('shop-scratch-'),
          },
        },
      ),
    ).split('\n');
  };
  const closed = (lines: string[]) =>
    lines
      .filter((one) => one.includes('agent-closed'))
      .map((one) => one.split(' ')[2]);
  const all = watch();
  expect(closed(all)).toEqual([
    'agent:backend-a',
    'agent:backend-b',
    'agent:g5',
  ]);
  expect(all.join('\n')).toContain('gate-recycle-ready agent:g5');
  expect(all.join('\n')).toContain('recycle-due agent:g5');
  // An idle builder beside backlog is the task runner's, never a line.
  expect(all.filter((one) => one.includes('builder-starved'))).toEqual([]);
  const stop: SeatDecision = {
    role: 'backendA',
    action: 'stop',
    at: AT,
    reason: 'operator paused',
  };
  const withBothPaused = watch(stop, { ...stop, role: 'qualityReviewer' });
  expect(closed(watch(stop))).toEqual(closed(all));
  expect(closed(withBothPaused)).toEqual([
    'agent:backend-a',
    'agent:backend-b',
  ]);
  expect(withBothPaused.join('\n')).not.toContain(
    'gate-recycle-ready agent:g5',
  );
  expect(withBothPaused.join('\n')).not.toContain('recycle-due agent:g5');
  expect(closed(watch(stop, { ...stop, action: 'start' }))).toEqual(
    closed(all),
  );
}, 60_000);

test('legacy stop text is never consulted without an explicit import', () => {
  const root = testTempDir('shop-brief-');
  writeFileSync(
    join(root, 'team-brief.md'),
    brief('- Stopped: Backend A `fff52a89`.'),
  );
  saveSeatState(root, []);
  expect([...readStoppedRoles(root)]).toEqual([]);
});
