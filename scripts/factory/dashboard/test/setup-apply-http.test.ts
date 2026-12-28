// Apply on the setup page, through the dashboard's routes: the button only on
// the tailnet page, the passkey routes only on the tailnet listener from its
// configured origin, and the outcome on the page.
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { writeFixture } from '../fixture.ts';
import { createDashboard, type Dashboard } from '../src/http.ts';
import {
  SetupApply,
  type ApplyRequest,
  type ApplyRunResult,
} from '../src/setup-apply.ts';
import { SetupPlans } from '../src/setup-plan.ts';
import { Store } from '../src/store.ts';
import { SETUP_PLAN } from './fixtures/setup-plan.ts';
import { NOW } from './fixtures/tonight.ts';
import { makeAssertion, makeKey, ORIGIN } from './passkey-fixture.ts';
import { bundle } from './bundle.ts';
import { setupHtml } from './page.tsx';
import type { SetupPayload } from '../ui/setup-data.ts';

const here = import.meta.dirname;
const OWNER = 'owner@example.com';
const HOST = 'mac.example.ts.net';
const DIGEST = '0123456789abcdef';
const key = makeKey('iphone', 'cred-apply-http');

let dashboard: Dashboard | undefined;
let ports = { local: 0, tailnet: 0 };

afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

interface Started {
  setup: SetupPlans;
  apply: SetupApply;
  runs: ApplyRequest[];
  reads: () => number;
}

async function start(
  result: ApplyRunResult | (() => Promise<ApplyRunResult>),
): Promise<Started> {
  const dir = testTempDir('dash-apply-');
  writeFixture(dir);
  let reads = 0;
  const setup = new SetupPlans({
    repo: 'example/shop',
    now: () => NOW,
    run: async () => {
      reads += 1;
      return { code: 0, stdout: JSON.stringify(SETUP_PLAN), stderr: '' };
    },
  });
  const runs: ApplyRequest[] = [];
  const apply = new SetupApply({
    origin: ORIGIN,
    repository: 'example/shop',
    preview: async () => ({
      code: 0,
      stdout: JSON.stringify(SETUP_PLAN),
      stderr: '',
    }),
    plan: () => {
      const last = setup.status().last;
      return last?.ok ? last.plan : null;
    },
    run: async (one) => {
      runs.push(one);
      return typeof result === 'function' ? result() : result;
    },
    ended: () => void setup.refresh(),
    loadKeys: () => ({ keys: [key.ownerKey], fetched: true }),
    logRefusal: () => {},
    now: () => NOW,
  });
  dashboard = createDashboard({
    projects: [
      {
        id: '',
        store: new Store({
          statePath: join(dir, 'state.json'),
          logPath: join(dir, 'events.jsonl'),
          timeZone: 'America/Los_Angeles',
          now: () => NOW,
        }),
        setup,
        setupApply: apply,
      },
    ],
    access: { localPort: 0, ownerLogin: OWNER, tailnetHost: HOST },
    tailnetOrigin: ORIGIN,
    publicDir: join(here, '../public'),
    bundle,
    pollMs: 60_000,
    heartbeatMs: 60_000,
  });
  ports = await dashboard.listen({ local: 0, tailnet: 0 });
  await setup.refresh();
  return { setup, apply, runs, reads: () => reads };
}

function call(
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    tailnet?: boolean;
  } = {},
) {
  const tailnet = init.tailnet ?? true;
  return new Promise<{ status: number; body: string }>((done, fail) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: tailnet ? ports.tailnet : ports.local,
        path,
        method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
        headers: {
          ...(tailnet ? { Host: HOST, 'Tailscale-User-Login': OWNER } : {}),
          ...(init.body === undefined
            ? {}
            : { 'Content-Type': 'application/json', Origin: ORIGIN }),
          ...init.headers,
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => done({ status: res.statusCode!, body }));
      },
    );
    req.on('error', fail);
    if (init.body !== undefined) req.write(JSON.stringify(init.body));
    req.end();
  });
}

/** What `/api/setup` answers, and the setup view the page renders from it. */
const view = async (tailnet = true) => {
  const payload = JSON.parse(
    (await call('/api/setup', { tailnet })).body,
  ) as SetupPayload;
  return { state: payload.state, html: setupHtml(payload, tailnet) };
};

/** The challenge, then the owner's passkey answer to it, through the routes. */
async function applyThroughRoutes(digest = DIGEST) {
  const challenge = await call('/api/setup/apply/challenge', {
    body: { step: 'github-settings', digest },
  });
  if (challenge.status !== 200) return { challenge };
  const issued = JSON.parse(challenge.body) as {
    nonce: string;
    challenge: string;
  };
  const applied = await call('/api/setup/apply', {
    body: {
      step: 'github-settings',
      digest,
      nonce: issued.nonce,
      assertion: makeAssertion(key, issued.challenge),
    },
  });
  return { challenge, applied };
}

describe('Apply on the setup page', () => {
  test('the tailnet page offers Apply for a step with changes; this Mac’s page only says where it is', async () => {
    await start({ code: 0, stdout: '', stderr: '' });
    expect((await call('/setup')).status).toBe(200);
    const tailnet = (await view()).html;
    expect(tailnet).toContain(
      `<button type="button" class="primary setup-apply" data-step="github-settings" data-digest="${DIGEST}">`,
    );
    // Steps with nothing to change or open questions have nothing to apply.
    expect(tailnet.match(/class="primary setup-apply"/g)).toHaveLength(1);
    expect(tailnet).toContain(
      'Apply makes one step’s changes with your passkey',
    );
    expect((await call('/setup', { tailnet: false })).status).toBe(200);
    const local = (await view(false)).html;
    expect(local).not.toContain('class="primary setup-apply"');
    expect(local).toContain(
      'Apply this step from the dashboard on the tailnet, with the owner’s passkey',
    );
  });

  test('a valid passkey on the shown digest runs that step, and the page shows the outcome', async () => {
    const started = await start({
      code: 0,
      stdout: '[1/1] github-settings: GitHub labels\n  github-settings: done\n',
      stderr: '',
    });
    const { applied } = await applyThroughRoutes();
    expect(applied!.status).toBe(202);
    expect(JSON.parse(applied!.body)).toEqual({
      ok: true,
      step: 'github-settings',
      digest: DIGEST,
      device: 'iphone',
    });
    await started.apply.settled();
    expect(started.runs.map(({ step, digest }) => ({ step, digest }))).toEqual([
      { step: 'github-settings', digest: DIGEST },
    ]);
    // The outcome reads the plan again.
    expect(started.reads()).toBe(2);
    await started.setup.refresh();
    const after = await view();
    expect(after.state).toBe('ok');
    expect(after.html).toContain('class="setup-result" data-outcome="applied"');
    expect(after.html).toContain('with the passkey of iphone');
    expect(after.html).toContain('  github-settings: done');
  });

  test('a stale digest is refused with a prompt to reload, and nothing runs', async () => {
    const started = await start({ code: 0, stdout: '', stderr: '' });
    const { challenge } = await applyThroughRoutes('fedcba9876543210');
    expect(challenge.status).toBe(409);
    expect(JSON.parse(challenge.body)).toEqual({
      error:
        'The setup plan changed since this page showed it. Reload the plan and check the new preview.',
      reload: true,
    });
    expect(started.runs).toEqual([]);
  });

  test('a wrong passkey is refused, and nothing runs', async () => {
    const started = await start({ code: 0, stdout: '', stderr: '' });
    const challenge = await call('/api/setup/apply/challenge', {
      body: { step: 'github-settings', digest: DIGEST },
    });
    const issued = JSON.parse(challenge.body) as {
      nonce: string;
      challenge: string;
    };
    const refused = await call('/api/setup/apply', {
      body: {
        step: 'github-settings',
        digest: DIGEST,
        nonce: issued.nonce,
        assertion: makeAssertion(makeKey('laptop', 'other'), issued.challenge),
      },
    });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body)).toEqual({
      error: 'passkey credential is not registered',
    });
    expect(started.runs).toEqual([]);
  });

  test('a failed apply shows its output on the page, as text', async () => {
    const started = await start({
      code: 1,
      stdout: '',
      stderr:
        'setup: stopped at github-settings: <img src=x onerror=alert(1)> failed\n',
    });
    await applyThroughRoutes();
    await started.apply.settled();
    await started.setup.refresh();
    const { html } = await view();
    expect(html).toContain('class="setup-result" data-outcome="failed"');
    expect(html).toContain(
      'setup: stopped at github-settings: &lt;img src=x onerror=alert(1)> failed',
    );
    expect(html).not.toContain('<img');
    // The output of a failure is open, so the owner sees why at once.
    expect(html).toContain('<details data-key="apply:github-settings" open>');
    // This Mac's page shows the outcome too, without the button.
    expect((await view(false)).html).toContain(
      'class="setup-result" data-outcome="failed"',
    );
  });

  test('preview requires the owner on the configured tailnet origin and a matching project', async () => {
    const h = await start({ code: 0, stdout: '', stderr: '' });
    const path = '/api/setup/preview';
    const body = { repository: 'example/shop', step: 'runtime', answers: {} };
    expect((await call(path, { body, tailnet: false })).status).toBe(405);
    expect(
      (await call(path, { body, headers: { Origin: 'https://other.invalid' } }))
        .status,
    ).toBe(403);
    expect(
      (
        await call(path, {
          body,
          headers: { 'Tailscale-User-Login': 'other@example.com' },
        })
      ).status,
    ).toBe(403);
    for (const route of [
      path,
      '/api/setup/apply/challenge',
      '/api/setup/apply',
    ])
      expect((await call(route + '?project=other', { body })).status).toBe(404);
    expect(
      (await call(path, { body: { ...body, answers: { repo: 'other/shop' } } }))
        .status,
    ).toBe(400);
    expect(h.runs).toEqual([]);
  });

  test('the passkey routes exist only on the tailnet listener, from its configured origin', async () => {
    const started = await start({ code: 0, stdout: '', stderr: '' });
    const body = { step: 'github-settings', digest: DIGEST };
    const local = await call('/api/setup/apply/challenge', {
      body,
      tailnet: false,
      headers: { Origin: `http://127.0.0.1:${ports.local}` },
    });
    expect(local.status).toBe(405);
    const elsewhere = await call('/api/setup/apply/challenge', {
      body,
      headers: { Origin: 'https://mac.example.ts.net:9000' },
    });
    expect(elsewhere.status).toBe(403);
    const stranger = await call('/api/setup/apply/challenge', {
      body,
      headers: { 'Tailscale-User-Login': 'someone@example.com' },
    });
    expect(stranger.status).toBe(403);
    expect(started.runs).toEqual([]);
  });

  test('while a step applies, the view says so and the page follows it', async () => {
    let finish!: (result: ApplyRunResult) => void;
    // The run is held open to see the page while it goes.
    const started = await start(
      () => new Promise<ApplyRunResult>((resolve) => (finish = resolve)),
    );
    const { applied } = await applyThroughRoutes();
    expect(applied!.status).toBe(202);
    const during = await view();
    expect(during.state).toBe('applying');
    expect(during.html).toContain('Applying plan');
    expect(during.html).not.toContain('class="primary setup-apply"');
    finish({ code: 0, stdout: '', stderr: '' });
    await started.apply.settled();
  });
});
