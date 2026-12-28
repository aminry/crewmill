import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { Store } from '../src/store.ts';
import { taskSnapshot } from '../src/tasks.ts';
import { readIssueHistory } from '../src/timeline.ts';
import type { FactoryState, Subject } from '../src/types.ts';

const at = (day: number) => new Date(Date.UTC(2026, 10, day)).toISOString();
const now = Date.parse(at(8));
function replay() {
  const subjects: Record<string, Subject> = {
    'issue:1': {
      kind: 'issue',
      id: '1',
      state: 'open',
      since: at(5),
      fields: { backlog: true },
    },
    'issue:2': {
      kind: 'issue',
      id: '2',
      state: 'open',
      since: at(1),
      fields: { backlog: true },
    },
    'task:t': {
      kind: 'task',
      id: 't',
      state: 'next',
      fields: { issue: 1, pr: 8 },
    },
    'pr:8': {
      kind: 'pr',
      id: '8',
      state: 'landed',
      since: at(3),
      fields: { fixedIssues: [1, 2] },
    },
  };
  const state: FactoryState = { v: 1, generated_at: at(8), subjects };
  const snapshot = (project = 'a') =>
    taskSnapshot(state, project, project + '/repo', now, []);
  return { subjects, state, snapshot };
}

test('a bundle completes once per issue and reopening starts a new attempt', () => {
  const { subjects, snapshot } = replay();
  expect(snapshot().rows.map((x) => x.lane)).toEqual(['Planning', 'Done']);
  expect(snapshot().rows.map((x) => x.pulls.map((p) => p.n))).toEqual([
    [8],
    [8],
  ]);
  expect(snapshot('b').rows[0]?.pulls[0]).toEqual({
    project: 'b',
    repository: 'b/repo',
    subject: 'pr:8',
    n: 8,
  });
  const issue = subjects['issue:1']!;
  issue.fields = {
    backlog: true,
    claimed_by: 'builder:12345678',
    claim_until: at(9),
  };
  const lane = () => snapshot().rows[0]!.lane;
  expect(lane()).toBe('Working');
  subjects['pr:9'] = {
    kind: 'pr',
    id: '9',
    state: 'review',
    updated: at(7),
    fields: { refs: ['issue:1'], draft: true },
  };
  const pull = subjects['pr:9']!;
  expect(lane()).toBe('In review');
  pull.state = 'approved';
  expect(lane()).toBe('Landing');
  pull.fields!.ci = 'failure';
  expect(lane()).toBe('Stuck');
  pull.fields!.ci = 'success';
  issue.fields.issue_dependencies = ['3'];
  expect(lane()).toBe('Stuck');
  subjects['issue:3'] = { kind: 'issue', id: '3', state: 'closed' };
  expect(lane()).toBe('Landing');
  issue.state = 'closed';
  issue.fields.issue_closed_as = 'cancelled';
  expect(snapshot().rows[0]).toMatchObject({
    lane: 'Done',
    reason: 'cancelled',
  });
});

test('history discovers an older link and marks missing evidence', async () => {
  const { snapshot, state } = replay();
  const path = join(testTempDir('history-'), 'events.jsonl');
  const row = snapshot().rows[0]!;
  expect((await readIssueHistory(path, row, state)).gap).toBe(true);
  writeFileSync(
    path,
    [
      { subject: 'issue:1', state: 'open' },
      { subject: 'issue:1', fields: { claimed_by: 'builder:12345678' } },
      { subject: 'pr:7', fields: { closes: [1] } },
      { subject: 'pr:8', fields: { train: '4' } },
      { subject: 'train:4', state: 'landed' },
      { subject: 'issue:1', state: 'closed' },
      { subject: 'issue:1', state: 'open' },
    ]
      .map((event, i) =>
        JSON.stringify({ v: 1, op: 'set', ts: at(i + 1), ...event }),
      )
      .join('\n') + '\n',
  );
  const history = await readIssueHistory(path, row, state);
  expect(history.gap).toBe(false);
  expect(history.pulls.map((p) => p.n)).toEqual([8, 7]);
  expect(history.entries.some((e) => e.title === 'Claimed by builder')).toBe(
    true,
  );
  expect(
    history.entries.some((e) => e.train === '4' && e.link.subject === 'pr:8'),
  ).toBe(true);
  expect(history.entries.map((e) => e.at)).toEqual(
    history.entries.map((e) => e.at).sort(),
  );
});

test('a worker failure retains the last dated rows as stale', () => {
  const root = testTempDir('task-store-');
  const statePath = join(root, 'state.json');
  const store = new Store({
    statePath,
    logPath: join(root, 'events.jsonl'),
    timeZone: 'UTC',
    now: () => now,
    project: 'shop',
  });
  writeFileSync(statePath, JSON.stringify(replay().state));
  store.refresh();
  expect(store.views?.tasks).toMatchObject({
    project: 'shop',
    generatedAt: at(8),
    stale: false,
  });
  const rows = store.views!.tasks!.rows;
  writeFileSync(statePath, '{');
  store.refresh();
  expect(store.views?.tasks).toMatchObject({
    rows,
    stale: true,
    generatedAt: at(8),
  });
});
