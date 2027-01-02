import fs from 'node:fs';
import { writeFileSync } from 'node:fs';
import { testTempDir } from '../../testing/temp-dir.ts';

import { expect, test, vi, afterEach } from 'vitest';

import { factoryPaths } from '../log.ts';
import { PRODUCT } from '../project.ts';
import { BUILDERS } from '../builders.ts';
import { readTaskCosts, taskCostsPath } from '../task-runner.ts';
import type { TaskStore } from '../task-store/index.ts';
import { normalizeDependencies, workItemChecks } from '../work-item-repairs.ts';
import { current, record } from '../state.ts';

afterEach(() => vi.clearAllMocks());
function fixture(fields: Record<string, unknown>, body = 'Depends on: #8') {
  const paths = factoryPaths({
    FACTORY_HOME: testTempDir('doctor-items-'),
  });
  const set = (values: Record<string, unknown>) =>
    record(paths, () => ({
      by: 'collector:desk-issues',
      op: 'set',
      subject: 'issue:9',
      fields: values,
    }));
  record(paths, () => ({
    by: 'collector:backlog',
    op: 'set',
    state: 'open',
    subject: 'issue:9',
    fields: {
      backlog: true,
      ...Object.fromEntries(
        Object.entries(fields).filter(([name]) => !name.startsWith('desk_')),
      ),
    },
  }));
  if (fields.desk_handoff || fields.desk_label_owned) set(fields);
  const state = current(paths);
  const task = {
    id: '9',
    title: 'Work',
    state: 'open',
    body,
    labels: ['blocked', PRODUCT.labels.task],
    commentCount: 0,
  };
  const inspect = vi.fn((id: string) => ({
    id,
    archived: true,
    cwd: '/scratch',
    createdAt: '2026-12-10T08:30:00.000000Z',
  }));
  const update = vi.fn();
  const store = {
    get: (id: string) =>
      id === '9' ? task : { state: 'closed', stateReason: 'completed' },
    blockers: () => ({ ids: [], completed: new Map() }),
    update,
  } as unknown as TaskStore;
  return {
    state,
    paths,
    store,
    set,
    inspect,
    task,
    update,
    checks: () => workItemChecks(paths, store, () => store, inspect),
  };
}
test.each([
  'First part landed in PR #8, waiting for rollout',
  'Blocked on tracker #7',
  'Waiting for release PRs #5 and #6',
  'waiting on issue:8',
  'waiting on issue:9',
  'owner decision on #8',
])('keep the handoff without proposing a repair: %s', (reason) => {
  const { checks, paths } = fixture({ desk_handoff: reason });
  expect(checks()).toEqual([]);
  expect(current(paths).subjects['issue:9']?.fields.desk_handoff).toBe(reason);
});
test('normalize unread lists and refuse a concurrent edit', async () => {
  const { checks, task, update } = fixture(
    { depends_on_unread: ['- Depends on: #8 #7'] },
    'Title\r\n- Depends on: #8 #7',
  );
  const repair = checks()[0]!.repair!;
  expect(update).not.toHaveBeenCalled();
  await repair.apply();
  expect(update).toHaveBeenCalledWith('9', {
    body: 'Title\r\nDepends on: #8, #7',
  });
  task.body = 'changed';
  await expect(repair.apply()).rejects.toThrow('issue changed');
});
test('lift the block only after completed prerequisites', async () => {
  const { checks, update } = fixture({ blocked_label: true });
  await checks()[0]!.repair!.apply();
  expect(update).toHaveBeenCalledWith('9', { removeLabels: ['blocked'] });
});
test('register an archived owner for the runner once', async () => {
  const { checks, paths, inspect } = fixture({});
  const root = paths.root;
  const owner = '12345678-1234-1234-1234-123456789012';
  const slot = BUILDERS[0]!;
  const pull = (fields: Record<string, unknown>) =>
    record(paths, () => ({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:4',
      state: 'draft',
      fields: { owner, owner_role: slot, closes: [9], ...fields },
    }));
  pull({ foreign_head: true });
  writeFileSync(
    taskCostsPath(root),
    JSON.stringify({
      finished: {
        [owner]: {
          slot,
          issue: '9',
          provider: null,
          model: null,
          cost: null,
          at: new Date().toISOString(),
        },
      },
      told: {},
    }),
  );
  expect(checks()).toEqual([]);
  pull({ foreign_head: false });
  expect(checks()).toHaveLength(1);
  inspect.mockReturnValueOnce({
    id: owner,
    archived: false,
    cwd: '/scratch',
    createdAt: new Date().toISOString(),
  });
  expect(checks()).toEqual([]);
  const stale = checks()[0]!.repair!;
  pull({ closes: [8] });
  await expect(stale.apply()).rejects.toThrow('recovery target changed');
  pull({ closes: [9] });
  const repair = checks()[0]!.repair!;
  expect(readTaskCosts(root).hardStops).toBeUndefined();
  const move = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
    throw new Error('rename failed');
  });
  try {
    await expect(repair.apply()).rejects.toThrow('rename failed');
    expect(
      fs.readdirSync(root).filter((name) => name.includes('.doctor.')),
    ).toEqual([]);
    expect(readTaskCosts(root).hardStops).toBeUndefined();
  } finally {
    move.mockRestore();
  }
  await repair.apply();
  expect(readTaskCosts(root).hardStops?.[owner]).toMatchObject({
    pull: 'pr:4',
    kind: 'left',
    issue: '9',
    slot,
  });
  expect(checks()).toEqual([]);
  expect(readTaskCosts(root).hardStops?.[owner]?.startedAt).toBe(
    '2026-12-10T08:30:00.000000Z',
  );
});

test('numbered lines preserve unknown syntax and refuse a closed issue', async () => {
  expect(normalizeDependencies('1. Depends on: issue #8 #7')).toBe(
    'Depends on: #8, #7',
  );
  expect(normalizeDependencies('Depends on: #8 or #7')).toBe(
    'Depends on: #8 or #7',
  );
  const { checks, task } = fixture(
    { depends_on_unread: ['Depends on: 8'] },
    'Depends on: 8',
  );
  const repair = checks()[0]!.repair!;
  task.state = 'closed';
  await expect(repair.apply()).rejects.toThrow('issue changed');
});
test('protect desk and plan records', async () => {
  for (const fields of [
    { desk_handoff: 'decision pending' },
    { desk_label_owned: true },
    { plan_id: 'P1' },
    { backlog: false },
  ]) {
    expect(fixture({ blocked_label: true, ...fields }).checks()).toEqual([]);
  }
  const target = fixture({ blocked_label: true });
  const repair = target.checks()[0]!.repair!;
  target.set({ desk_handoff: 'decision pending' });
  await expect(repair.apply()).rejects.toThrow('block changed');
  expect(target.update).not.toHaveBeenCalled();
});
test('failed reads are findings and never clear a block', () => {
  const { store, checks } = fixture({ blocked_label: true });
  store.blockers = () => {
    throw new Error('pagination failed');
  };
  expect(checks()[0]?.error).toContain('pagination failed');
  store.get = () => undefined;
  expect(checks()[0]?.error).toContain('cannot read');
});

test('open, cancelled, unknown and held dependencies retain the block', () => {
  for (const reason of ['open', 'not_planned']) {
    const { checks, store, task } = fixture({ blocked_label: true });
    store.get = (id) =>
      id === '9'
        ? (task as never)
        : ({
            state: reason === 'open' ? 'open' : 'closed',
            stateReason: reason,
          } as never);
    expect(checks()).toEqual([]);
  }
  const blocked = fixture({ blocked_label: true });
  blocked.store.blockers = () => ({
    ids: ['7'],
    completed: new Map([['7', false]]),
  });
  expect(blocked.checks()).toEqual([]);
  const unread = fixture(
    { blocked_label: true },
    'Depends on: #8\nDepends on: someday',
  );
  expect(unread.checks()).toEqual([]);
  const unreadTable = fixture(
    { blocked_label: true },
    'Depends on: #8\n| Depends on | someday |',
  );
  expect(unreadTable.checks()).toEqual([]);
  const openTable = fixture(
    { blocked_label: true },
    'Depends on: #8\n| Depends on | #10 |',
  );
  openTable.store.get = (id) =>
    id === '9'
      ? (openTable.task as never)
      : id === '10'
        ? ({ state: 'open', stateReason: null } as never)
        : ({ state: 'closed', stateReason: 'completed' } as never);
  expect(openTable.checks()).toEqual([]);
  const planDepTable = fixture(
    { blocked_label: true },
    '| Depends on | 0-INF-03, #8 |',
  );
  expect(planDepTable.checks()).toEqual([]);
  const doneTable = fixture({ blocked_label: true }, '| Depends on | #8 |');
  expect(doneTable.checks().map((c) => c.name)).toEqual([
    'issue:9 completed dependencies',
  ]);
  const held = fixture({ blocked_label: true });
  held.task.commentCount = 1;
  held.store.comments = () => [
    {
      id: 2,
      body: '### Handoff to the lead',
      isOwner: true,
      createdAt: new Date().toISOString(),
    } as never,
  ];
  expect(held.checks()).toEqual([]);
});
test('corrupt recovery data does not suppress dependency repairs', () => {
  const { paths, checks } = fixture({ blocked_label: true });
  writeFileSync(taskCostsPath(paths.root), '{');
  expect(checks().map((c) => c.name)).toEqual([
    'task costs',
    'issue:9 completed dependencies',
  ]);
});

test('an unanswered decision stops label removal', () => {
  const { paths, checks } = fixture({ blocked_label: true });
  const result = record(paths, () => ({
    by: 'lead:a1b2c3d4',
    op: 'ask',
    subject: 'ask:decision',
    links: ['issue:9'],
    fields: {
      for: 'owner',
      question: 'Ship?',
      answer_kind: 'choice',
      options: [
        { id: '1', label: 'Yes' },
        { id: '2', label: 'No' },
      ],
    },
  }));
  expect(result.written).toBe(true);
  expect(checks()).toEqual([]);
});
