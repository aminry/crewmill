// The setup page's routes: the page, its view for the script, and the
// same-origin refresh that reads the plan again.
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { writeFixture } from '../fixture.ts';
import type { IncomingMessage } from 'node:http';
import {
  CSP,
  createDashboard,
  exactOrigin,
  type Dashboard,
} from '../src/http.ts';
import { SetupPlans, type PlanRunResult } from '../src/setup-plan.ts';
import { Store } from '../src/store.ts';
import { NOW } from './fixtures/tonight.ts';
import { SETUP_PLAN } from './fixtures/setup-plan.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { bundle } from './bundle.ts';
import { appOf, bootOf, setupHtml } from './page.tsx';

const here = import.meta.dirname;
let dashboard: Dashboard | undefined;
let port = 0;

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

function storeIn(dir: string) {
  writeFixture(dir);
  return new Store({
    statePath: join(dir, 'state.json'),
    logPath: join(dir, 'events.jsonl'),
    timeZone: 'America/Los_Angeles',
    now: () => NOW,
  });
}

/** A plan run the test ends by hand, and how many runs started. */
function heldRun() {
  const pending: ((result: PlanRunResult) => void)[] = [];
  return {
    pending,
    run: () =>
      new Promise<PlanRunResult>((resolve) => {
        pending.push(resolve);
      }),
  };
}

let tailnetPort = 0;
const OWNER = 'owner@example.com';
const TAILNET_ORIGIN = 'https://mac.example.ts.net';

async function start(
  projects: { id: string; setup?: SetupPlans }[],
  tailnet = false,
): Promise<void> {
  const root = testTempDir('dash-setup-');
  dashboard = createDashboard({
    projects: projects.map(({ id, setup }) => ({
      id,
      store: storeIn(join(root, id || 'one')),
      ...(setup ? { setup } : {}),
    })),
    access: tailnet
      ? { localPort: 0, ownerLogin: OWNER, tailnetHost: 'mac.example.ts.net' }
      : { localPort: 0 },
    ...(tailnet ? { tailnetOrigin: TAILNET_ORIGIN } : {}),
    publicDir: join(here, '../public'),
    bundle,
    pollMs: 60_000,
    heartbeatMs: 60_000,
  });
  ({ local: port, tailnet: tailnetPort } = await dashboard.listen({
    local: 0,
    tailnet: 0,
  }));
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
        port: init.port ?? port,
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

const sameOrigin = () => ({ Origin: `http://127.0.0.1:${port}` });
const refresh = (headers: Record<string, string> = sameOrigin()) =>
  call('/api/setup/refresh', { method: 'POST', headers });

const plans = (run: () => Promise<PlanRunResult>) =>
  new SetupPlans({ repo: 'example/shop', run, now: () => NOW });

describe('the setup page', () => {
  test('is served with the dashboard’s headers and linked from its bar', async () => {
    const held = heldRun();
    await start([{ id: '', setup: plans(held.run) }]);
    const page = await call('/setup');
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['content-security-policy']).toBe(CSP);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(bootOf(page.body).config.setup).toBe(true);
    expect(JSON.parse((await call('/api/setup')).body).state).toBe('unread');
    // Opening the page reads nothing: only the page's own POST does.
    expect(held.pending).toHaveLength(0);
    const app = appOf((await call('/')).body);
    expect(app).toContain('href="/setup"');
    // One project: no select, and the brand keeps its name.
    expect(app).toContain('<header class="bar">');
    expect(app).not.toContain('project-pick');
    const script = await call('/assets/app.js');
    expect(script.status).toBe(200);
    expect(script.headers['content-type']).toBe(
      'text/javascript; charset=utf-8',
    );
  });

  test('a same-origin refresh reads the plan once, and the view follows it', async () => {
    const held = heldRun();
    await start([{ id: '', setup: plans(held.run) }]);
    const started = await refresh();
    expect(started.status).toBe(202);
    expect(JSON.parse(started.body)).toMatchObject({ state: 'running' });
    // A second press while it reads joins the same read.
    expect((await refresh()).status).toBe(202);
    expect(held.pending).toHaveLength(1);

    held.pending[0]!({
      code: 0,
      stdout: JSON.stringify(SETUP_PLAN),
      stderr: '',
    });
    await new Promise((resolve) => setImmediate(resolve));
    const view = JSON.parse((await call('/api/setup')).body);
    expect(view.state).toBe('ok');
    const html = setupHtml(view);
    expect(html).toContain('class="sheet setup-step"');
    expect(html).toContain('data-state="ok"');
    expect(html).toContain('GitHub POST repos/example/shop/labels');

    // A failed read replaces the plan: the error shows, and no stale steps.
    expect((await refresh()).status).toBe(202);
    held.pending[1]!({
      code: 1,
      stdout: '',
      stderr: 'setup: gh is not logged in\n',
    });
    await new Promise((resolve) => setImmediate(resolve));
    const failed = JSON.parse((await call('/api/setup')).body);
    expect(failed.state).toBe('error');
    expect(setupHtml(failed)).toContain('setup: gh is not logged in');
    expect(setupHtml(failed)).not.toContain('setup-step');
  });

  test('refuses a refresh from any other page, and a GET does not read', async () => {
    const held = heldRun();
    await start([{ id: '', setup: plans(held.run) }]);
    expect((await refresh({})).status).toBe(403);
    expect((await refresh({ Origin: 'https://evil.example' })).status).toBe(
      403,
    );
    // Another local server's page has the same host name but not the port.
    expect((await refresh({ Origin: 'http://127.0.0.1:1' })).status).toBe(403);
    expect(
      (await refresh({ Origin: `https://127.0.0.1:${port}` })).status,
    ).toBe(403);
    expect((await call('/api/setup/refresh')).status).toBe(404);
    await call('/api/setup');
    expect(held.pending).toHaveLength(0);
  });

  test('on the tailnet, reads only for the owner from the configured origin', async () => {
    const held = heldRun();
    await start([{ id: '', setup: plans(held.run) }], true);
    const tailnet = (login: string, origin = TAILNET_ORIGIN) =>
      call('/api/setup/refresh', {
        method: 'POST',
        port: tailnetPort,
        headers: {
          Host: 'mac.example.ts.net',
          'Tailscale-User-Login': login,
          Origin: origin,
        },
      });
    expect((await tailnet('someone@example.com')).status).toBe(403);
    expect(
      (await tailnet(OWNER, 'https://mac.example.ts.net:9000')).status,
    ).toBe(403);
    expect(held.pending).toHaveLength(0);
    expect((await tailnet(OWNER)).status).toBe(202);
    expect(held.pending).toHaveLength(1);
    const headers = {
      Host: 'mac.example.ts.net',
      'Tailscale-User-Login': OWNER,
    };
    const page = await call('/setup', { port: tailnetPort, headers });
    expect(page.status).toBe(200);
    const view = await call('/api/setup', { port: tailnetPort, headers });
    expect(JSON.parse(view.body).state).toBe('running');
  });

  test('is per project, and missing where the project has no plan', async () => {
    const shop = heldRun();
    await start([{ id: 'shop', setup: plans(shop.run) }, { id: 'blog' }]);
    const page = await call('/setup?project=shop');
    expect(page.status).toBe(200);
    expect(bootOf(page.body).config.project).toBe('shop');
    expect(appOf(page.body, '/setup?project=shop')).toContain(
      '<option value="blog">blog (3 waiting)</option>',
    );
    expect(appOf((await call('/?project=shop')).body)).toContain(
      'href="/setup?project=shop"',
    );
    const blog = (await call('/?project=blog')).body;
    expect(bootOf(blog).config.setup).toBe(false);
    expect(appOf(blog)).not.toContain('href="/setup');
    expect((await call('/setup?project=blog')).status).toBe(404);
    expect((await call('/api/setup?project=blog')).status).toBe(404);
    expect((await call('/setup?project=nope')).status).toBe(404);
    expect((await refresh()).status).toBe(202);
    expect(
      (
        await call('/api/setup/refresh?project=blog', {
          method: 'POST',
          headers: sameOrigin(),
        })
      ).status,
    ).toBe(404);
    expect(shop.pending).toHaveLength(1);
  });
});

describe('the page’s own origin', () => {
  const req = (headers: Record<string, string>) =>
    ({ headers }) as unknown as IncomingMessage;
  test('on the tailnet, is the configured origin when there is one', () => {
    const origin = 'https://mac.example.ts.net:8445';
    expect(
      exactOrigin(
        'tailnet',
        req({ origin, host: 'mac.example.ts.net:8445' }),
        origin,
      ),
    ).toBe(true);
    expect(
      exactOrigin(
        'tailnet',
        req({
          origin: 'https://mac.example.ts.net:9000',
          host: 'mac.example.ts.net:9000',
        }),
        origin,
      ),
    ).toBe(false);
  });
  test('without one, is https on the host the request was sent to', () => {
    expect(
      exactOrigin(
        'tailnet',
        req({
          origin: 'https://mac.example.ts.net',
          host: 'mac.example.ts.net',
        }),
      ),
    ).toBe(true);
    expect(
      exactOrigin(
        'tailnet',
        req({
          origin: 'http://mac.example.ts.net',
          host: 'mac.example.ts.net',
        }),
      ),
    ).toBe(false);
    expect(exactOrigin('local', req({ host: '127.0.0.1:8796' }))).toBe(false);
  });
});
