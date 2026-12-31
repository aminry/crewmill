import { Worker } from 'node:worker_threads';
import type { Alerts } from '../src/alerts.ts';
import { execFileSync } from 'node:child_process';
import { open } from 'node:fs/promises';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { get, request } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { writeFixture } from '../fixture.ts';
import { CSP, createDashboard, type Dashboard } from '../src/http.ts';
import { logIdOf } from '../src/log.ts';
import { RECENT_EVENTS, Store } from '../src/store.ts';
import { NOW } from './fixtures/tonight.ts';
import type { Variant } from './fixtures/variants.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { bundle } from './bundle.ts';

vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  return { ...fs, watch: vi.fn(fs.watch) };
});

const here = import.meta.dirname;
let dir: string;
let dashboard: Dashboard;
let ports: { local: number; tailnet: number };

async function start(
  options: {
    background?: boolean;
    ownerLogin?: string;
    fixture?: boolean;
    variant?: Variant;
  } = {},
) {
  if (options.fixture !== false)
    writeFixture(dir, false, options.variant ?? 'tonight');
  const store = new Store({
    statePath: join(dir, 'state.json'),
    logPath: join(dir, 'events.jsonl'),
    timeZone: 'America/Los_Angeles',
    now: () => NOW,
  });
  dashboard = createDashboard({
    store,
    background: options.background,
    access: {
      ownerLogin: options.ownerLogin,
      tailnetHost: 'mac.example.ts.net',
      localPort: 0,
    },
    publicDir: join(here, '../public'),
    bundle,
    pollMs: 50,
    heartbeatMs: 60_000,
  });
  ports = await dashboard.listen({ local: 0, tailnet: 0 });
}

function call(
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    port?: number;
  } = {},
) {
  return new Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }>((done, fail) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: init.port ?? ports.local,
        path,
        method: init.method ?? 'GET',
        headers: init.headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () =>
          done({ status: res.statusCode!, headers: res.headers, body }),
        );
      },
    );
    req.on('error', fail);
    req.end();
  });
}

/** Opens the stream and collects its `views` messages. */
function stream() {
  const messages: { version: number; log: string; needs: number }[] = [];
  let close = () => {};
  const opened = new Promise<void>((ready, fail) => {
    const req = get(
      { host: '127.0.0.1', port: ports.local, path: '/api/stream' },
      (res) => {
        expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = block
              .split('\n')
              .find((line) => line.startsWith('data: '));
            if (block.includes('event: views') && data) {
              const views = JSON.parse(data.slice(6));
              // The Log's lines as one text, to find a note in it.
              messages.push({ ...views, log: JSON.stringify(views.log) });
            }
          }
          ready();
        });
      },
    );
    req.on('error', fail);
    close = () => req.destroy();
  });
  return { messages, opened, close: () => close() };
}

async function until(check: () => boolean, ms = 3000) {
  const stop = Date.now() + ms;
  while (!check()) {
    if (Date.now() > stop) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const event = (n: number, note: string) =>
  JSON.stringify({
    v: 1,
    ts: '2026-12-01T10:54:50Z',
    by: 'design:ed4538f3',
    op: 'note',
    subject: 'pr:1397',
    note: `${note} ${n}`,
  }) + '\n';

beforeEach(() => {
  dir = testTempDir('dash-http-');
});
afterEach(async () => {
  await dashboard?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the page and the API', () => {
  test('serves the page with its security headers', async () => {
    await start();
    const res = await call('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['content-security-policy']).toBe(CSP);
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['cache-control']).toBe('no-store');
    // The page is the app's shell with its first views in the boot block.
    expect(res.body).toContain('<script type="module" src="/assets/app.js?v=');
    const boot = JSON.parse(
      /<script type="application\/json" id="boot">(.*?)<\/script>/s.exec(
        res.body,
      )![1]!,
    );
    expect(boot.views.needs).toBe(3);
    expect(boot.views.asks).toHaveLength(3);
    expect(boot.views.interactive).toBe(false);
    expect(boot.config.listener).toBe('local');
  });

  test('gives every view as JSON for the poll, and the raw state', async () => {
    await start();
    const views = JSON.parse((await call('/api/views')).body);
    expect(Object.keys(views).sort()).toEqual([
      'analytics',
      'asks',
      'fresh',
      'generatedAt',
      'interactive',
      'log',
      'model',
      'needs',
      'now',
      'stale',
      'status',
      'tasks',
      'timeZone',
      'truth',
      'version',
    ]);
    expect(
      views.model.rail.map((lane: { label: string }) => lane.label),
    ).toEqual([
      'Review',
      'Approved',
      'Checks',
      'In a train',
      'Main',
      'Staging',
      'Production',
    ]);
    expect(views.analytics.asOf).toBe(new Date(NOW).toISOString());
    expect(views.analytics.landings).toEqual(expect.any(Array));
    expect(views.analytics.checkBuckets).toEqual(expect.any(Array));
    expect(views.analytics.checks).toBeUndefined();
    expect(views.tasks.generatedAt).toBe(views.generatedAt);
    expect(views.tasks.rows).toEqual(expect.any(Array));
    expect(views.needs).toBe(3);
    const state = JSON.parse((await call('/api/state')).body);
    expect(state.v).toBe(1);
    expect(state.log_offset).toBe(statSync(join(dir, 'events.jsonl')).size);
  });

  test('the poll adds a listed session and drops it after archive', async () => {
    await start();
    const path = join(dir, 'state.json');
    const snapshot = JSON.parse((await call('/api/state')).body);
    const id = 'abcdef12-0000-4000-8000-000000000001';
    const fields = { session_details: [{ id, status: 'running', cost: 0.5 }] };
    snapshot.subjects['agent:lead'] = { kind: 'agent', id: 'lead', fields };
    writeFileSync(path, JSON.stringify(snapshot));
    dashboard.refresh();
    expect(JSON.parse((await call('/api/views')).body).agents).toMatchObject([
      { id, role: 'lead', status: 'running', cost: 0.5 },
    ]);
    delete snapshot.subjects['agent:lead'].fields.session_details;
    writeFileSync(path, JSON.stringify(snapshot));
    dashboard.refresh();
    expect(JSON.parse((await call('/api/views')).body)).not.toHaveProperty(
      'agents',
    );
  });

  test('says there is no data yet before Platform writes any', async () => {
    await start({ fixture: false });
    const views = JSON.parse((await call('/api/views')).body);
    expect([views.status, views.model]).toEqual(['empty', null]);
    expect((await call('/api/state')).status).toBe(503);
  });

  test('is read-only and has no other routes', async () => {
    await start();
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'])
      expect((await call('/api/views', { method })).status).toBe(405);
    expect((await call('/api/answer')).status).toBe(404);
    expect((await call('/../../etc/passwd')).status).toBe(404);
    expect((await call('/assets/../server.ts')).status).toBe(404);
  });

  test('serves the allowlisted assets with an ETag', async () => {
    await start();
    const css = await call('/assets/app.css');
    expect(css.status).toBe(200);
    expect(css.body).toBe(bundle.css.toString('utf8'));
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8');
    const again = await call('/assets/app.css', {
      headers: { 'If-None-Match': String(css.headers.etag) },
    });
    expect(again.status).toBe(304);
    const js = await call('/assets/app.js');
    expect([js.status, js.headers['content-type']]).toEqual([
      200,
      'text/javascript; charset=utf-8',
    ]);
    expect(js.body).toBe(bundle.js.toString('utf8'));
    // The scripts the page had before the app are gone.
    for (const old of ['/assets/client.js', '/assets/dashboard.css'])
      expect((await call(old)).status).toBe(404);
    for (const path of ['/fonts/display.woff2', '/fonts/inter-tight.woff2']) {
      const font = await call(path);
      expect([font.status, font.headers['content-type']]).toEqual([
        200,
        'font/woff2',
      ]);
    }
  });

  test('the tailnet port reads only for the owner through Serve', async () => {
    await start({ ownerLogin: 'owner@example.com' });
    const serve = {
      Host: 'mac.example.ts.net',
      'Tailscale-User-Login': 'owner@example.com',
    };
    expect(
      (await call('/healthz', { port: ports.tailnet, headers: serve })).status,
    ).toBe(404);
    expect(
      (
        await call('/healthz', {
          port: ports.tailnet,
          headers: { ...serve, 'Tailscale-User-Login': 'guest@example.com' },
        })
      ).status,
    ).toBe(403);
    expect((await call('/healthz', { headers: serve })).status).toBe(421);
    expect((await call('/healthz', { method: 'POST' })).status).toBe(405);
    expect(
      (
        await call(
          '/api/analytics/checks?from=2026-12-01T00:00:00Z&until=2026-12-02T00:00:00Z',
          {
            port: ports.tailnet,
            headers: { ...serve, 'Tailscale-User-Login': 'guest@example.com' },
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          '/api/analytics/checks?from=2026-12-01T00:00:00Z&until=2026-12-02T00:00:00Z',
          { port: ports.tailnet, headers: serve },
        )
      ).status,
    ).toBe(200);
    expect(
      (await call('/api/analytics/checks?from=bad&until=2026-12-02T00:00:00Z'))
        .status,
    ).toBe(400);
    expect(
      (
        await call(
          '/api/analytics/checks?from=2026-12-02T00:00:00Z&until=2026-12-01T00:00:00Z',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          '/api/analytics/checks?from=2026-12-01T00:00:00Z&until=2026-12-02T00:00:00Z&limit=0',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          '/api/analytics/checks?from=2026-12-01T00:00:00Z&until=2026-12-02T00:00:00Z&project=missing',
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          '/api/analytics/checks?from=2026-12-01T00:00:00Z&until=2026-12-02T00:00:00Z',
          { method: 'POST' },
        )
      ).status,
    ).toBe(405);
    expect(
      (await call('/', { port: ports.tailnet, headers: serve })).status,
    ).toBe(200);
    expect(
      (
        await call('/api/state', {
          port: ports.tailnet,
          headers: { ...serve, 'Tailscale-User-Login': 'guest@example.com' },
        })
      ).status,
    ).toBe(403);
    expect((await call('/', { port: ports.tailnet })).status).toBe(421);
    // And the local port refuses the tailnet's Host.
    expect((await call('/', { headers: serve })).status).toBe(421);
  });
});

describe('the stream', () => {
  test('sends the views at once, then each new event as it is written', async () => {
    await start();
    const sse = stream();
    await sse.opened;
    await until(() => sse.messages.length >= 1);
    expect(sse.messages[0]!.needs).toBe(3);
    appendFileSync(join(dir, 'events.jsonl'), event(1, 'Shard 4 started'));
    dashboard.refresh();
    await until(() =>
      sse.messages.some((m) => m.log.includes('Shard 4 started 1')),
    );
    const last = sse.messages.at(-1)!;
    expect(last.version).toBeGreaterThan(sse.messages[0]!.version);
    // The new event comes first, and nothing is repeated.
    expect(last.log.indexOf('Shard 4 started 1')).toBeLessThan(
      last.log.indexOf('CI shard 3 of 4 passed'),
    );
    expect(last.log.match(/CI shard 3 of 4 passed/g)).toHaveLength(1);
    sse.close();
    await until(() => dashboard.streams === 0);
  });

  test('a line still being written waits for its newline', async () => {
    await start();
    const path = join(dir, 'events.jsonl');
    const line = event(2, 'Half written');
    appendFileSync(path, line.slice(0, 30));
    dashboard.refresh();
    expect((await call('/api/views')).body).not.toContain('Half written');
    appendFileSync(path, line.slice(30));
    dashboard.refresh();
    expect((await call('/api/views')).body).toContain('Half written 2');
  });

  test('a rotated log starts the Log again from the new file', async () => {
    await start();
    const path = join(dir, 'events.jsonl');
    writeFileSync(join(dir, 'next.jsonl'), event(3, 'After rotation'));
    renameSync(join(dir, 'next.jsonl'), path);
    dashboard.refresh();
    const body = (await call('/api/views')).body;
    expect(body).toContain('After rotation 3');
    expect(body).not.toContain('CI shard 3 of 4 passed');
  });

  test('a new snapshot on the same log keeps the events already shown', async () => {
    await start();
    const path = join(dir, 'events.jsonl');
    appendFileSync(path, event(4, 'Kept'));
    dashboard.refresh();
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    state.log_offset = statSync(path).size;
    state.log_id = logIdOf(statSync(path).ino);
    state.generated_at = '2026-12-01T10:56:00Z';
    writeFileSync(join(dir, 'state.tmp'), JSON.stringify(state));
    renameSync(join(dir, 'state.tmp'), join(dir, 'state.json'));
    dashboard.refresh();
    const body = (await call('/api/views')).body;
    expect(body.match(/Kept 4/g)).toHaveLength(1);
    expect(body).toContain('CI shard 3 of 4 passed');
  });

  test('keeps only the most recent events', async () => {
    await start();
    const path = join(dir, 'events.jsonl');
    let lines = '';
    for (let n = 0; n < RECENT_EVENTS + 20; n++) lines += event(n, 'Bulk');
    appendFileSync(path, lines);
    dashboard.refresh();
    const body = (await call('/api/views')).body;
    expect(body).toContain(`Bulk ${RECENT_EVENTS + 19}`);
    expect(body).not.toContain('Bulk 19"');
  });
});

test('the Log keeps what matters to the owner when the plan seeding floods the log', async () => {
  await start({ variant: 'collector' });
  const log = JSON.stringify(JSON.parse((await call('/api/views')).body).log);
  expect(log).toContain('Deploy 4j: 209388c6');
  expect(log).toContain('Staging runs 47196754');
  expect(log).not.toContain('task 1');
  expect(log).not.toMatch(/"word":"idle"/);
});

test('answers during the initial background read and streams the finished views', async () => {
  // Hold the worker in readFileSync until both HTTP requests have returned.
  writeFixture(dir, false, 'tonight');
  const state = join(dir, 'state.json');
  const content = readFileSync(state);
  rmSync(state);
  execFileSync('mkfifo', [state]);
  await start({ background: true, fixture: false });
  const page = await call('/');
  const health = await call('/healthz');
  const deadline = vi
    .spyOn(performance, 'now')
    .mockReturnValue(performance.now() + 31_000);
  let stalled;
  try {
    stalled = await call('/healthz');
  } finally {
    deadline.mockRestore();
  }
  const feed = stream();
  await feed.opened;
  try {
    const writer = await open(state, 'w');
    // Later polls read the normal file.
    rmSync(state);
    writeFileSync(state, content);
    await writer.writeFile(content);
    await writer.close();
    expect(page.status).toBe(200);
    expect(page.body).toContain('Loading dashboard');
    expect(health.status).toBe(204);
    expect(stalled.status).toBe(503);
    await until(() => feed.messages.some((m) => m.version > 1), 10000);
    expect(JSON.parse((await call('/api/views')).body).status).toBe('ok');
  } finally {
    feed.close();
  }
});

test('unchanged polls skip the model until a clock tick', () => {
  writeFixture(dir, false, 'tonight');
  const store = new Store({
    statePath: join(dir, 'state.json'),
    logPath: join(dir, 'events.jsonl'),
    timeZone: 'UTC',
    now: () => NOW,
  });
  store.refresh();
  const model = store.model;
  expect(model).toBeTruthy();
  expect(store.refresh()).toBe(false);
  expect(store.model).toBe(model);
  store.refresh(true);
  expect(store.model).not.toBe(model);
});

test('read errors turn health red and retry from a clean cursor', async () => {
  writeFixture(dir, false, 'tonight');
  const log = join(dir, 'events.jsonl');
  renameSync(log, log + '.saved');
  mkdirSync(log);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  await start({ background: true, fixture: false });
  const feed = stream();
  await feed.opened;
  try {
    await until(() => feed.messages.some((m) => m.version === 2), 10000);
    expect((await call('/healthz')).status).toBe(503);
    expect(JSON.parse((await call('/api/views')).body).status).toBe('error');
    rmSync(log, { recursive: true });
    renameSync(log + '.saved', log);
    dashboard.refresh();
    await until(() => feed.messages.some((m) => m.version > 2), 10000);
    expect((await call('/healthz')).status).toBe(204);
    expect(JSON.parse((await call('/api/views')).body).status).toBe('ok');

    const recovered = JSON.parse((await call('/api/views')).body) as {
      version: number;
    };
    renameSync(log, log + '.saved');
    mkdirSync(log);
    dashboard.refresh();
    await until(
      () => feed.messages.some((m) => m.version > recovered.version),
      10000,
    );
    expect((await call('/healthz')).status).toBe(503);
    expect(JSON.parse((await call('/api/views')).body)).toMatchObject({
      status: 'error',
      version: recovered.version + 1,
    });
    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors.mock.calls[0]![0]).toContain('default');
    expect(errors.mock.calls[0]![0]).toContain('EISDIR');
    rmSync(log, { recursive: true });
    renameSync(log + '.saved', log);
    dashboard.refresh();
    await until(
      () => feed.messages.some((m) => m.version > recovered.version + 1),
      10000,
    );
    expect((await call('/healthz')).status).toBe(204);
    expect(JSON.parse((await call('/api/views')).body).status).toBe('ok');
    expect(errors).toHaveBeenCalledTimes(2);
  } finally {
    errors.mockRestore();
    feed.close();
  }
});

test('only a changed project is woken and a reader exit recovers on the next poll', async () => {
  const announce = vi.fn();
  const alerts = { announce, announceDeskLimit: vi.fn() } as unknown as Alerts;
  const projects = ['one', 'two'].map((id) => {
    const home = join(dir, id);
    mkdirSync(home);
    writeFixture(home, false, 'tonight');
    return {
      id,
      store: new Store({
        statePath: join(home, 'state.json'),
        logPath: join(home, 'events.jsonl'),
        timeZone: 'UTC',
        now: () => NOW,
      }),
    };
  });
  // A host can deliver fixture creation events for both homes well after
  // listen(). Drive the registered callbacks with just the changes under test.
  const watches = vi.mocked(watch).mockClear();
  const one = join(dir, 'one');
  dashboard = createDashboard({
    projects,
    background: true,
    alerts,
    access: { localPort: 0 },
    publicDir: join(here, '../public'),
    bundle,
    watchDir: one + '/',
    watchDirs: [one, join(dir, 'two')],
    pollMs: 60000,
    tickMs: 60000,
  });
  expect(announce).not.toHaveBeenCalled();
  ports = await dashboard.listen({ local: 0, tailnet: 0 });
  expect(watches.mock.calls.map(([path]) => path)).toEqual([
    one,
    join(dir, 'two'),
  ]);
  for (const result of watches.mock.results) {
    if (result.type === 'return') result.value.close();
  }
  const notify = watches.mock.calls[0]![1];
  await until(() => projects.every((p) => p.store.model), 10000);
  expect(announce).toHaveBeenCalledTimes(1);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const posts = vi.spyOn(Worker.prototype, 'postMessage');
  try {
    writeFileSync(join(one, 'unrelated'), 'noise');
    notify('rename', 'unrelated');
    expect(posts).not.toHaveBeenCalled();
    appendFileSync(join(one, 'events.jsonl'), event(123, 'Only one'));
    notify('change', 'events.jsonl');
    await until(() => projects[0]!.store.version > 2, 10000);
    expect(new Set(posts.mock.contexts).size).toBe(1);
    expect(projects[1]!.store.version).toBe(2);
    const reader = posts.mock.contexts[0]! as Worker;
    reader.emit('error', new Error('test reader failed'));
    expect((await call('/healthz')).status).toBe(503);
    await reader.terminate();
    expect((await call('/healthz')).status).toBe(503);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]![0]).toContain('one');
    expect(errors.mock.calls[0]![0]).toContain('test reader failed');

    const version = projects[0]!.store.version;
    dashboard.refresh();
    await until(() => projects[0]!.store.version > version, 10000);
    expect((await call('/healthz')).status).toBe(204);
    expect(projects[0]!.store.snapshot.status).toBe('ok');
    const other = posts.mock.contexts.at(-1)! as Worker;
    const code = await other.terminate();
    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors.mock.calls[1]![0]).toContain(
      `worker exited with code ${code}`,
    );
    dashboard.refresh();
    await until(() => projects[1]!.store.snapshot.status === 'ok', 10000);
    dashboard.refresh();
    const first = posts.mock.contexts.at(-2)! as Worker;
    first.emit('message', { failure: 'test read failed' });
    first.emit('message', { failure: 'retry failed' });
    expect(errors).toHaveBeenCalledTimes(3);
    expect(errors.mock.calls[2]![0]).toContain('test read failed');
    const next = posts.mock.contexts.at(-1)! as Worker;
    const closing = dashboard.close();
    const count = announce.mock.calls.length;
    next.emit('message', { snapshot: { status: 'empty' }, model: null });
    await closing;
    expect(announce).toHaveBeenCalledTimes(count);
    expect(projects[1]!.store.snapshot.status).toBe('ok');
  } finally {
    errors.mockRestore();
    posts.mockRestore();
  }
});
