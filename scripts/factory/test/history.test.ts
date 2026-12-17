import { writeFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { collect } from '../collect.ts';
import { closedTaskIssues, doneTasks, history } from '../collectors/history.ts';
import { landingsOf } from '../landings.ts';
import { plan } from '../collectors/plan.ts';
import { factoryPaths } from '../log.ts';
import type { Runner } from '../runner.ts';
import { current } from '../state.ts';
import { testTempDir } from '../../testing/temp-dir.ts';

const sha = (digit: string) => digit.repeat(40);
// 2026-12-01T17:56:41Z and 15:22:11Z.
const log = [
  `${sha('a')}\t1796147801\tHand Train 241: #1412, #1413, #1414`,
  `${sha('b')}\t1796138531\tFix the docs typo`,
  `${sha('c')}\t1796138531\tTrain 238: #1415, #1416`,
].join('\n');

test("reads main's train commits, oldest first, and nothing else", () => {
  expect(landingsOf(log)).toEqual([
    {
      train: '238',
      sha: sha('c'),
      at: '2026-12-01T15:22:11Z',
      title: 'Train 238: #1415, #1416',
      members: [1415, 1416],
    },
    {
      train: '241',
      sha: sha('a'),
      at: '2026-12-01T17:56:41Z',
      title: 'Hand Train 241: #1412, #1413, #1414',
      members: [1412, 1413, 1414],
    },
  ]);
});

test('a task is done when its issue closed as completed; not planned is not done', () => {
  const done = doneTasks([
    {
      number: 39,
      title: '2a-E1-01 Workers Paid readiness',
      closedAt: '2026-11-25T08:30:30Z',
      stateReason: 'COMPLETED',
    },
    {
      number: 40,
      title: '2a-E1-02 Something dropped',
      closedAt: '2026-11-25T09:00:00Z',
      stateReason: 'NOT_PLANNED',
    },
    {
      number: 900,
      title: 'Flaky: a test',
      closedAt: '2026-11-25T09:00:00Z',
      stateReason: 'COMPLETED',
    },
  ]);
  expect([...done]).toEqual([
    ['2a-E1-01', { issue: 39, at: '2026-11-25T08:30:30Z' }],
  ]);
});

test('one pass shows what landed and what is done, and asks GitHub for issues at most every 30 minutes', () => {
  const paths = factoryPaths({
    FACTORY_HOME: testTempDir('shop-history-'),
  });
  const calls: string[] = [];
  const run: Runner = (command, args) => {
    calls.push(`${command} ${args[0]}`);
    if (command === 'git') return { code: 0, stdout: log, stderr: '' };
    if (command === 'gh')
      return {
        code: 0,
        stdout: JSON.stringify([
          {
            number: 39,
            title: '2a-E1-01 Workers Paid readiness',
            closed_at: '2026-11-25T08:30:30Z',
            state_reason: 'completed',
          },
        ]),
        stderr: '',
      };
    return { code: 1, stdout: '', stderr: '' };
  };
  let clock = Date.parse('2026-12-01T19:00:00Z');
  const pass = () =>
    collect([plan, history], {
      paths,
      run,
      env: {},
      now: () => new Date(clock),
    });

  pass();
  const state = current(paths);
  expect(state.subjects['train:241']).toMatchObject({
    state: 'landed',
    sha: sha('a'),
    fields: { members: [1412, 1413, 1414], landed_at: '2026-12-01T17:56:41Z' },
  });
  expect(state.subjects['pr:1413']).toMatchObject({
    state: 'landed',
    fields: { train: '241', merged: true },
  });
  expect(state.subjects['task:2a-E1-01']).toMatchObject({
    state: 'done',
    fields: { done_at: '2026-11-25T08:30:30Z', issue: 39, wave: '2a' },
  });
  expect(state.subjects['wave:2a']).toMatchObject({
    title: 'Wave 2a: Foundations and revenue',
  });
  expect(state.subjects['wave:2a'].fields.tasks_done).toBe(1);
  // Started when its first task was really done, not when the factory saw it.
  expect(state.subjects['wave:2a'].fields.started).toBe('2026-11-25T08:30:30Z');
  expect(state.problems).toMatchObject({ malformed: 0, ignored: 0 });

  calls.length = 0;
  clock += 10 * 60_000;
  pass();
  // Only local git: the train log, and main's head with its time.
  expect(calls).toEqual(['git log', 'git rev-parse', 'git log']);
  clock += 25 * 60_000;
  pass();
  expect(calls.filter((call) => call === 'gh api')).toHaveLength(1);
});

test('the real subjects: a squash suffix is the train, "with PRs", and trains of task IDs only (G5 on #1440)', () => {
  const odd = [
    `${sha('a')}\t1796147801\tTrain 106: #986, #997, #991 (#1002)`,
    `${sha('b')}\t1796147800\tTrain 165 with PRs #1048 and #1124`,
    `${sha('c')}\t1796147799\tTrain 161 with PR #795`,
    `${sha('d')}\t1796147798\tTrain 25: 2a-E7-15, 2a-E7-20, #392`,
    `${sha('e')}\t1796147797\tTrain 12: 2a-E2-09, 2a-E2-04`,
  ].join('\n');
  expect(landingsOf(odd).map((train) => [train.train, train.members])).toEqual([
    ['12', []],
    ['25', [392]],
    ['161', [795]],
    ['165', [1048, 1124]],
    ['106', [986, 997, 991]],
  ]);
});

test('only task issues count, and a reopened task is no longer done (G5 on #1440)', () => {
  const paths = factoryPaths({
    FACTORY_HOME: testTempDir('shop-history-'),
  });
  const calls: string[][] = [];
  let closed = [
    {
      number: 39,
      title: '2a-E1-01 Workers Paid readiness',
      closed_at: '2026-11-25T08:30:30Z',
      state_reason: 'completed',
    },
  ];
  const run: Runner = (command, args) => {
    if (command === 'git') return { code: 0, stdout: log, stderr: '' };
    calls.push(args);
    return { code: 0, stdout: JSON.stringify(closed), stderr: '' };
  };
  let clock = Date.parse('2026-12-01T19:00:00Z');
  const pass = () =>
    collect([plan, history], {
      paths,
      run,
      env: {},
      now: () => new Date(clock),
    });
  pass();
  expect(calls[0]?.[0]).toBe('api');
  expect(calls[0]?.[1]).toContain('labels=type%3Atask');
  expect(current(paths).subjects['task:2a-E1-01'].state).toBe('done');

  // The issue is reopened: after the next issue read, the task is next again.
  closed = [];
  clock += 31 * 60_000;
  pass();
  const task = current(paths).subjects['task:2a-E1-01'];
  expect(task.state).toBe('next');
  expect(task.fields.issue).toBeUndefined();
  expect(task.fields.done_at).toBeUndefined();
});

const closedAt =
  (at: string): Runner =>
  (command) =>
    command === 'git'
      ? { code: 0, stdout: log, stderr: '' }
      : {
          code: 0,
          stdout: JSON.stringify([
            {
              number: 39,
              title: '2a-E1-01 Workers Paid readiness',
              closed_at: at,
              state_reason: 'completed',
            },
          ]),
          stderr: '',
        };

const withTask = (fields: Record<string, unknown>, state: string) => {
  const paths = factoryPaths({
    FACTORY_HOME: testTempDir('shop-history-'),
  });
  writeFileSync(
    paths.log,
    `${JSON.stringify({ v: 1, ts: '2026-11-26T08:00:00Z', by: 'collector:plan', op: 'set', subject: 'task:2a-E1-01', state, fields })}\n`,
  );
  collect([history], {
    paths,
    run: closedAt('2026-12-01T18:00:00Z'),
    env: {},
    now: () => new Date('2026-12-01T19:00:00Z'),
  });
  return current(paths).subjects['task:2a-E1-01'];
};

test('closing the issue of a task done earlier does not move its done date', () => {
  expect(
    withTask({ done_at: '2026-11-26T08:00:00Z' }, 'done').fields,
  ).toMatchObject({ done_at: '2026-11-26T08:00:00Z', issue: 39 });
});

test('a task whose landing was reverted is not done because its issue is closed', () => {
  expect(withTask({ reverted: true }, 'next').state).toBe('next');
});

test('closedTaskIssues paginates REST, skips PRs, and fails closed past 20 pages (issue 1650)', () => {
  const pages: string[] = [];
  const item = (n: number, extra: Record<string, unknown> = {}) => ({
    number: n,
    title: `2a-E1-${String(n).padStart(2, '0')} Task`,
    closed_at: '2026-11-25T08:30:30Z',
    state_reason: 'completed',
    ...extra,
  });
  const list = closedTaskIssues((_cmd, args) => {
    expect(args[0]).toBe('api');
    pages.push(args[1]!);
    if (args[1]!.endsWith('page=1'))
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          ...Array.from({ length: 99 }, (_, i) => item(i + 1)),
          item(100, { pull_request: { url: 'https://api.github.com/...' } }),
        ]),
      };
    return {
      code: 0,
      stderr: '',
      stdout: JSON.stringify([
        item(1),
        item(101, { state_reason: 'not_planned' }),
      ]),
    };
  });
  expect(pages).toHaveLength(2);
  expect(list).toHaveLength(100);
  expect(list.some((one) => one.number === 100)).toBe(false);
  expect(list.find((one) => one.number === 101)?.stateReason).toBe(
    'NOT_PLANNED',
  );

  expect(() =>
    closedTaskIssues(() => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify(
        Array.from({ length: 100 }, (_, i) => item(i + 1)),
      ),
    })),
  ).toThrow('did not fit in 20 REST pages');
});

test("a pull request's own landing is its own entry, and it rode no train", () => {
  const paths = factoryPaths({
    FACTORY_HOME: testTempDir('shop-history-'),
  });
  let main = `${sha('d')}\t1796147801\tHand Train 241: #1412`;
  const run: Runner = (command) =>
    command === 'git'
      ? { code: 0, stdout: main, stderr: '' }
      : { code: 0, stdout: '[]', stderr: '' };
  const pass = () =>
    collect([history], {
      paths,
      run,
      env: {},
      now: () => new Date('2026-12-01T19:00:00Z'),
    });
  pass();
  main = `${sha('e')}\t1796147900\tKeep the room open (#2001)\n${main}`;
  const [report] = pass();
  expect(report).toMatchObject({ ok: true });
  const state = current(paths);
  expect(state.subjects['train:pr-2001']).toMatchObject({
    state: 'landed',
    title: 'Keep the room open (#2001)',
    fields: { members: [2001] },
  });
  expect(state.subjects['pr:2001']).toMatchObject({
    state: 'landed',
    fields: { merged: true },
  });
  expect(state.subjects['pr:2001']!.fields).not.toHaveProperty('train');
});
