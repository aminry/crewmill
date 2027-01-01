import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { join } from 'node:path';
import { createDashboard } from '../src/http.ts';
import { Store } from '../src/store.ts';
import { bundle } from './bundle.ts';
import { appOf, bootOf } from './page.tsx';
import { PRODUCT_REPO } from '../../project.ts';
import {
  reviewArchiveMonthFile,
  REVIEW_ARCHIVE,
} from '../../review-archive.ts';
import type { FactoryState } from '../../fold.ts';
import { factoryPaths } from '../../log.ts';
import { COST_KEEP } from '../../task-runner.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { expect, test, vi } from 'vitest';
import { emptyState, foldLines } from '../../fold.ts';
import { completedChecks } from '../../collectors/github.ts';
import type { ReviewRequest } from '../../review-request.ts';
import {
  analytics,
  analyticsSnapshot,
  analyticsSummary,
  analyticsWindow,
  readAnalytics,
  readAnalyticsChecks,
} from '../src/analytics.ts';
import { sameAnalyticsProjects } from '../ui/live.ts';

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

test('a monthly archive and a log append independently refresh the cached samples', async () => {
  const { store, paths } = reader();
  expect(store.views?.analytics?.landings[0]?.rounds).toBe(0);
  const archived = { ...review(a, b, 1), archivedAt: at(0) };
  writeFileSync(
    join(paths.root, reviewArchiveMonthFile('2026-12')),
    JSON.stringify(archived) + '\n',
  );
  store.refresh();
  expect(store.views?.analytics?.landings[0]?.rounds).toBe(1);
  expect(store.views?.analytics?.checkBuckets).toEqual([]);
  expect(store.views?.analytics?.checks).toBeUndefined();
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
  expect(store.views?.analytics?.checkBuckets).toEqual([
    { day: at(1).slice(0, 10), model: 'unknown', total: 1, retries: 0 },
  ]);
  expect(store.views?.analytics?.checks).toBeUndefined();
  const raw = await readAnalyticsChecks(
    paths.log,
    store.state as unknown as FactoryState,
    'one',
    repo,
    now,
    { from: Date.parse(window.from), until: Date.parse(window.until) },
  );
  expect(raw).toMatchObject([{ number: 1, first: { run: 7 } }]);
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
  const partial = review('partial', 'reviewer', 1);
  single.reviews[0] = partial;
  // Both builder sessions belong to this issue.
  expect(analyticsSnapshot(single).landings[0]!.usd).toBe(4 + 2 + 1);
  partial.cost = { ...partial.cost!, estimated: true, unpricedRequests: 1 };
  expect(analyticsSnapshot(single).landings[0]!.usd).toBeNull();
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
      snapshots.map(analyticsSummary),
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

function fetchLocal(port: number, path: string) {
  return new Promise<{ status: number; body: string; elapsedMs: number }>(
    (done, fail) => {
      const started = performance.now();
      const req = httpGet({ host: '127.0.0.1', port, path }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () =>
          done({
            status: res.statusCode!,
            body,
            elapsedMs: performance.now() - started,
          }),
        );
      });
      req.on('error', fail);
    },
  );
}

test('pre-aggregated check buckets match raw check metrics across ranges, days, models and projects', () => {
  const first = input();
  first.land(1, 2, { owner: a });
  first.land(2, 30);
  first.events.push(
    {
      text: JSON.stringify({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:1',
        ts: at(1),
        fields: {
          ciChecks: completedChecks('head1', [
            {
              name: 'unit',
              workflowName: 'CI',
              workflowRunId: 10,
              completedAt: at(1),
              conclusion: 'FAILURE',
              databaseId: 101,
            },
          ]),
        },
      }),
    },
    {
      text: JSON.stringify({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:1',
        ts: at(2),
        fields: {
          ciChecks: completedChecks('head1', [
            {
              name: 'unit',
              workflowName: 'CI',
              workflowRunId: 11,
              completedAt: at(2),
              conclusion: 'SUCCESS',
              databaseId: 102,
            },
          ]),
        },
      }),
    },
    {
      text: JSON.stringify({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:2',
        ts: at(28),
        fields: {
          ciChecks: completedChecks('head2', [
            {
              name: 'lint',
              workflowName: 'CI',
              workflowRunId: 12,
              completedAt: at(28),
              conclusion: 'SUCCESS',
              databaseId: 103,
            },
          ]),
        },
      }),
    },
    {
      text: JSON.stringify({
        by: 'collector:github',
        op: 'set',
        subject: 'pr:99',
        ts: at(3),
        fields: {
          ciChecks: completedChecks('head99', [
            {
              name: 'build',
              workflowName: 'CI',
              workflowRunId: 13,
              completedAt: at(3),
              conclusion: 'FAILURE',
              databaseId: 104,
            },
          ]),
        },
      }),
    },
  );
  const second = input();
  second.land(3, 50, { owner: a });
  second.events.push({
    text: JSON.stringify({
      by: 'collector:github',
      op: 'set',
      subject: 'pr:3',
      ts: at(49),
      fields: {
        ciChecks: completedChecks('head3', [
          {
            name: 'test',
            workflowName: 'CI',
            workflowRunId: 14,
            completedAt: at(49),
            conclusion: 'SUCCESS',
            databaseId: 105,
          },
        ]),
      },
    }),
  });
  const full = [
    analyticsSnapshot(first),
    analyticsSnapshot({ ...second, project: 'two', repo: 'org/two' }),
  ];
  const compact = full.map(analyticsSummary);
  for (const filter of [
    window,
    { ...window, model: 'mixed' },
    { ...window, model: 'unknown' },
    { ...window, project: 'one' },
    { from: at(0), until: at(24) },
    { from: at(24), until: at(48) },
    { from: at(48), until: at(72) },
  ]) {
    expect(analytics(compact, filter).retry).toEqual(
      analytics(full, filter).retry,
    );
  }
  expect(analytics(compact, window).retry).toEqual({
    label: 'Same-head retry proxy',
    value: 0.25,
    count: 1,
    total: 4,
  });
  expect(analytics(compact, { ...window, model: 'mixed' }).retry).toEqual({
    label: 'Same-head retry proxy',
    value: 0.5,
    count: 1,
    total: 2,
  });
  expect(analytics(compact, { ...window, model: 'unknown' }).retry).toEqual({
    label: 'Same-head retry proxy',
    value: 0,
    count: 0,
    total: 1,
  });
});

test('25,000+ check-run events keep GET / under 1 MB, unduplicated, fast, and serve checks on demand', async () => {
  const shopPaths = factoryPaths({
    FACTORY_HOME: testTempDir('analytics-bench-shop-'),
  });
  const blogPaths = factoryPaths({
    FACTORY_HOME: testTempDir('analytics-bench-blog-'),
  });
  const shopData = input();
  const blogData = input();
  shopData.state.repository = 'org/shop';
  blogData.state.repository = 'org/blog';
  const sessionA = '11111111-1111-4111-8111-111111111111';
  const sessionB = '22222222-2222-4222-8222-222222222222';
  const shopBook = {
    finished: {
      [sessionA]: {
        slot: 'backend-a',
        provider: 'claude',
        issue: '101',
        model: 'model-alpha',
        cost: 3,
        at: at(1),
      },
      [sessionB]: {
        slot: 'backend-b',
        provider: 'codex',
        issue: '102',
        model: 'model-beta',
        cost: 2,
        at: at(2),
      },
    },
  };
  shopData.land(1, 10, { owner: sessionA });
  shopData.land(2, 34, { owner: sessionB });
  blogData.land(5, 12, { owner: a });

  writeFileSync(shopPaths.state, JSON.stringify(shopData.state));
  writeFileSync(join(shopPaths.root, 'review-sessions.json'), '[]');
  writeFileSync(
    join(shopPaths.root, 'task-costs.json'),
    JSON.stringify({ ...shopBook, told: {} }),
  );
  writeFileSync(blogPaths.state, JSON.stringify(blogData.state));
  writeFileSync(join(blogPaths.root, 'review-sessions.json'), '[]');
  writeFileSync(
    join(blogPaths.root, 'task-costs.json'),
    JSON.stringify({ ...blogData.book, told: {} }),
  );
  writeFileSync(blogPaths.log, '');

  // Generate 25,200 check-run events (24,000 unique checks, 1,200 retries)
  // across 5 days inside the 7-day window and two models plus unlanded PR #3.
  const lines: string[] = [];
  let runId = 1;
  let expectedRetries = 0;
  let expectedAlphaTotal = 0;
  let expectedAlphaRetries = 0;
  const totalUniqueChecks = 24_000;
  for (let i = 0; i < totalUniqueChecks; i++) {
    const dayIndex = i % 5;
    const hourOffset = dayIndex * 24 + 1;
    const pr = i % 3 === 0 ? 1 : i % 3 === 1 ? 2 : 3;
    const retried = i % 20 === 0;
    const head = `head-${Math.floor(i / 4)}`;
    const jobName = `job-${i % 4}`;
    const firstAt = at(hourOffset);
    const firstRun = runId++;
    lines.push(
      JSON.stringify({
        v: 1,
        by: 'collector:github',
        op: 'set',
        subject: `pr:${pr}`,
        ts: firstAt,
        fields: {
          ciChecks: completedChecks(head, [
            {
              name: jobName,
              workflowName: 'CI',
              workflowRunId: firstRun,
              completedAt: firstAt,
              conclusion: retried ? 'FAILURE' : 'SUCCESS',
              databaseId: firstRun * 10,
            },
          ]),
        },
      }),
    );
    if (pr === 1) expectedAlphaTotal += 1;
    if (retried) {
      expectedRetries += 1;
      if (pr === 1) expectedAlphaRetries += 1;
      const retryAt = at(hourOffset + 1);
      const retryRun = runId++;
      lines.push(
        JSON.stringify({
          v: 1,
          by: 'collector:github',
          op: 'set',
          subject: `pr:${pr}`,
          ts: retryAt,
          fields: {
            ciChecks: completedChecks(head, [
              {
                name: jobName,
                workflowName: 'CI',
                workflowRunId: retryRun,
                completedAt: retryAt,
                conclusion: 'SUCCESS',
                databaseId: retryRun * 10,
              },
            ]),
          },
        }),
      );
    }
  }
  expect(lines.length).toBeGreaterThanOrEqual(25_000);
  writeFileSync(shopPaths.log, lines.join('\n') + '\n');

  const shopStore = new Store({
    project: 'shop',
    repository: 'org/shop',
    statePath: shopPaths.state,
    logPath: shopPaths.log,
    timeZone: 'UTC',
    now: () => now.getTime(),
  });
  const blogStore = new Store({
    project: 'blog',
    repository: 'org/blog',
    statePath: blogPaths.state,
    logPath: blogPaths.log,
    timeZone: 'UTC',
    now: () => now.getTime(),
  });
  const server = createDashboard({
    projects: [
      { id: 'shop', store: shopStore },
      { id: 'blog', store: blogStore },
    ],
    background: true,
    access: { localPort: 0 },
    publicDir: join(import.meta.dirname, '../public'),
    bundle,
  });
  try {
    const { local } = await server.listen({ local: 0, tailnet: 0 });
    await expect
      .poll(() => [shopStore.snapshot.status, blogStore.snapshot.status], {
        timeout: 15_000,
      })
      .toEqual(['ok', 'ok']);

    const page = await fetchLocal(local, '/?project=shop');
    expect(page.status).toBe(200);
    expect(Buffer.byteLength(page.body)).toBeLessThan(1_000_000);
    expect(page.elapsedMs).toBeLessThan(500);

    const boot = bootOf(page.body);
    // Active project's analytics must not be duplicated between views.analytics and views.analyticsProjects.
    expect(boot.views.analytics).toBeUndefined();
    expect(boot.views.analyticsProjects?.map((s) => s.project)).toEqual([
      'shop',
      'blog',
    ]);
    for (const summary of boot.views.analyticsProjects!) {
      expect('checks' in summary).toBe(false);
      expect(Array.isArray(summary.checkBuckets)).toBe(true);
    }

    const overall = analytics(boot.views.analyticsProjects!, {
      ...window,
      project: 'shop',
    });
    expect(overall.retry).toEqual({
      label: 'Same-head retry proxy',
      count: expectedRetries,
      total: totalUniqueChecks,
      value: expectedRetries / totalUniqueChecks,
    });
    const alpha = analytics(boot.views.analyticsProjects!, {
      ...window,
      project: 'shop',
      model: 'model-alpha',
    });
    expect(alpha.retry).toEqual({
      label: 'Same-head retry proxy',
      count: expectedAlphaRetries,
      total: expectedAlphaTotal,
      value: expectedAlphaRetries / expectedAlphaTotal,
    });

    // SSR of AnalyticsView renders check counts, model leaderboard, and keeps
    // drill-down buttons enabled on check-only days (0 landings, 4800 checks).
    const rendered = appOf(boot, '/?project=shop#analytics');
    expect(rendered).toContain(`${totalUniqueChecks} checks`);
    expect(rendered).toContain('model-alpha');
    expect(rendered).toContain('model-beta');
    expect(rendered).toContain('5.00%');
    expect(rendered).toContain(
      '<button class="measure-row"><strong>Selected period</strong>',
    );
    expect(rendered).toContain(
      '<button class="measure-row"><strong>2026-12-25</strong>',
    );
    expect(rendered).toContain(
      '<button class="measure-row" disabled><strong>2026-12-27</strong>',
    );

    // Lightweight health probe succeeds quickly with an empty 204 response.
    const health = await fetchLocal(local, '/healthz');
    expect(health.status).toBe(204);
    expect(health.body).toBe('');
    expect(health.elapsedMs).toBeLessThan(200);

    // Non-analytics log append preserves analyticsDigest without dropping checkBuckets.
    const digestBefore = shopStore.analyticsDigest;
    const versionBefore = shopStore.version;
    appendFileSync(
      shopPaths.log,
      JSON.stringify({
        v: 1,
        ts: at(10),
        by: 'design:check',
        op: 'note',
        subject: 'pr:1',
        note: 'Non-analytics note',
      }) + '\n',
    );
    server.refresh();
    await expect
      .poll(() => shopStore.version, { timeout: 10_000 })
      .toBeGreaterThan(versionBefore);
    expect(shopStore.analyticsDigest).toBe(digestBefore);

    // On-demand endpoint serves bounded raw check evidence filtered by range, project and model.
    const evidence = await fetchLocal(
      local,
      `/api/analytics/checks?from=${encodeURIComponent(window.from)}&until=${encodeURIComponent(window.until)}&project=shop&limit=50`,
    );
    expect(evidence.status).toBe(200);
    const evidenceBody = JSON.parse(evidence.body) as {
      checks: {
        number: number;
        first: { url: string };
        retry: { url: string } | null;
      }[];
      total: number;
      truncated: boolean;
    };
    expect(evidenceBody.checks).toHaveLength(50);
    expect(evidenceBody.total).toBe(totalUniqueChecks);
    expect(evidenceBody.truncated).toBe(true);
    expect(evidenceBody.checks[0]).toMatchObject({
      number: 1,
      first: { url: 'https://github.com/org/shop/actions/runs/1/job/10' },
      retry: { url: 'https://github.com/org/shop/actions/runs/2/job/20' },
    });

    const filtered = await fetchLocal(
      local,
      `/api/analytics/checks?from=${encodeURIComponent(window.from)}&until=${encodeURIComponent(window.until)}&project=shop&model=model-alpha&limit=10`,
    );
    expect(filtered.status).toBe(200);
    const filteredBody = JSON.parse(filtered.body) as {
      checks: { number: number }[];
      total: number;
      truncated: boolean;
    };
    expect(filteredBody.total).toBe(expectedAlphaTotal);
    expect(filteredBody.checks).toHaveLength(10);
    expect(filteredBody.checks.every((c) => c.number === 1)).toBe(true);
  } finally {
    await server.close();
  }
});

test('sameAnalyticsProjects compares metadata without calling JSON.stringify', () => {
  const base = {
    project: 'shop',
    repo: 'org/shop',
    asOf: now.toISOString(),
    unavailable: [] as ('repository' | 'reviews' | 'costs' | 'events')[],
    reviewsFrom: null,
    costsFrom: null,
    checksFrom: null,
    landings: [],
    checkBuckets: [{ day: '2026-12-21', model: 'A', total: 10, retries: 1 }],
    version: 3,
  };
  const stringify = vi.spyOn(JSON, 'stringify');
  try {
    expect(sameAnalyticsProjects([base], [{ ...base }])).toBe(true);
    expect(sameAnalyticsProjects([base], [{ ...base, version: 4 }])).toBe(
      false,
    );
    expect(
      sameAnalyticsProjects([base], [{ ...base, unavailable: ['reviews'] }]),
    ).toBe(false);
    expect(sameAnalyticsProjects([base], [{ ...base, stale: true }])).toBe(
      false,
    );
    expect(
      sameAnalyticsProjects(
        [base],
        [
          {
            ...base,
            checkBuckets: [...base.checkBuckets, base.checkBuckets[0]!],
          },
        ],
      ),
    ).toBe(false);
    expect(stringify).not.toHaveBeenCalled();
  } finally {
    stringify.mockRestore();
  }
});

test('Store counts a check event completed after a half-written initial line', () => {
  const { store, paths } = reader();
  const fullLine =
    JSON.stringify({
      v: 1,
      by: 'collector:github',
      op: 'set',
      subject: 'pr:1',
      ts: at(1),
      fields: {
        ciChecks: completedChecks('partial-head', [
          {
            name: 'test',
            workflowName: 'build',
            workflowRunId: 91,
            completedAt: at(1),
            conclusion: 'SUCCESS',
            databaseId: 901,
          },
        ]),
      },
    }) + '\n';
  // Split well past the "ciChecks" key so the trailing completion has neither keyword.
  const split = fullLine.indexOf('"workflowRunId"');
  expect(fullLine.slice(split)).not.toContain('"ciChecks"');
  expect(fullLine.slice(split)).not.toContain('"claimed_at"');

  writeFileSync(paths.log, fullLine.slice(0, split));
  const initialStore = new Store(store.options);
  initialStore.refresh();
  expect(initialStore.views?.analytics?.checkBuckets).toEqual([]);

  appendFileSync(paths.log, fullLine.slice(split));
  initialStore.refresh();
  expect(initialStore.views?.analytics?.checkBuckets).toEqual([
    { day: at(1).slice(0, 10), model: 'unknown', total: 1, retries: 0 },
  ]);
});

test('readAnalyticsChecks enforces boundary line and cut identically to readTail even with U+2028', async () => {
  const data = input();
  const paths = factoryPaths({ FACTORY_HOME: testTempDir('analytics-cut-') });
  const cut = at(2);
  data.state.boundary = { id: 2, slug: repo, cut, line: 4 };
  writeFileSync(join(paths.root, 'review-sessions.json'), '[]');
  writeFileSync(
    join(paths.root, 'task-costs.json'),
    JSON.stringify({ ...data.book, told: {} }),
  );
  const preCutCheck = JSON.stringify({
    v: 1,
    by: 'collector:github',
    op: 'set',
    subject: 'pr:1',
    ts: at(0),
    fields: {
      ciChecks: completedChecks('pre', [
        {
          name: 'old-job',
          workflowName: 'CI',
          workflowRunId: 1,
          completedAt: at(0),
          conclusion: 'SUCCESS',
          databaseId: 11,
        },
      ]),
    },
  });
  const postCutCheck = JSON.stringify({
    v: 1,
    by: 'collector:github',
    op: 'set',
    subject: 'pr:2',
    ts: at(1),
    fields: {
      ciChecks: completedChecks('post', [
        {
          name: 'job\u2028with-ls',
          workflowName: 'CI',
          workflowRunId: 2,
          completedAt: at(1),
          conclusion: 'FAILURE',
          databaseId: 22,
        },
      ]),
    },
  });
  writeFileSync(
    paths.log,
    [
      // Line 1: note containing unescaped U+2028 (must still count as 1 line).
      JSON.stringify({
        v: 1,
        ts: at(-1),
        op: 'note',
        subject: 'pr:1',
        note: 'line\u2028sep',
      }),
      // Line 2: pre-cut check (before cut and before line 4).
      preCutCheck,
      // Line 3: another pre-cut note.
      JSON.stringify({ v: 1, ts: at(0), op: 'note', subject: 'pr:1' }),
      // Line 4: at boundary.line (ts <= cut, kept because lineNumber >= 4).
      postCutCheck,
    ].join('\n') + '\n',
  );
  const expected = readAnalytics(
    paths,
    data.state,
    data.project,
    repo,
    now,
  ).checks;
  const streamed = await readAnalyticsChecks(
    paths.log,
    data.state,
    data.project,
    repo,
    now,
    { from: Date.parse(window.from), until: Date.parse(window.until) },
  );
  expect(expected).toHaveLength(1);
  expect(expected[0]).toMatchObject({
    number: 2,
    job: 'job\u2028with-ls',
    first: { run: 2 },
  });
  expect(streamed).toEqual(expected);
});

test('missing events.jsonl causes readAnalyticsChecks to reject and /api/analytics/checks to return 503', async () => {
  const { store, paths } = reader();
  const server = createDashboard({
    store,
    access: { localPort: 0 },
    publicDir: join(import.meta.dirname, '../public'),
    bundle,
  });
  try {
    const { local } = await server.listen({ local: 0, tailnet: 0 });
    unlinkSync(paths.log);
    await expect(
      readAnalyticsChecks(
        paths.log,
        store.state as unknown as FactoryState,
        'one',
        repo,
        now,
        { from: Date.parse(window.from), until: Date.parse(window.until) },
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const response = await fetchLocal(
      local,
      `/api/analytics/checks?from=${encodeURIComponent(window.from)}&until=${encodeURIComponent(window.until)}`,
    );
    expect(response.status).toBe(503);
    expect(JSON.parse(response.body)).toEqual({
      error: 'The event log could not be read. Try again.',
    });
  } finally {
    await server.close();
  }
});
