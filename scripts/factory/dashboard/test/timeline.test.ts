import { appendFileSync, chmodSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { writeFixture } from '../fixture.ts';
import { createDashboard, type Dashboard } from '../src/http.ts';
import { Store } from '../src/store.ts';
import {
  buildTimeline,
  prNumber,
  readTaskEvents,
  validRepository,
} from '../src/timeline.ts';
import type { FactoryEvent } from '../src/types.ts';
import { bundle } from './bundle.ts';
import { NOW } from './fixtures/tonight.ts';

const at = (minute: number) =>
  new Date(Date.parse('2026-12-01T09:00:00Z') + minute * 60_000).toISOString();

/** One pull request's life: opened, reviewed twice, red then green, queued, in a train, landed. */
const LIFE: FactoryEvent[] = [
  {
    ts: at(0),
    op: 'set',
    subject: 'pr:42',
    state: 'ci',
    title: 'Add a widget',
    fields: {
      branch: 'platform/issue-7',
      owner_role: 'platform',
      refs: ['issue:7'],
      ci: 'pending',
    },
  },
  {
    ts: at(5),
    op: 'set',
    subject: 'pr:42',
    state: 'red',
    fields: {
      ci: 'failure',
      failed: { jobs: ['unit_tests', 'lint'], run: 9001 },
    },
  },
  {
    ts: at(6),
    op: 'note',
    subject: 'pr:42',
    by: 'platform:session',
    note: 'Fixing the lint',
  },
  {
    ts: at(10),
    op: 'set',
    subject: 'pr:42',
    state: 'review',
    fields: {
      ci: 'success',
      headReviews: [
        {
          id: 1,
          reviewer: 'G5',
          word: 'changes',
          head: 'aaaaaaaabbbb',
          at: at(9),
          findings: { round: 1, new: 2, repeat: 0, miss: 0 },
        },
      ],
      g5Text: 'Two findings: the cache key and the retry.',
      g5Verdict: 'CHANGES',
    },
  },
  {
    ts: at(20),
    op: 'set',
    subject: 'pr:42',
    state: 'ready',
    fields: {
      headReviews: [
        {
          id: 1,
          reviewer: 'G5',
          word: 'changes',
          head: 'aaaaaaaabbbb',
          at: at(9),
          findings: { round: 1, new: 2, repeat: 0, miss: 0 },
        },
        {
          id: 2,
          reviewer: 'G5',
          word: 'approve',
          head: 'ccccccccdddd',
          at: at(19),
          findings: { round: 2, new: 0, repeat: 0, miss: 1 },
        },
      ],
      queueBlockers: ['hold label'],
      closes: [7, 8],
    },
  },
  { ts: at(25), op: 'set', subject: 'pr:42', fields: { queueBlockers: [] } },
  {
    ts: at(30),
    op: 'set',
    subject: 'pr:42',
    state: 'in-train',
    fields: { train: '232' },
  },
  {
    ts: at(50),
    op: 'set',
    subject: 'pr:42',
    state: 'landed',
    fields: { landed_at: at(48), train: '232', merged: true },
  },
];
const TRAINS: FactoryEvent[] = [
  {
    ts: at(31),
    op: 'set',
    subject: 'train:232',
    state: 'ci',
    fields: { members: [41, 42] },
  },
  {
    ts: at(40),
    op: 'set',
    subject: 'train:232',
    state: 'red',
    fields: { members: [41, 42], failed_jobs: 'e2e_tests', run: 9100 },
  },
  {
    ts: at(41),
    op: 'set',
    subject: 'train:232',
    state: 'red',
    fields: { members: [41, 42] },
  },
  // How the train ended names no members.
  { ts: at(47), op: 'set', subject: 'train:232', state: 'landed' },
];

describe('a pull request’s timeline', () => {
  test('tells its whole story in time order', () => {
    const timeline = buildTimeline(
      42,
      { pr: LIFE, trains: TRAINS },
      null,
      'acme/shop',
    )!;
    expect(timeline).toMatchObject({
      subject: 'pr:42',
      n: 42,
      title: 'Add a widget',
      role: 'platform',
      url: 'https://github.com/acme/shop/pull/42',
      issues: [
        { n: 7, url: 'https://github.com/acme/shop/issues/7' },
        { n: 8, url: 'https://github.com/acme/shop/issues/8' },
      ],
    });
    expect(
      timeline.entries.map(({ kind, title }) => `${kind}: ${title}`),
    ).toEqual([
      'opened: First seen',
      'state: in CI',
      'ci: CI pending',
      'state: red',
      'ci: CI failure',
      'note: Note from platform',
      'review: G5 CHANGES · round 1',
      'state: in review',
      'ci: CI success',
      'review: G5 APPROVE · round 2',
      'state: ready',
      'queue: Held from the queue',
      'queue: Queue blockers cleared',
      'state: in a train',
      'train: In Train 232',
      'train: Train 232 in CI',
      'train: Train 232 red',
      'train: Train 232 landed',
      'landed: Landed',
    ]);
    const entry = (title: string) =>
      timeline.entries.find((one) => one.title === title)!;
    expect(entry('First seen').detail).toBe('Branch platform/issue-7');
    expect(entry('CI failure')).toMatchObject({
      mark: 'wrong',
      detail: 'Failed: unit tests, lint',
      url: 'https://github.com/acme/shop/actions/runs/9001',
      urlLabel: 'Run 9001',
    });
    // Each round once, with its findings; the G5 text where it says more than its word.
    expect(entry('G5 CHANGES · round 1')).toMatchObject({
      mark: 'wrong',
      detail: 'On aaaaaaaa',
      findings: { new: 2, repeat: 0, missed: 0 },
      text: 'Two findings: the cache key and the retry.',
    });
    expect(entry('G5 APPROVE · round 2')).toMatchObject({
      mark: 'done',
      findings: { new: 0, repeat: 0, missed: 1 },
    });
    expect(entry('Held from the queue')).toMatchObject({
      mark: 'blocked',
      detail: 'hold label',
    });
    expect(entry('Train 232 red')).toMatchObject({
      detail: 'Failed: e2e tests',
      url: 'https://github.com/acme/shop/actions/runs/9100',
    });
    // Landed when it merged, not when the collector saw it.
    expect(entry('Landed')).toMatchObject({
      at: at(48),
      mark: 'done',
      detail: 'Train 232',
    });
    expect(entry('Note from platform').detail).toBe('Fixing the lint');
  });

  test('links nothing for a repository that is not an owner/repo', () => {
    for (const repository of [
      undefined,
      'not a repo',
      'a/b/c',
      'https://evil.example/x',
      '../shop',
      'acme/..',
      './shop',
    ]) {
      const timeline = buildTimeline(
        42,
        { pr: LIFE, trains: TRAINS },
        null,
        repository,
      )!;
      expect(timeline.url).toBeUndefined();
      expect(timeline.issues.every((issue) => issue.url === undefined)).toBe(
        true,
      );
      expect(timeline.entries.every((entry) => entry.url === undefined)).toBe(
        true,
      );
    }
  });

  test('is nothing for a pull request nothing recorded', () => {
    expect(buildTimeline(43, { pr: [], trains: [] }, null)).toBeNull();
  });

  test('names only a pull request subject', () => {
    expect(prNumber('pr:42')).toBe(42);
    for (const subject of [
      'pr:',
      'pr:4a',
      'issue:42',
      'pr:42 ',
      'pr:1234567890',
      'pr:0',
      'pr:042',
    ])
      expect(prNumber(subject)).toBeNull();
  });

  test('takes a repository only as owner/name with no dot segment', () => {
    expect(validRepository('acme/shop')).toBe('acme/shop');
    expect(validRepository('acme/shop.site')).toBe('acme/shop.site');
    for (const repository of ['../shop', 'acme/..', './shop', 'acme/.', '..'])
      expect(validRepository(repository)).toBeUndefined();
  });

  test('links a run only by a positive whole id, and reads fields of the wrong type as absent', () => {
    const events: FactoryEvent[] = [
      { ts: at(0), op: 'set', subject: 'pr:5', state: 'ci', fields: {} },
      ...[-1, 1.5, 'NaN', '1e3', Infinity, '0', 2 ** 60].map(
        (run, i): FactoryEvent => ({
          ts: at(i + 1),
          op: 'set',
          subject: 'pr:5',
          fields: { ci: i % 2 ? 'failure' : 'success', failed: { run } },
        }),
      ),
      {
        ts: at(20),
        op: 'set',
        subject: 'pr:5',
        fields: {
          ci: 'pending',
          failed: null,
          headReviews: [null, 'G5', [1], { head: 7, reviewer: 3, at: false }],
        },
      },
    ];
    const timeline = buildTimeline(
      5,
      { pr: events, trains: [] },
      null,
      'acme/shop',
    )!;
    expect(timeline.entries.filter((entry) => entry.url)).toEqual([]);
    const review = timeline.entries.find((entry) => entry.kind === 'review')!;
    expect(review).toMatchObject({ title: 'Review verdict', at: at(20) });
    expect(review.detail).toBeUndefined();
  });
});

describe('reading a pull request’s events from the log', () => {
  test('skips lines that are not events, and reads a train line that also names the pull request', async () => {
    const dir = testTempDir('timeline-log-');
    const log = join(dir, 'events.jsonl');
    writeFileSync(
      log,
      [
        // JSON that matches the quick look but is not an event.
        'null',
        '[{"subject":"pr:5"}]',
        '{"fields":{"subject":"train:1"},"ts":"x","op":"set"}',
        '{"subject":5,"ts":"x","op":"set","note":"\\"subject\\":\\"pr:5\\""}',
        '{"ts":1,"op":"set","subject":"pr:5"}',
        // An event whose optional text is not text: kept, without it.
        JSON.stringify({
          ts: at(0),
          op: 'note',
          subject: 'pr:5',
          by: 7,
          note: 'Hi',
          fields: [1],
        }),
        // A train event whose fields name the pull request's subject too.
        JSON.stringify({
          ts: at(1),
          op: 'set',
          subject: 'train:9',
          state: 'ci',
          fields: { members: [5], why: { subject: 'pr:5' } },
        }),
      ].join('\n') + '\n',
    );
    const read = await readTaskEvents(log, 5);
    expect(read.pr).toEqual([
      { ts: at(0), op: 'note', subject: 'pr:5', note: 'Hi' },
    ]);
    expect(read.trains.map((event) => event.subject)).toEqual(['train:9']);
    const timeline = buildTimeline(5, read, null)!;
    expect(timeline.entries.map((entry) => entry.title)).toEqual([
      'Note from a session',
      'Train 9 in CI',
    ]);
  });
});

describe('reading a pull request’s events from the log, in order', () => {
  test('takes its own events and those of the trains that carried it, however they end', async () => {
    const dir = testTempDir('timeline-log-');
    const log = join(dir, 'events.jsonl');
    const other: FactoryEvent[] = [
      { ts: at(1), op: 'set', subject: 'pr:420', state: 'ci' },
      { ts: at(2), op: 'set', subject: 'pr:4', state: 'ci' },
      {
        ts: at(3),
        op: 'set',
        subject: 'train:231',
        state: 'ci',
        fields: { members: [41, 420] },
      },
      { ts: at(4), op: 'set', subject: 'train:231', state: 'landed' },
    ];
    const lines = [
      ...other,
      ...LIFE.slice(0, 6),
      ...TRAINS.slice(0, 2),
      LIFE[6]!,
      ...TRAINS.slice(2),
      LIFE[7]!,
    ];
    writeFileSync(
      log,
      lines
        // Every other line spaced, as JSON written by hand or another tool may be.
        .map((event, i) =>
          i % 2
            ? JSON.stringify(event, null, 1).replace(/\n/g, '')
            : JSON.stringify(event),
        )
        .join('\n') + '\nnot json\n',
    );
    const read = await readTaskEvents(log, 42);
    expect(read.pr).toEqual(LIFE);
    expect(read.trains).toEqual(TRAINS);
  });

  test('is empty when there is no log yet', async () => {
    const dir = testTempDir('timeline-log-');
    expect(await readTaskEvents(join(dir, 'missing.jsonl'), 42)).toEqual({
      pr: [],
      trains: [],
    });
  });
});

describe('/api/task', () => {
  let dashboard: Dashboard | undefined;
  afterEach(async () => {
    await dashboard?.close();
    dashboard = undefined;
  });

  let log = '';
  async function serve() {
    const dir = testTempDir('timeline-http-');
    log = join(dir, 'events.jsonl');
    writeFixture(dir, false, 'tonight');
    appendFileSync(
      join(dir, 'events.jsonl'),
      [...LIFE, ...TRAINS]
        .map((event) => JSON.stringify({ v: 1, ...event }))
        .join('\n') + '\n',
    );
    const store = new Store({
      statePath: join(dir, 'state.json'),
      logPath: log,
      timeZone: 'America/Los_Angeles',
      now: () => NOW,
      repository: 'acme/shop',
    });
    dashboard = createDashboard({
      store,
      access: {
        ownerLogin: 'owner@example.com',
        tailnetHost: 'mac.example.ts.net',
        localPort: 0,
      },
      publicDir: join(import.meta.dirname, '../public'),
      bundle,
      pollMs: 50,
      heartbeatMs: 60_000,
    });
    return dashboard.listen({ local: 0, tailnet: 0 });
  }
  const get = (port: number, path: string, headers?: Record<string, string>) =>
    new Promise<{ status: number; type?: string; body: string }>(
      (done, fail) => {
        request({ host: '127.0.0.1', port, path, headers }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () =>
            done({
              status: res.statusCode!,
              type: res.headers['content-type'],
              body,
            }),
          );
        })
          .on('error', fail)
          .end();
      },
    );

  test('answers a pull request’s timeline, read from the log', async () => {
    const port = (await serve()).local;
    const answer = await get(port, '/api/task?subject=pr:42');
    expect(answer.status).toBe(200);
    expect(answer.type).toBe('application/json; charset=utf-8');
    const timeline = JSON.parse(answer.body);
    expect(timeline).toMatchObject({
      n: 42,
      title: 'Add a widget',
      url: 'https://github.com/acme/shop/pull/42',
    });
    expect(timeline.entries.at(-1)).toMatchObject({
      kind: 'landed',
      at: at(48),
    });
  });

  test('refuses anything but a pull request, and says when nothing is recorded', async () => {
    const port = (await serve()).local;
    for (const subject of ['', 'issue:7', 'pr:abc', 'pr:42%0A'])
      expect((await get(port, `/api/task?subject=${subject}`)).status).toBe(
        400,
      );
    const none = await get(port, '/api/task?subject=pr:99999');
    expect(none.status).toBe(404);
    expect(JSON.parse(none.body).error).toBe('Nothing is recorded on #99999.');
  });

  test('reads for the owner only on the tailnet, and for this Mac only on the local port', async () => {
    const ports = await serve();
    const path = '/api/task?subject=pr:42';
    const owner = {
      Host: 'mac.example.ts.net',
      'Tailscale-User-Login': 'owner@example.com',
    };
    expect((await get(ports.tailnet, path, owner)).status).toBe(200);
    expect(
      (
        await get(ports.tailnet, path, {
          ...owner,
          'Tailscale-User-Login': 'guest@example.com',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await get(ports.tailnet, path, {
          ...owner,
          Host: 'other.example.ts.net',
        })
      ).status,
    ).toBe(421);
    expect((await get(ports.local, path, owner)).status).toBe(421);
  });

  test('says so with a fixed message when the log cannot be read', async () => {
    const port = (await serve()).local;
    // Read at start; unreadable when the owner opens a timeline.
    chmodSync(log, 0);
    const answer = await get(port, '/api/task?subject=pr:42');
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.body)).toEqual({
      error: 'The event log could not be read. Try again.',
    });
  });
});
