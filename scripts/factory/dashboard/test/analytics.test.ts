import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDashboard } from '../src/http.ts';
import { Store } from '../src/store.ts';
import { bundle } from './bundle.ts';
import { PRODUCT_REPO } from '../../project.ts';
import {
  reviewArchiveMonthFile,
  REVIEW_ARCHIVE,
} from '../../review-archive.ts';
import type { FactoryState } from '../../fold.ts';
import { factoryPaths } from '../../log.ts';
import { COST_KEEP } from '../../task-runner.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { expect, test } from 'vitest';
import { emptyState, foldLines } from '../../fold.ts';
import { completedChecks } from '../../collectors/github.ts';
import type { ReviewRequest } from '../../review-request.ts';
import {
  analytics,
  analyticsSnapshot,
  analyticsWindow,
  readAnalytics,
} from '../src/analytics.ts';

const now = new Date('2026-12-28T14:00:00Z');
const window = analyticsWindow(now);
const hour = 3600000;
const at = (hours: number) =>
  new Date(Date.parse(window.from) + hours * hour).toISOString();
const repo = 'org/one';
const a = 'aaaaaaaa-1111-4111-8111-111111111111';
const b = 'bbbbbbbb-1111-4111-8111-111111111111';
function input() {
  const state = emptyState();
  function land(
    number: number,
    time: number,
    fields: Record<string, unknown> = {},
  ) {
    foldLines(state, [
      JSON.stringify({
        v: 1,
        ts: at(time).replace('.000', ''),
        by: 'collector:github',
        op: 'set',
        subject: 'pr:' + number,
        state: 'landed',
        fields: { ...fields, landed_at: at(time) },
      }),
    ]);
  }
  const claims = [
    { issue: '5', by: 'backend-a:aaaaaaaa', at: at(-4) },
    { issue: '5', by: 'backend-b:bbbbbbbb', at: at(-1) },
  ];
  const cost = {
    slot: 'backend-a',
    provider: 'claude',
    issue: '5',
    model: 'A',
    cost: 4,
    at: at(1),
  };
  const book = {
    finished: { [a]: cost, [b]: { ...cost, model: 'B', cost: 2 } },
  };
  const reviews: ReviewRequest[] = [];
  const events: { text: string }[] = [];
  return {
    project: 'one',
    repo,
    now,
    state,
    book,
    claims,
    reviews,
    events,
    land,
  };
}
function reader() {
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('analytics-store-') });
  const source = input();
  source.land(1, 2, { owner: a });
  writeFileSync(paths.state, JSON.stringify(source.state));
  writeFileSync(paths.log, '');
  writeFileSync(join(paths.root, 'review-sessions.json'), '[]');
  const store = new Store({
    statePath: paths.state,
    logPath: paths.log,
    repository: repo,
    project: 'one',
    timeZone: 'UTC',
    now: () => now.getTime(),
  });
  store.refresh();
  return { store, paths };
}

test('a rejected newer repository cannot replace an enabled reader for that slug', () => {
  const source = input();
  source.land(1, 2);
  const sample = analyticsSnapshot(source);
  const rejected = analyticsSnapshot({
    ...source,
    project: 'wrong',
    repo: repo.toUpperCase(),
    now: new Date(now.getTime() + 1),
    unavailable: ['repository'],
  });
  expect(analytics([sample, rejected], window).landings).toEqual(
    sample.landings,
  );
  expect(analytics([rejected], window).projects).toEqual([]);
});

test('a partial fold and a non-directory leave the rest of the dashboard readable', () => {
  const { store, paths } = reader();
  const invalidRoot = new Store({
    ...store.options,
    statePath: join(paths.state, 'state.json'),
  });
  invalidRoot.refresh();
  expect(invalidRoot.views).toBeDefined();
  writeFileSync(paths.state, JSON.stringify({ v: 1 }));
  store.refresh();
  expect(store.snapshot.status).toBe('ok');
  expect(store.views?.analytics).toBeUndefined();
  expect(store.views?.tasks).toBeDefined();
});

test('the published analytics retain the original date and samples across bad state and worker replacement', () => {
  const { store, paths } = reader();
  const previous = store.views!.analytics!;
  expect(previous.landings).toHaveLength(1);
  writeFileSync(paths.state, '{');
  store.refresh();
  expect(store.views?.analytics).toEqual({ ...previous, stale: true });
  unlinkSync(paths.state);
  store.refresh();
  expect(store.views?.analytics).toEqual({ ...previous, stale: true });
  const restarted = new Store(store.options);
  restarted.refresh();
  expect(restarted.views?.analytics).toBeUndefined();
  store.accept(restarted);
  expect(store.views?.analytics).toEqual({ ...previous, stale: true });
});

test('a monthly archive and a log append independently refresh the cached samples', () => {
  const { store, paths } = reader();
  expect(store.views?.analytics?.landings[0]?.rounds).toBe(0);
  const archived = { ...review(a, b, 1), archivedAt: at(0) };
  writeFileSync(
    join(paths.root, reviewArchiveMonthFile('2026-12')),
    JSON.stringify(archived) + '\n',
  );
  store.refresh();
  expect(store.views?.analytics?.landings[0]?.rounds).toBe(1);
  expect(store.views?.analytics?.checks).toEqual([]);
  const ciChecks = completedChecks('a', [
    {
      name: 'test',
      workflowName: 'build',
      workflowRunId: 7,
      completedAt: at(1),
      conclusion: 'SUCCESS',
      databaseId: 12,
    },
  ]);
  writeFileSync(
    paths.log,
    JSON.stringify({
      v: 1,
      by: 'collector:github',
      op: 'set',
      subject: 'pr:1',
      ts: at(1),
      fields: { ciChecks },
    }) + '\n',
    { flag: 'a' },
  );
  store.refresh();
  expect(store.views?.analytics?.checks).toMatchObject([
    { number: 1, first: { run: 7 } },
  ]);
});

function review(id: string, agent: string, round: number): ReviewRequest {
  return {
    id,
    agent,
    round,
    repo,
    number: 1,
    reviewer: 'g5',
    proofPlan: false,
    head: 'a'.repeat(40),
    requestedAt: at(-2),
    status: 'finished',
    attempts: 1,
    cost: { amount: 1, model: 'm', created: at(-2), at: at(-1) },
  };
}

test('a resumed builder and repeated review agent count once each across the live and archived records', () => {
  const data = input();
  data.land(1, 0, { owner: a.slice(0, 8) });
  data.land(2, 168);
  data.land(3, 1);
  data.reviews.push(
    review('first', 'one', 1),
    review('copy', 'one', 1),
    review('replacement', 'two', 1),
    review('next', 'three', 2),
    { ...review('other', 'four', 1), repo: 'org/another' },
  );
  const snapshot = analyticsSnapshot(data);
  const report = analytics([snapshot], window);
  expect(window).toEqual({
    from: '2026-12-21T00:00:00.000Z',
    until: '2026-12-28T00:00:00.000Z',
  });
  expect(report.landings).toMatchObject([
    {
      project: 'one',
      repo,
      kind: 'pr',
      number: 1,
      model: 'mixed',
      leadMs: 4 * hour,
      usd: 9,
      rounds: 2,
    },
    { number: 3, model: 'unknown', leadMs: null, usd: null, rounds: 0 },
  ]);
  expect(report.rounds).toEqual({ count: 2, total: 2, value: 1 });
  expect(report.usd).toEqual({ count: 1, total: 2, value: 9 });
  expect(report.models.map((r) => r.model)).toEqual(['mixed', 'unknown']);
  expect(analytics([snapshot], { ...window, model: 'mixed' }).landed).toBe(1);
  expect(analytics([], window)).toMatchObject({
    leadMs: { value: null },
    rounds: { value: null },
    usd: { value: null },
    retry: { value: null },
  });
});

test('shared sessions, incomplete prices and truncated review history affect only covered measures', () => {
  const data = input();
  data.land(1, 2, { owner: a });
  data.land(2, 3, { closes: [5] });
  expect(analyticsSnapshot(data).landings.map((row) => row.usd)).toEqual([
    null,
    null,
  ]);
  const single = input();
  single.land(1, 2, { owner: a });
  single.reviews.push({ ...review('one', 'reviewer', 1), cost: undefined });
  expect(analyticsSnapshot(single).landings[0]).toMatchObject({
    leadMs: 6 * hour,
    rounds: 1,
    usd: null,
  });
  single.reviews.length = 0;
  Object.assign(single.book.finished[a]!, { unpricedRequests: 1 });
  expect(analyticsSnapshot(single).landings[0]!.usd).toBeNull();
  expect(
    analyticsSnapshot({ ...single, reviewsFrom: at(0) }).landings[0]!.rounds,
  ).toBeNull();
});

test('check cohorts use the first completion and follow reruns past the window through the snapshot', () => {
  const data = input();
  function observe(
    head: string,
    time: number,
    result: string,
    run: number,
    workflow = 'build',
  ) {
    const ciChecks = completedChecks(head, [
      {
        name: 'test',
        workflowName: workflow,
        workflowRunId: run,
        completedAt: at(time),
        conclusion: result,
        databaseId: run + 100,
      },
    ]);
    data.events.push({
      text: JSON.stringify({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:7',
        ts: at(time),
        fields: { ciChecks },
      }),
    });
  }
  observe('old', -1, 'FAILURE', 1);
  observe('old', 1, 'SUCCESS', 2);
  observe('a', 0, 'FAILURE', 3);
  observe('a', 1, 'FAILURE', 4);
  observe('a', 169, 'SUCCESS', 5);
  observe('a', 169, 'SUCCESS', 5);
  observe('b', 1, 'FAILURE', 6);
  observe('c', 2, 'SUCCESS', 7);
  observe('b', 3, 'SUCCESS', 8, 'another');
  observe('b', 183, 'SUCCESS', 9);
  observe('d', 168, 'SUCCESS', 10);
  const result = analytics([analyticsSnapshot(data)], window);
  expect(result.retry).toMatchObject({ count: 1, total: 4, value: 0.25 });
  expect(result.checks[0]).toMatchObject({
    project: 'one',
    repo,
    number: 7,
    first: { url: 'https://github.com/org/one/actions/runs/3/job/103' },
    retry: { url: 'https://github.com/org/one/actions/runs/5/job/105' },
  });
});

test('the combined median uses all landings, with project-scoped drill downs for equal PR numbers', () => {
  const first = input();
  first.land(1, 0, { owner: a });
  const second = input();
  second.land(1, 6, { owner: a });
  const one = analyticsSnapshot(first);
  const two = analyticsSnapshot({ ...second, project: 'two', repo: 'org/two' });
  const row = two.landings[0]!;
  two.landings.push(
    { ...row, number: 2, leadMs: 12 * hour },
    { ...row, number: 3, leadMs: 14 * hour },
  );
  const combined = analytics([one, two], window);
  expect(combined.leadMs.value).toBe(11 * hour);
  expect(combined.projects).toHaveLength(2);
  expect(combined.models[0]).toMatchObject({
    landed: 4,
    leadMs: { count: 4, value: 11 * hour },
  });
  expect(
    analytics([one, two], { ...window, project: 'one' }).leadMs.value,
  ).toBe(4 * hour);
});

test('a retained claim supplies lead time when its cost expired and ambiguous references supply no builder', () => {
  const data = input();
  data.land(1, 2, { owner: 'dddddddd' });
  data.claims.push({ issue: '9', by: 'backend-a:dddddddd', at: at(-6) });
  data.book.finished[b]!.issue = '6';
  data.land(2, 2, { closes: [5, 6] });
  const snapshot = analyticsSnapshot(data);
  expect(snapshot.landings).toMatchObject([
    { leadMs: 8 * hour, usd: null, model: 'unknown' },
    { leadMs: null, usd: null, model: 'unknown' },
  ]);
});

test('with expired costs an owner claim covers only an uninterrupted attempt', () => {
  const data = input();
  data.land(1, -5, { closes: [9] });
  data.land(2, 2, { owner: 'dddddddd' });
  data.claims.push(
    { issue: '9', by: 'backend-a:cccccccc', at: at(-6) },
    { issue: '9', by: 'backend-b:dddddddd', at: at(-1) },
  );
  expect(analyticsSnapshot(data).landings[1]!.leadMs).toBe(3 * hour);
  data.claims.push({ issue: '9', by: 'backend-a:eeeeeeee', at: at(-3) });
  expect(analyticsSnapshot(data).landings[1]).toMatchObject({
    claim: null,
    leadMs: null,
  });
});

test('a requested gate with no session contributes a round and zero dollars', () => {
  const data = input();
  data.land(1, 2, { owner: a });
  data.reviews.push({
    ...review('failed', 'unused', 1),
    agent: undefined,
    cost: undefined,
    unstarted: 'start-failed',
    status: 'failed',
  });
  const snapshot = analyticsSnapshot(data);
  expect(analytics([snapshot, snapshot], window)).toMatchObject({
    landed: 1,
    rounds: { value: 1 },
    usd: { value: 6 },
  });
});

test('only claims since the previous landing can make a reopened task incomplete', () => {
  const data = input();
  data.land(1, -5, { closes: [5] });
  data.land(2, 2, { owner: a });
  data.claims.unshift({ issue: '5', by: 'backend-a:cccccccc', at: at(-6) });
  expect(analyticsSnapshot(data).landings[1]).toMatchObject({
    model: 'mixed',
    usd: 6,
    leadMs: 6 * hour,
  });
  data.claims.push({ issue: '5', by: 'backend-a:dddddddd', at: at(-4.5) });
  expect(analyticsSnapshot(data).landings[1]).toMatchObject({
    model: 'unknown',
    usd: null,
    leadMs: null,
  });
});

test('the cut retires old sessions and retains post-cut claims and checks before the boundary was written', () => {
  const data = input();
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('analytics-') });
  data.land(1, 2, { owner: b });
  const cut = at(-2);
  data.state.boundary = { id: 2, slug: repo, cut, line: 5 };
  data.book.finished[a]!.at = cut.replace('.000Z', 'Z');
  writeFileSync(join(paths.root, 'review-sessions.json'), '[]');
  writeFileSync(
    join(paths.root, 'task-costs.json'),
    JSON.stringify({ ...data.book, told: {} }),
  );
  const claim = (time: number) =>
    JSON.stringify({
      ts: at(time),
      subject: 'issue:5',
      fields: { claimed_at: at(time), claimed_by: 'backend-b:bbbbbbbb' },
    });
  const check = (time: number) =>
    JSON.stringify({
      ts: at(time),
      by: 'collector:github',
      op: 'set',
      subject: 'pr:1',
      fields: {
        ciChecks: completedChecks('head', [
          {
            workflowName: 'build',
            name: 'test',
            workflowRunId: 1,
            conclusion: 'FAILURE',
            completedAt: at(time),
          },
        ]),
      },
    });
  writeFileSync(
    paths.log,
    [
      claim(-3),
      check(-2),
      claim(-1),
      check(0),
      JSON.stringify({ ts: at(1), op: 'repository' }),
    ].join('\n') + '\n',
  );
  const snapshot = readAnalytics(paths, data.state, data.project, repo, now);
  expect(snapshot.landings[0]).toMatchObject({
    model: 'B',
    usd: 2,
    leadMs: 3 * hour,
  });
  expect(snapshot.checks[0]?.first.at).toBe(at(0));
});

test('rejects unrelated writers, invalid targets and malformed CI identities', () => {
  const data = input();
  const job = {
    job: 'test',
    workflow: 'build',
    run: 1,
    id: 2,
    at: at(0),
    result: 'SUCCESS',
  };
  const event = {
    by: 'collector:github',
    op: 'set',
    subject: 'pr:1',
    ts: at(1),
    fields: { ciChecks: { head: 'a', jobs: [job] } },
  };
  const events = [
    { ...event, by: 'other' },
    { ...event, op: 'note' },
    { ...event, ts: 1 },
    { ...event, fields: { ciChecks: { head: 1, jobs: [job] } } },
    {
      ...event,
      fields: {
        ciChecks: {
          head: 'a',
          jobs: [
            { ...job, id: -1 },
            { ...job, id: 0 },
            { ...job, at: 1 },
          ],
        },
      },
    },
  ].map((e) => ({ text: JSON.stringify(e) }));
  expect(analyticsSnapshot({ ...data, events }).checks).toEqual([]);
  expect(
    analyticsSnapshot({
      ...data,
      repo: '../org',
      events: [{ text: JSON.stringify(event) }],
    }).checks,
  ).toEqual([]);
});

test('the latest snapshot wins and builder and review cutoffs apply independently', () => {
  const data = input();
  data.land(1, 2, { owner: a });
  const old = analyticsSnapshot({ ...data, now: new Date(at(3)) });
  const newer = analyticsSnapshot({ ...data, reviewsFrom: at(0) });
  expect(analytics([newer, old], window).landings[0]).toMatchObject({
    usd: null,
    rounds: null,
  });
  const finished = {
    ...data.book.finished,
    ...Object.fromEntries(
      Array.from({ length: COST_KEEP }, (_, i) => [
        'session-' + i,
        { ...data.book.finished[a]!, issue: String(100 + i), at: at(5) },
      ]),
    ),
  };
  const partial = analyticsSnapshot({ ...data, book: { finished } });
  expect(partial.costsFrom).toBe(at(1));
  expect(partial.landings[0]).toMatchObject({
    usd: null,
    rounds: 0,
    leadMs: 6 * hour,
  });
});

test('two project readers on one server scope current and retired gates to the supplied repository and cut', async () => {
  const secondRepo = 'org/second';
  const ids = Array.from(
    { length: 8 },
    (_, n) => 'cccccccc-1111-4111-8111-11111111111' + n,
  );
  function register(id: string, repository: string, withArchive: boolean) {
    const paths = factoryPaths({
      FACTORY_HOME: testTempDir('analytics-worker-'),
    });
    const data = input();
    data.land(1, 2, { owner: a });
    data.state.repository = repository;
    const cut = at(-5);
    data.state.boundary = { id: 20, slug: repository, cut, line: 1 };
    data.state.repositoryHistory = [
      { id: 10, slug: repository },
      data.state.boundary,
    ];
    writeFileSync(paths.state, JSON.stringify(data.state));
    writeFileSync(
      paths.log,
      JSON.stringify({
        ts: at(0),
        subject: 'issue:5',
        fields: { claimed_at: at(-4), claimed_by: 'backend-a:aaaaaaaa' },
      }) + '\n',
    );
    writeFileSync(
      join(paths.root, 'task-costs.json'),
      JSON.stringify({ ...data.book, told: {} }),
    );
    const row = (i: number, round: number, when: number) => ({
      ...review(ids[i]!, ids[i + 4]!, round),
      repo: repository,
      requestedAt: at(when),
    });
    const live = row(0, 1, -2);
    const archived = row(1, 2, -3);
    writeFileSync(
      join(paths.root, 'review-sessions.json'),
      JSON.stringify([live, row(2, 3, -6)]),
    );
    const history = [
      { ...live, archivedAt: at(0) },
      row(3, 4, -5),
      { ...archived, repo: 'org/elsewhere', id: b },
    ];
    if (withArchive) history.push({ ...archived, archivedAt: at(0) });
    writeFileSync(
      join(paths.root, REVIEW_ARCHIVE),
      history.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
    const store = new Store({
      project: id,
      repository,
      statePath: paths.state,
      logPath: paths.log,
      timeZone: 'UTC',
      now: () => now.getTime(),
    });
    return { id, store, paths };
  }
  expect(PRODUCT_REPO).not.toBe(secondRepo);
  const projects = [
    register('one', PRODUCT_REPO, false),
    register('two', secondRepo, true),
  ];
  const server = createDashboard({
    projects,
    background: true,
    access: { localPort: 0 },
    publicDir: join(import.meta.dirname, '../public'),
    bundle,
  });
  try {
    await server.listen({ local: 0, tailnet: 0 });
    await expect
      .poll(() => projects.map((p) => p.store.snapshot.status), {
        timeout: 10000,
      })
      .toEqual(['ok', 'ok']);
    const snapshots = projects.map(({ store, id, paths }) => {
      if (store.snapshot.status !== 'ok')
        throw new Error('Project reader unavailable');
      return readAnalytics(
        paths,
        store.snapshot.state as FactoryState,
        id,
        store.options.repository!,
        now,
      );
    });
    expect(projects.map(({ store }) => store.views?.analytics)).toMatchObject(
      snapshots,
    );
    expect(snapshots.map((s) => s.unavailable)).toEqual([[], []]);
    expect(analytics(snapshots, window).landings).toMatchObject([
      { project: 'one', repo: PRODUCT_REPO, rounds: 1, usd: 7 },
      { project: 'two', repo: secondRepo, rounds: 2, usd: 8 },
    ]);
  } finally {
    await server.close();
  }
});

test('damaged or unscoped sources leave unavailable values instead of pricing a builder alone', () => {
  const data = input();
  data.land(1, 2, { owner: a });
  const paths = factoryPaths({
    FACTORY_HOME: testTempDir('analytics-damage-'),
  });
  writeFileSync(paths.log, '');
  writeFileSync(
    join(paths.root, 'task-costs.json'),
    JSON.stringify({ ...data.book, told: {} }),
  );

  const read = () => readAnalytics(paths, data.state, data.project, repo, now);
  expect(read().unavailable).toContain('reviews');
  writeFileSync(join(paths.root, 'review-sessions.json'), '[');
  expect(read().landings[0]).toMatchObject({ rounds: null, usd: null });
  expect(read().unavailable).toContain('reviews');
  writeFileSync(join(paths.root, 'review-sessions.json'), '[]');
  writeFileSync(join(paths.root, REVIEW_ARCHIVE), 'bad line\n');
  expect(read().landings[0]).toMatchObject({ rounds: null, usd: null });
  writeFileSync(join(paths.root, 'task-costs.json'), '{}');
  expect(read().unavailable).toContain('costs');
  writeFileSync(paths.log, 'bad "claimed_at"\n');
  expect(read().unavailable).toContain('events');
  data.state.repository = 'org/other';
  expect(read()).toMatchObject({
    unavailable: ['repository'],
    landings: [],
    checks: [],
  });
});
