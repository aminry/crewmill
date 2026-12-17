import {
  appendFileSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { get, request } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { writeFixture } from '../fixture.ts';
import { CSP, createDashboard, type Dashboard } from '../src/http.ts';
import { logIdOf } from '../src/log.ts';
import { RECENT_EVENTS, Store } from '../src/store.ts';
import { NOW } from './fixtures/tonight.ts';
import type { Variant } from './fixtures/variants.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';

const here = import.meta.dirname;
let dir: string;
let dashboard: Dashboard;
let ports: { local: number; tailnet: number };

async function start(
  options: { ownerLogin?: string; fixture?: boolean; variant?: Variant } = {},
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
    access: {
      ownerLogin: options.ownerLogin,
      tailnetHost: 'mac.example.ts.net',
      localPort: 0,
    },
    publicDir: join(here, '../public'),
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
  const messages: { version: number; log: string; brief: string }[] = [];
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
            if (block.includes('event: views') && data)
              messages.push(JSON.parse(data.slice(6)));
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
    expect(res.body).toContain('3 things need you.');
    expect(res.body).toMatch(/<body data-view="brief" data-version="\d+">/);
  });

  test('gives every view as JSON for the poll, and the raw state', async () => {
    await start();
    const views = JSON.parse((await call('/api/views')).body);
    expect(Object.keys(views).sort()).toEqual([
      'brief',
      'fresh',
      'landing',
      'log',
      'needs',
      'plan',
      'version',
    ]);
    expect(views.needs).toBe(3);
    const state = JSON.parse((await call('/api/state')).body);
    expect(state.v).toBe(1);
    expect(state.log_offset).toBe(statSync(join(dir, 'events.jsonl')).size);
  });

  test('says there is no data yet before Platform writes any', async () => {
    await start({ fixture: false });
    expect((await call('/')).body).toContain('No data yet.');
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
    const css = await call('/assets/dashboard.css');
    expect(css.status).toBe(200);
    expect(css.body).toBe(
      readFileSync(join(here, '../public/dashboard.css'), 'utf8'),
    );
    const again = await call('/assets/dashboard.css', {
      headers: { 'If-None-Match': String(css.headers.etag) },
    });
    expect(again.status).toBe(304);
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
    expect(sse.messages[0]!.brief).toContain('3 things need you.');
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
    expect(body).not.toContain('Bulk 19<');
  });
});

test('the Log keeps what matters to the owner when the plan seeding floods the log', async () => {
  await start({ variant: 'collector' });
  const { log } = JSON.parse((await call('/api/views')).body);
  expect(log).toContain('Deploy 4j: 209388c6');
  expect(log).toContain('Staging runs 47196754');
  expect(log).not.toContain('task 1');
  expect(log).not.toMatch(/>idle</);
});
