import { ownerRequests } from '../src/views.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { writeFixture } from '../fixture.ts';
import type { InboxAlerts } from '../../runtime/settings.ts';
import { Alerts } from '../src/alerts.ts';
import { createDashboard, type Dashboard } from '../src/http.ts';
import type { AskView } from '../src/model.ts';
import { MAX_SUBSCRIPTIONS, type Fetch } from '../src/push.ts';
import * as push from '../src/push.ts';
import { ASK_REMINDER_MS } from '../../issue-decisions.ts';
import { Store } from '../src/store.ts';
import type { FactoryState } from '../src/types.ts';
import { NOW } from './fixtures/tonight.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { bundle } from './bundle.ts';
import { appOf, bootOf } from './page.tsx';

const here = import.meta.dirname;
// A P-256 public key and auth secret a browser would send (RFC 8291's).
const keys = {
  p256dh:
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: ['BTBZMqHH6r4', 'Tts7J_aSIgg'].join(''),
};
const phone = { endpoint: 'https://web.push.apple.com/phone', keys };
const ask = (key: string, title = key) =>
  ({
    key,
    title,
    question: '',
    from: 'lead',
    options: [],
    answerKind: 'choice',
    links: [],
  }) as AskView;

let dir: string;
let sent: { url: string; status: number }[];
let answer: number;
const fetcher: Fetch = async (url) => {
  sent.push({ url, status: answer });
  return { status: answer };
};
const make = (schedule?: InboxAlerts) =>
  new Alerts({
    schedule,
    timeZone: 'America/Los_Angeles',
    keysPath: join(dir, 'push-keys.json'),
    statePath: join(dir, 'push-state.json'),
    subject: 'https://mac.example.ts.net',
    fetcher,
    log: () => {},
  });

beforeEach(() => {
  dir = testTempDir('dash-alerts-');
  sent = [];
  answer = 201;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('announcing asks', () => {
  test('defers new items and the digest overnight, lets incidents through and persists attempts', async () => {
    const schedule = {
      quietHours: { start: '22:00', end: '07:00' },
      digestTime: '06:00',
      reminderMinutes: 30,
    };
    const start = Date.parse('2026-12-01T05:59:00Z');
    const morning = Date.parse('2026-12-01T15:00:00Z');
    const alerts = make(schedule);
    alerts.announce([], start);
    alerts.subscribe(phone);
    await alerts.pending;
    const deliver = vi.spyOn(push, 'deliver');
    try {
      const item = {
        ...ask('shop:ask:choice', '[shop] Choose'),
        slug: 'choice',
        project: 'shop',
        since: new Date(start).toISOString(),
      };
      const incident = { key: 'incident:a', title: 'Outage', incident: true };
      alerts.announce([item, incident, ask('closed')], start + 60_000);
      alerts.announce([item, incident], morning - 1);
      await alerts.pending;
      expect(deliver.mock.calls.map(([, message]) => message.tag)).toEqual([
        'incident:a',
      ]);
      const again = make(schedule);
      again.announce([item, incident], morning);
      await again.pending;
      expect(deliver.mock.calls.slice(1).map(([, message]) => message)).toEqual(
        [
          {
            title: 'Needs you',
            body: item.title,
            tag: item.key,
            url: '/?project=shop#ask-choice',
          },
          {
            title: 'Inbox: 1 open',
            body: item.title,
            tag: 'inbox-digest',
            url: '/?project=shop#brief',
          },
        ],
      );
      const restarted = make(schedule);
      const boundary = morning + schedule.reminderMinutes * 60_000;
      restarted.announce([item], morning + 1000);
      restarted.announce([item], boundary - 1);
      expect(deliver).toHaveBeenCalledTimes(3);
      restarted.announce([item], boundary);
      await restarted.pending;
      expect(
        deliver.mock.calls.slice(3).map(([, message]) => message.body),
      ).toEqual(['[shop] Choose (waiting 9h 31m)']);
      make(schedule).announce([item], boundary + 1);
      expect(deliver).toHaveBeenCalledTimes(4);
    } finally {
      deliver.mockRestore();
    }
  });

  test('a hold on an old issue waits from the alert and sorts by handoff time', async () => {
    const now = Date.parse('2026-12-01T17:00:00Z');
    const state: FactoryState = {
      v: 1,
      subjects: {
        'issue:42': {
          kind: 'issue',
          id: '42',
          state: 'open',
          since: new Date(now - 86400000).toISOString(),
          updated: new Date(now).toISOString(),
          fields: {
            desk_handoff: 'Owner must choose',
            desk_handoff_for: 'owner',
            desk_handoff_since: new Date(now).toISOString(),
          },
        },
      },
    };
    const [hold] = ownerRequests(state);
    const items = [
      hold!,
      {
        ...ask('ask:older', 'Earlier'),
        since: new Date(now - 60000).toISOString(),
      },
    ];
    const alerts = make({ digestTime: '09:01', reminderMinutes: 10 });
    alerts.announce([], now);
    alerts.subscribe(phone);
    await alerts.pending;
    const deliver = vi.spyOn(push, 'deliver');
    try {
      alerts.announce(items, now);
      alerts.announce(items, now + 2000);
      expect(deliver).toHaveBeenCalledTimes(2);
      alerts.announce(items, now + 60000);
      await alerts.pending;
      expect(deliver.mock.calls[2]![1].body).toBe(
        'Earlier\nOwner hold issue:42',
      );
      alerts.announce(items, now + 600000);
      await alerts.pending;
      expect(deliver.mock.calls[3]![1].body).toBe(
        'Owner hold issue:42 (waiting 10m)',
      );
    } finally {
      deliver.mockRestore();
    }
  });

  test('upgrades a pre-inbox file once without replaying inherited items or the digest', async () => {
    const now = Date.parse('2026-12-01T19:00:00Z');
    push.savePushState(join(dir, 'push-state.json'), {
      subscriptions: [phone],
      primed: true,
      announced: ['ask:a'],
      reminded: ['ask:a'],
    });
    const existing = [
      ask('ask:a'),
      ask('issue:9'),
      ask('ref:inbox-old'),
      { key: 'incident:x', title: 'CI', incident: true },
    ];
    const alerts = make();
    alerts.announce(existing, now);
    make().announce(existing, now + 2000);
    expect(sent).toHaveLength(0);
    const again = make();
    const open = [...existing, ask('issue:10')];
    again.announce(open, now + 3000);
    await again.pending;
    expect(sent).toHaveLength(1);
    again.announce(open, now + ASK_REMINDER_MS);
    await again.pending;
    expect(sent).toHaveLength(3);
  });

  test('lists titles oldest first once per local day, dropping closed items', async () => {
    const schedule = { digestTime: '09:15' };
    const at = Date.parse('2026-12-01T17:15:00Z');
    const alerts = make(schedule);
    const items = [ask('new'), ask('old')].map((item, i) => ({
      ...item,
      since: new Date(at - i * 60000).toISOString(),
      question: 'private',
    }));
    alerts.announce(items, at - 1);
    alerts.subscribe(phone);
    await alerts.pending;
    const deliver = vi.spyOn(push, 'deliver');
    try {
      alerts.announce(items, at);
      await alerts.pending;
      const again = make(schedule);
      again.announce(items, at + 1);
      again.announce([], at + 86400000);
      await again.pending;
      expect(deliver.mock.calls.map(([, message]) => message.body)).toEqual([
        'old\nnew',
      ]);
    } finally {
      deliver.mockRestore();
    }
  });

  test('the first start takes the asks already open as known, and sends nothing', async () => {
    const alerts = make();
    alerts.announce([ask('ask:old')]);
    alerts.subscribe(phone);
    await alerts.pending;
    sent = [];
    alerts.announce([ask('ask:old')]);
    await alerts.pending;
    expect(sent).toEqual([]);
  });

  test('a device that subscribes before the first look at the asks does not cause a burst', async () => {
    const alerts = make();
    alerts.subscribe(phone);
    await alerts.pending;
    sent = [];
    // The asks open at the first announce are not news, whatever happened before.
    alerts.announce([ask('ask:open-1'), ask('ask:open-2')]);
    await alerts.pending;
    expect(sent).toEqual([]);
    // A later ask is.
    alerts.announce([ask('ask:open-1'), ask('ask:open-2'), ask('ask:later')]);
    await alerts.pending;
    expect(sent).toHaveLength(1);
    // And after a restart the first announce is not repeated either.
    const again = make();
    sent = [];
    again.announce([ask('ask:open-1'), ask('ask:open-2'), ask('ask:later')]);
    await again.pending;
    expect(sent).toEqual([]);
  });

  test('a new ask goes once to every device, and a restart does not repeat it', async () => {
    const alerts = make();
    alerts.announce([]);
    alerts.subscribe(phone);
    alerts.subscribe({
      ...phone,
      endpoint: 'https://fcm.googleapis.com/fcm/send/mac',
    });
    await alerts.pending;
    sent = [];
    alerts.announce([ask('ask:new', 'Pick a direction')]);
    alerts.announce([ask('ask:new', 'Pick a direction')]);
    await alerts.pending;
    expect(sent.map((item) => item.url).sort()).toEqual([
      'https://fcm.googleapis.com/fcm/send/mac',
      'https://web.push.apple.com/phone',
    ]);
    const again = make();
    sent = [];
    again.announce([ask('ask:new', 'Pick a direction')]);
    await again.pending;
    expect(sent).toEqual([]);
  });

  test('sends each desk limit once and links phone alerts to the project', async () => {
    const deliver = vi.spyOn(push, 'deliver');
    try {
      const now = new Date(NOW);
      const incident = {
        session: '12345678',
        account: 'claude',
        until: new Date(NOW + 10 * 60_000).toISOString(),
        observedAt: now.toISOString(),
      };
      const alerts = make();
      alerts.announce([], NOW);
      alerts.subscribe(phone);
      await alerts.pending;
      deliver.mockClear();

      alerts.announceDeskLimit(incident, now, 'shop');
      alerts.announceDeskLimit(incident, now, 'blog');
      alerts.announce([{ ...ask('blog:ask:policy'), project: 'blog' }], NOW);
      await alerts.pending;
      expect(deliver.mock.calls.map(([, message]) => message.url)).toEqual([
        '/?project=shop#brief',
        '/?project=blog#brief',
        '/?project=blog#brief',
      ]);
      expect(deliver.mock.calls.map(([, message]) => message.tag)).toEqual([
        expect.stringMatching(/^shop:desk-limit-/),
        expect.stringMatching(/^blog:desk-limit-/),
        'blog:ask:policy',
      ]);

      const again = make();
      again.announceDeskLimit(incident, now, 'shop');
      again.announceDeskLimit(incident, now, 'blog');
      await again.pending;
      expect(deliver).toHaveBeenCalledTimes(3);
    } finally {
      deliver.mockRestore();
    }
  });

  test('sends one title-only four-hour reminder per device, including across a restart', async () => {
    const deliver = vi.spyOn(push, 'deliver');
    try {
      const alerts = make();
      alerts.announce([], NOW);
      alerts.subscribe(phone);
      alerts.subscribe({
        ...phone,
        endpoint: 'https://fcm.googleapis.com/fcm/send/mac',
      });
      const open = {
        ...ask('ask:open', 'Pick a direction'),
        since: new Date(NOW).toISOString(),
        question: 'Private question',
      };
      const answered = { ...open, key: 'ask:answered' };
      const withdrawn = { ...open, key: 'ask:withdrawn' };
      alerts.announce([open, answered, withdrawn], NOW);
      await alerts.pending;
      deliver.mockClear();
      alerts.announce([open], NOW + ASK_REMINDER_MS - 1);
      expect(deliver).not.toHaveBeenCalled();
      const restarted = make();
      restarted.announce([open], NOW + ASK_REMINDER_MS);
      await restarted.pending;
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(deliver.mock.calls.map(([, message]) => message)).toEqual(
        Array(2).fill({
          title: 'Needs you',
          body: 'Pick a direction (waiting 4h)',
          tag: 'ask:open',
          url: '/#brief',
        }),
      );
      make().announce([open], NOW + ASK_REMINDER_MS + 1);
      make().announce([], NOW + 2 * ASK_REMINDER_MS);
      expect(deliver).toHaveBeenCalledTimes(2);
    } finally {
      deliver.mockRestore();
    }
  });

  test('forgets a closed ask, so it would be announced if it opened again', async () => {
    const alerts = make();
    alerts.announce([ask('ask:a')]);
    alerts.announce([]);
    alerts.subscribe(phone);
    await alerts.pending;
    sent = [];
    alerts.announce([ask('ask:a')]);
    await alerts.pending;
    expect(sent).toHaveLength(1);
  });

  test('drops a device its push service says is gone', async () => {
    const alerts = make();
    alerts.announce([]);
    answer = 410;
    alerts.subscribe(phone);
    await alerts.pending;
    expect(alerts.subscriptions).toEqual([]);
    expect(
      JSON.parse(readFileSync(join(dir, 'push-state.json'), 'utf8'))
        .subscriptions,
    ).toEqual([]);
  });

  test('takes at most a set number of devices', async () => {
    const alerts = make();
    for (let n = 0; n < MAX_SUBSCRIPTIONS; n++)
      expect(
        alerts.subscribe({
          ...phone,
          endpoint: `https://web.push.apple.com/${n}`,
        }),
      ).toBe('added');
    expect(
      alerts.subscribe({
        ...phone,
        endpoint: 'https://web.push.apple.com/one-more',
      }),
    ).toBe('full');
    // The same device again only refreshes it.
    expect(
      alerts.subscribe({ ...phone, endpoint: 'https://web.push.apple.com/3' }),
    ).toBe('added');
    await alerts.pending;
  });
});

describe('the routes', () => {
  let dashboard: Dashboard;
  let port: number;
  let alerts: Alerts;

  beforeEach(async () => {
    writeFixture(join(dir, 'data'));
    alerts = make({ quietHours: { start: '00:00', end: '07:00' } });
    dashboard = createDashboard({
      store: new Store({
        statePath: join(dir, 'data', 'state.json'),
        logPath: join(dir, 'data', 'events.jsonl'),
        timeZone: 'America/Los_Angeles',
        now: () => NOW,
      }),
      access: { localPort: 0 },
      pollMs: 20,
      publicDir: join(here, '../public'),
      bundle,
      alerts,
    });
    ({ local: port } = await dashboard.listen({ local: 0, tailnet: 0 }));
  });
  afterEach(() => dashboard.close());

  test('a new snapshot incident breaks quiet hours once and a resolved incident stays silent', async () => {
    alerts.subscribe(phone);
    await alerts.pending;
    sent = [];
    const file = join(dir, 'data', 'state.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as FactoryState;
    for (const state of ['open', 'resolved']) {
      snapshot.subjects!['incident:' + state] = {
        kind: 'incident',
        id: state,
        title: 'Test ' + state,
        state,
        since: new Date(NOW).toISOString(),
      };
    }
    writeFileSync(file, JSON.stringify(snapshot));
    dashboard.refresh();
    dashboard.refresh();
    await alerts.pending;
    expect(sent).toEqual([{ url: phone.endpoint, status: 201 }]);
  });

  test('a folded desk incident sends one push across updates and restart', async () => {
    alerts.subscribe(phone);
    await alerts.pending;
    sent = [];
    const file = join(dir, 'data', 'state.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as FactoryState;
    const incident = {
      session: '12345678',
      account: 'antigravity-claude',
      until: new Date(NOW + 10 * 60_000).toISOString(),
      observedAt: new Date(NOW).toISOString(),
    };
    const save = (fields: Record<string, unknown>) => {
      snapshot.subjects!['agent:lead'] = {
        kind: 'agent',
        id: 'lead',
        fields: { desk_limit: fields },
      };
      writeFileSync(file, JSON.stringify(snapshot));
    };
    save(incident);
    await expect.poll(() => sent.length).toBe(1);
    await alerts.pending;
    save({
      ...incident,
      until: new Date(NOW + 11 * 60_000).toISOString(),
      movedTo: 'claude',
      movedAt: new Date(NOW).toISOString(),
    });
    await dashboard.close();
    const again = make();
    dashboard = createDashboard({
      store: new Store({
        statePath: file,
        logPath: join(dir, 'data', 'events.jsonl'),
        timeZone: 'America/Los_Angeles',
        now: () => NOW,
      }),
      access: { localPort: 0 },
      publicDir: join(here, '../public'),
      bundle,
      alerts: again,
    });
    await again.pending;
    expect(sent).toEqual([{ url: phone.endpoint, status: 201 }]);
  });

  function call(
    path: string,
    method: string,
    body?: string,
    headers: Record<string, string> = {},
  ) {
    return new Promise<{ status: number; body: string }>((done, fail) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path,
          method,
          headers: { Host: `127.0.0.1:${port}`, ...headers },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => done({ status: res.statusCode!, body: text }));
        },
      );
      req.on('error', fail);
      req.end(body);
    });
  }
  const page = () => ({
    Origin: `http://127.0.0.1:${port}`,
    'Content-Type': 'application/json',
  });

  test('gives the public key to subscribe with', async () => {
    const res = await call('/api/push/key', 'GET');
    expect(JSON.parse(res.body)).toEqual({ publicKey: alerts.keys.publicKey });
  });

  test('tells the page alerts are on, so only then it asks for the key', async () => {
    expect(bootOf((await call('/', 'GET')).body).config.alerts).toBe(true);
    await dashboard.close();
    dashboard = createDashboard({
      store: new Store({
        statePath: join(dir, 'data', 'state.json'),
        logPath: join(dir, 'data', 'events.jsonl'),
        timeZone: 'America/Los_Angeles',
        now: () => NOW,
      }),
      access: { localPort: 0 },
      publicDir: join(here, '../public'),
      bundle,
    });
    port = (await dashboard.listen({ local: 0, tailnet: 0 })).local;
    const off = (await call('/', 'GET')).body;
    expect(bootOf(off).config).not.toHaveProperty('alerts');
    expect(appOf(off)).not.toContain('Alerts');
    expect((await call('/api/push/key', 'GET')).status).toBe(404);
  });

  test('turns alerts on for the page’s own request, and sends a first alert', async () => {
    const res = await call(
      '/api/push/subscribe',
      'POST',
      JSON.stringify(phone),
      page(),
    );
    expect(res.status).toBe(201);
    await alerts.pending;
    expect(alerts.subscriptions).toEqual([phone]);
    expect(sent.map((item) => item.url)).toEqual([phone.endpoint]);
    const off = await call(
      '/api/push/unsubscribe',
      'POST',
      JSON.stringify({ endpoint: phone.endpoint }),
      page(),
    );
    expect(off.status).toBe(200);
    expect(alerts.subscriptions).toEqual([]);
  });

  test('refuses a request from another origin, or with no Origin', async () => {
    const body = JSON.stringify(phone);
    expect(
      (
        await call('/api/push/subscribe', 'POST', body, {
          ...page(),
          Origin: 'http://evil.example',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('/api/push/subscribe', 'POST', body, {
          ...page(),
          Origin: `https://127.0.0.1:${port}`,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('/api/push/subscribe', 'POST', body, {
          'Content-Type': 'application/json',
        })
      ).status,
    ).toBe(403);
    expect(alerts.subscriptions).toEqual([]);
  });

  test('refuses a form post, a large body, bad JSON and an unknown push service', async () => {
    expect(
      (
        await call('/api/push/subscribe', 'POST', 'endpoint=x', {
          ...page(),
          'Content-Type': 'application/x-www-form-urlencoded',
        })
      ).status,
    ).toBe(415);
    expect(
      (await call('/api/push/subscribe', 'POST', 'x'.repeat(5000), page()))
        .status,
    ).toBe(413);
    expect(
      (await call('/api/push/subscribe', 'POST', '{', page())).status,
    ).toBe(400);
    const evil = await call(
      '/api/push/subscribe',
      'POST',
      JSON.stringify({ ...phone, endpoint: 'https://evil.example/x' }),
      page(),
    );
    expect(evil.status).toBe(400);
    expect(JSON.parse(evil.body).error).toMatch(/push service/);
    expect(alerts.subscriptions).toEqual([]);
  });

  test('a POST anywhere else is still refused', async () => {
    expect((await call('/api/views', 'POST', '{}', page())).status).toBe(405);
    expect((await call('/', 'POST', '{}', page())).status).toBe(405);
  });

  test('serves the service worker and the manifest', async () => {
    expect((await call('/sw.js', 'GET')).body).toContain(
      "addEventListener('push'",
    );
    expect(
      JSON.parse((await call('/manifest.webmanifest', 'GET')).body).display,
    ).toBe('standalone');
  });

  test('names the app Crewmill in the page title and the manifest', async () => {
    const manifest = JSON.parse(
      (await call('/manifest.webmanifest', 'GET')).body,
    );
    expect(manifest.name).toBe('Crewmill');
    const home = await call('/', 'GET');
    expect(home.status).toBe(200);
    expect(home.body).toContain('<title>Crewmill</title>');
  });
});
