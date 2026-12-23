import { expect, test } from 'vitest';
import {
  APPROVED_WAITING_MIN,
  approvedWaitingLines,
  conditionText,
  queuedWaitingLines,
} from '../approved-waiting.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testTempDir } from '../../testing/temp-dir.ts';
import type { FactoryState, SubjectState } from '../fold.ts';
import { deadQueueChecks, deadQueueSince } from '../queue-blockers.ts';
import { COLLECTOR_FIELDS } from '../schema.ts';

const HEAD = 'a'.repeat(40);
const T0 = Date.parse('2026-12-22T18:00:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000);
const run = (name: string, status: string, conclusion?: string, id = 1) => ({
  name,
  app: 'github-actions',
  databaseId: id,
  status,
  conclusion,
});

test('a required queue check that ended without success, or never ran with nothing running, is dead', () => {
  const green = [
    run('Draft checks', 'COMPLETED', 'SUCCESS', 1),
    run('Draft criterion coverage', 'COMPLETED', 'SUCCESS', 2),
  ];
  expect(
    deadQueueChecks('MERGEABLE', [
      ...green,
      run('Pre-queue checks', 'COMPLETED', 'CANCELLED', 3),
    ]),
  ).toEqual(['Pre-queue checks: cancelled']);
  // The latest run decides.
  expect(
    deadQueueChecks('MERGEABLE', [
      ...green,
      run('Pre-queue checks', 'COMPLETED', 'SKIPPED', 3),
      run('Pre-queue checks', 'COMPLETED', 'SUCCESS', 4),
    ]),
  ).toEqual([]);
  expect(deadQueueChecks('MERGEABLE', green)).toEqual([
    'Pre-queue checks: missing',
  ]);
  // Still running: not dead yet, missing or not.
  expect(
    deadQueueChecks('MERGEABLE', [
      ...green,
      run('Pre-queue checks', 'IN_PROGRESS', undefined, 3),
    ]),
  ).toEqual([]);
  expect(
    deadQueueChecks('MERGEABLE', [
      run('Draft checks', 'IN_PROGRESS', undefined, 1),
    ]),
  ).toEqual([]);
  // A conflict runs no checks: its own notice covers it.
  expect(deadQueueChecks('CONFLICTING', green)).toEqual([]);
});

const pull = (fields: Record<string, unknown>, state = 'ready') =>
  ({
    kind: 'pr',
    id: '9827',
    state,
    since: at(0).toISOString(),
    sha: HEAD,
    fields: {
      draft: false,
      labels: [],
      queueDeadChecks: ['Pre-queue checks: cancelled'],
      ...fields,
    },
  }) as unknown as SubjectState;
const stateOf = (subject: SubjectState) =>
  ({ subjects: { 'pr:9827': subject } }) as unknown as FactoryState;

test('a queue request waiting on a dead check for 20 minutes is one approved-waiting line naming the condition', () => {
  const requested = (number: number, head: string) =>
    number === 9827 && head === HEAD ? T0 : undefined;
  const lines = (subject: SubjectState, minutes: number, asked = requested) =>
    approvedWaitingLines(stateOf(subject), at(minutes), asked);
  expect(lines(pull({}), APPROVED_WAITING_MIN - 1)).toEqual([]);
  expect(lines(pull({}), APPROVED_WAITING_MIN)).toEqual([
    `ACTION approved-waiting pr:9827 ${HEAD}:Pre-queue_checks=cancelled 20`,
  ]);
  expect(conditionText('Pre-queue_checks=cancelled')).toBe(
    'check-success=Pre-queue checks (cancelled)',
  );
  // Not asked and not labelled: nothing. Labelled queued: since its state.
  expect(lines(pull({}), 60, () => undefined)).toEqual([]);
  expect(lines(pull({ labels: ['queued'] }), 60, () => undefined)).toHaveLength(
    1,
  );
  // Nothing dead, a draft, a queue draft member or a closed one: nothing.
  for (const subject of [
    pull({ queueDeadChecks: [] }),
    pull({ queueDeadChecks: null }),
    pull({ draft: true }),
    pull({ train: 'q12' }),
    pull({}, 'closed'),
  ])
    expect(lines(subject, 60)).toEqual([]);
});

test('a status context is no running check, so a required check that never ran is still missing', () => {
  const green = [
    run('Draft checks', 'COMPLETED', 'SUCCESS', 1),
    run('Draft criterion coverage', 'COMPLETED', 'SUCCESS', 2),
    // A StatusContext item: no status, no app.
    { name: 'netlify/deploy', conclusion: 'SUCCESS' },
  ];
  expect(deadQueueChecks('MERGEABLE', green)).toEqual([
    'Pre-queue checks: missing',
  ]);
});

test('a dead check is timed from when it died: a request made hours earlier gives a check that dies now its 20 minutes', () => {
  const died = at(120);
  const runs = [
    {
      ...run('Draft checks', 'COMPLETED', 'SUCCESS', 1),
      completedAt: at(10).toISOString(),
    },
    {
      ...run('Draft criterion coverage', 'COMPLETED', 'SUCCESS', 2),
      completedAt: at(11).toISOString(),
    },
    {
      ...run('Pre-queue checks', 'COMPLETED', 'CANCELLED', 3),
      completedAt: died.toISOString(),
    },
  ];
  expect(deadQueueSince('MERGEABLE', runs)).toBe(died.toISOString());
  // Missing: the latest completion on the head.
  expect(deadQueueSince('MERGEABLE', runs.slice(0, 2))).toBe(
    at(11).toISOString(),
  );
  const requested = () => T0;
  const subject = pull({ queueDeadSince: died.toISOString() });
  expect(approvedWaitingLines(stateOf(subject), at(125), requested)).toEqual(
    [],
  );
  expect(approvedWaitingLines(stateOf(subject), at(140), requested)).toEqual([
    `ACTION approved-waiting pr:9827 ${HEAD}:Pre-queue_checks=cancelled 20`,
  ]);
});

test('a pull request Mergify dequeued is not waiting in Mergify', () => {
  const requested = () => T0;
  expect(
    approvedWaitingLines(
      stateOf(pull({ labels: ['dequeued'] })),
      at(60),
      requested,
    ),
  ).toEqual([]);
  // Back in the queue: labelled queued again.
  expect(
    approvedWaitingLines(
      stateOf(pull({ labels: ['dequeued', 'queued'] })),
      at(60),
      requested,
    ),
  ).toHaveLength(1);
});

test('a check name holding ": " keeps its state, and a long set of conditions fits the watch line', () => {
  const requested = () => T0;
  const named = pull({ queueDeadChecks: ['Build: web: cancelled'] });
  expect(approvedWaitingLines(stateOf(named), at(60), requested)).toEqual([
    `ACTION approved-waiting pr:9827 ${HEAD}:Build_web=cancelled 60`,
  ]);
  const many = pull({
    queueDeadChecks: Array.from(
      { length: 30 },
      (_, i) =>
        `A long required check name ${String(i).padStart(2, '0')}: missing`,
    ),
  });
  const [line] = approvedWaitingLines(stateOf(many), at(60), requested);
  const conditions = /:([^ ]+) 60$/.exec(line!)![1]!;
  expect(conditions.length).toBeLessThanOrEqual(300);
  expect(conditions).toMatch(/,more=\d+$/);
  expect(conditionText(conditions)).toMatch(/, \d+ more$/);
});

test("the watch's lines read the factory's own queue request record", () => {
  const root = testTempDir('approved-waiting-');
  expect(queuedWaitingLines(root, stateOf(pull({})), at(30))).toEqual([]);
  writeFileSync(
    join(root, 'queue-requested.json'),
    JSON.stringify({ '9827': { head: HEAD, at: T0 } }),
  );
  expect(queuedWaitingLines(root, stateOf(pull({})), at(30))).toEqual([
    `ACTION approved-waiting pr:9827 ${HEAD}:Pre-queue_checks=cancelled 30`,
  ]);
});

test('only a collector writes the dead checks and when they died', () => {
  expect(COLLECTOR_FIELDS.has('queueDeadChecks')).toBe(true);
  expect(COLLECTOR_FIELDS.has('queueDeadSince')).toBe(true);
});
