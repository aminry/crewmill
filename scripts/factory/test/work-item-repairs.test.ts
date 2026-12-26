import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi, afterEach } from 'vitest';
import { emptyState } from '../fold.ts';
import { subject } from './status-fixture.ts';
import { factoryPaths } from '../log.ts';
import { BUILDERS } from '../builders.ts';
import { readTaskCosts, taskCostsPath } from '../task-runner.ts';
import type { TaskStore } from '../task-store/index.ts';
import { workItemChecks } from '../work-item-repairs.ts';
import { current, record } from '../state.ts';

vi.mock('../state.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../state.ts')>()),
  current: vi.fn(),
  record: vi.fn(),
}));
const root = mkdtempSync(join(tmpdir(), 'work-items-'));
const paths = factoryPaths({ FACTORY_HOME: root });
afterEach(() => vi.clearAllMocks());
function fixture(fields: Record<string, unknown>, body = 'Depends on: #8') {
  const state = emptyState();
  state.subjects = Object.fromEntries([subject('issue:9', 'open', {}, fields)]);
  vi.mocked(current).mockReturnValue(state);
  const task = { state: 'open', body, labels: ['blocked'] };
  const update = vi.fn();
  const store = {
    get: (id: string) =>
      id === '9' ? task : { state: 'closed', stateReason: 'completed' },
    blockers: () => ({ ids: [], completed: new Map() }),
    update,
  } as unknown as TaskStore;
  return {
    state,
    task,
    update,
    checks: () => workItemChecks(paths, store, () => store),
  };
}
test('release only a mismatched handoff and retain its reason', async () => {
  const { checks, state } = fixture({ desk_handoff: 'waiting on issue:8' });
  vi.mocked(record).mockImplementation((_paths, decide) => {
    const draft = decide(state);
    expect(draft).toMatchObject({
      subject: 'issue:9',
      fields: { desk_handoff: null },
      note: expect.stringContaining('issue:8'),
    });
    return {
      written: true,
      event: { ...draft, v: 1, ts: new Date().toISOString() } as never,
    };
  });
  const check = checks()[0]!;
  expect(record).not.toHaveBeenCalled();
  await check.repair!.apply();
  expect(record).toHaveBeenCalledOnce();
  expect(fixture({ desk_handoff: 'owner decision on #8' }).checks()).toEqual(
    [],
  );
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
  const { checks, state } = fixture({});
  const owner = '12345678-1234-1234-1234-123456789012';
  const slot = BUILDERS[0]!;
  state.subjects['pr:4'] = subject(
    'pr:4',
    'draft',
    {},
    { owner, owner_role: slot, fixedIssues: [9] },
  )[1];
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
  const repair = checks()[0]!.repair!;
  expect(readTaskCosts(root).hardStops).toBeUndefined();
  await repair.apply();
  expect(readTaskCosts(root).hardStops?.[owner]).toMatchObject({
    pull: 'pr:4',
    kind: 'left',
    issue: '9',
    slot,
  });
  expect(checks()).toEqual([]);
  rmSync(root, { recursive: true });
});
