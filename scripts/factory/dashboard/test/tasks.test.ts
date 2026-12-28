import { unlinkSync, writeFileSync } from 'node:fs';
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
  pull.fields!.reviewGates = [];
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
  for (const broken of ['{', '']) {
    const reader = new Store(store.options);
    if (broken) writeFileSync(statePath, broken);
    else unlinkSync(statePath);
    reader.refresh();
    expect(reader.views?.tasks).toBeUndefined();
    store.accept(reader);
    expect(store.views?.tasks).toMatchObject({
      rows,
      stale: true,
      generatedAt: at(8),
    });
  }
});

test('current approvals, changes and the guarded gate determine the lane', () => {
  const { subjects, snapshot } = replay();
  const sha = 'a'.repeat(40);
  const fields: Record<string, unknown> = {
    closes: [1],
    draft: false,
    reviewGates: ['g5', 'g6'],
    g5Verdict: 'APPROVE',
    g5Head: 'b'.repeat(40),
    g6Head: sha,
    labels: ['g6-approved'],
  };
  subjects['pr:9'] = { kind: 'pr', id: '9', sha, state: 'ready', fields };
  const lane = () => snapshot().rows[0]!.lane;
  expect(lane()).toBe('In review');
  fields.g5Head = sha;
  fields.labels = [];
  expect(lane()).toBe('In review');
  fields.labels = ['g6-approved'];
  expect(lane()).toBe('Landing');
  fields.headReviews = [
    { head: sha, reviewer: 'G5', word: 'CHANGES', at: at(6), id: 1 },
    { head: sha, reviewer: 'G6', word: 'APPROVE', at: at(6), id: 2 },
  ];
  expect(lane()).toBe('In review');
  fields.headReviews = [
    { head: sha, reviewer: 'G6', word: 'CHANGES', at: at(7), id: 3 },
  ];
  expect(lane()).toBe('In review');
  fields.headReviews = [];
  fields.reviewGates = null;
  subjects['pr:9'].state = 'approved';
  expect(lane()).toBe('In review');
  fields.reviewGates = ['g5'];
  fields.reviewGuarded = true;
  fields.g6Head = null;
  expect(lane()).toBe('In review');
});

test('a reference alone leaves the goal open and resolved waits clear', () => {
  const { subjects, snapshot } = replay();
  subjects['issue:4'] = {
    kind: 'issue',
    id: '4',
    state: 'open',
    fields: {
      goal: true,
      backlog: false,
      issue_dependencies: [7],
      waiting_for_issues: [],
    },
  };
  subjects['pr:8']!.fields!.refs = ['issue:4'];
  const goal = () => snapshot().rows.find((row) => row.n === 4)!;
  expect(goal()).toMatchObject({ lane: 'Planning', pulls: [{ n: 8 }] });
  subjects['issue:4'].fields!.waiting_on = ['issue:3', 'pr:8', 'pr:3'];
  subjects['issue:3'] = { kind: 'issue', id: '3', state: 'closed' };
  expect(goal()).toMatchObject({ lane: 'Stuck', reason: 'Waiting for pr:3' });
  subjects['pr:3'] = { kind: 'pr', id: '3', state: 'landed' };
  expect(goal().lane).toBe('Planning');
});

test('the fold and every log delta exclude forks and non-pulls', async () => {
  const { subjects, state, snapshot } = replay();
  const path = join(testTempDir('excluded-'), 'events.jsonl');
  const lines = [
    { subject: 'issue:1', state: 'open' },
    { subject: 'pr:8', fields: { train: 4 } },
  ];
  for (const [i, flag] of ['foreign_head', 'not_a_pr'].entries()) {
    const id = String(20 + i);
    subjects['pr:' + id] = {
      kind: 'pr',
      id,
      state: 'review',
      fields: { [flag]: true, closes: [1] },
    };
  }
  const row = snapshot().rows[0]!;
  expect(row.pulls.map((p) => p.n)).toEqual([8]);
  const deltas: unknown[] = [...lines];
  for (const [i, flag] of ['foreign_head', 'not_a_pr'].entries()) {
    const subject = 'pr:' + (30 + i);
    deltas.push({ subject, fields: { [flag]: true } });
    for (const key of [subject, 'pr:' + (20 + i)])
      deltas.push(
        { subject: key, fields: { closes: [1] } },
        { subject: key, op: 'note', note: 'Excluded evidence' },
      );
  }
  writeFileSync(
    path,
    deltas
      .map((event) =>
        JSON.stringify({ v: 1, ts: at(1), op: 'set', ...(event as object) }),
      )
      .join('\n') + '\n',
  );
  const history = await readIssueHistory(path, row, state);
  expect(history.pulls.map((p) => p.n)).toEqual([8]);
  expect(
    history.entries.every((e) => ['issue:1', 'pr:8'].includes(e.link.subject)),
  ).toBe(true);
});

test('missing attempts and broken records mark gaps and preserve review and run identity', async () => {
  const { state, snapshot } = replay();
  const path = join(testTempDir('partial-'), 'events.jsonl');
  const row = snapshot().rows[0]!;
  const line = (subject: string, fields: Record<string, unknown>) =>
    JSON.stringify({
      v: 1,
      op: 'set',
      ts: at(1),
      state: 'open',
      subject,
      fields,
    }) + '\n';
  const opening = line('issue:1', {});
  writeFileSync(path, opening);
  expect((await readIssueHistory(path, row, state)).gap).toBe(true);
  const head = 'a'.repeat(40);
  const pr = line('pr:8', {
    headReviews: [
      { head, reviewer: 'G5', word: 'APPROVE', findings: { round: 3 } },
    ],
    ci: 'failure',
    failed: { run: 123 },
  });
  writeFileSync(path, opening + pr + '{"subject":"pr:8"\n');
  const h = await readIssueHistory(path, row, state);
  expect(h.gap).toBe(true);
  expect(h.entries).toContainEqual(
    expect.objectContaining({ gate: 'G5', round: 3, head }),
  );
  expect(h.entries).toContainEqual(
    expect.objectContaining({ kind: 'ci', run: 123 }),
  );
});

test('owner matching ignores closed issues and reopening respects equivalent instants', () => {
  const { subjects, snapshot } = replay();
  const claim = { claimed_by: 'builder:12345678', claim_until: at(9) };
  Object.assign(subjects['issue:1']!.fields!, claim);
  Object.assign(subjects['issue:2']!.fields!, claim);
  subjects['issue:2']!.state = 'closed';
  subjects['pr:12'] = {
    kind: 'pr',
    id: '12',
    updated: at(6),
    state: 'draft',
    fields: { owner: '12345678-1111-2222-3333-444444444444' },
  };
  expect(snapshot().rows[0]!.pulls.map((p) => p.n)).toContain(12);
  expect(snapshot().rows[1]!.pulls.map((p) => p.n)).not.toContain(12);
  subjects['issue:1']!.since = at(3).replace('.000Z', 'Z');
  expect(snapshot().rows[0]!.lane).toBe('Done');
});

test('a matching head on a held card remains blocked until the hold is removed', () => {
  const { subjects, snapshot } = replay();
  const head = 'a'.repeat(40);
  subjects['pr:9'] = {
    kind: 'pr',
    id: '9',
    state: 'ready',
    sha: head,
    fields: {
      closes: [1],
      draft: false,
      blockResult: 'PASS',
      reviewGates: ['g5'],
      g5Verdict: 'APPROVE',
      g5Head: 'b'.repeat(40),
    },
  };
  const lane = () => snapshot().rows[0]!.lane;
  expect(lane()).toBe('In review');
  subjects['pr:9'].fields!.reviewCarry = { head, g5: 'b'.repeat(40) };
  subjects['issue:1']!.fields!.blocked_label = true;
  expect(lane()).toBe('Stuck');
  subjects['issue:1']!.fields!.blocked_label = false;
  expect(lane()).toBe('Landing');
});

test('a resolved issue list leaves plan prerequisites and remote waits independent', () => {
  const { subjects, snapshot } = replay();
  const fields = subjects['issue:1']!.fields!;
  fields.waiting_for_issues = [];
  fields.depends_on = ['design'];
  const first = () => snapshot().rows.find((row) => row.n === 1)!;
  expect(first()).toMatchObject({
    lane: 'Stuck',
    reason: 'Waiting for task:design',
  });
  subjects['task:design'] = { kind: 'task', id: 'design', state: 'next' };
  expect(first().lane).toBe('Stuck');
  subjects['task:design'].state = 'done';
  expect(first().lane).toBe('Planning');
  fields.waiting_for_issues = ['other/repo#2'];
  expect(first()).toMatchObject({
    lane: 'Stuck',
    reason: 'Waiting for other/repo#2',
  });
  fields.waiting_for_issues = [];
  expect(first().lane).toBe('Planning');
});

test('a landing closes a plan row by issue number before the backlog observation arrives', () => {
  const { subjects, snapshot } = replay();
  delete subjects['issue:1'];
  subjects['task:t']!.since = at(5);
  expect(snapshot().rows.find((row) => row.n === 1)).toMatchObject({
    lane: 'Done',
    reason: 'Landed',
    since: at(3),
  });
});
