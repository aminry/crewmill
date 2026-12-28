import { currentGoalAsk } from '../src/goals.ts';
// The dashboard's chat page over a standalone session's inbox and turns
// (issue 262): a fixture installation with a seated lead in a real session
// store, read and sent to through the dashboard's routes, with the owner's
// passkey for every send.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { factoryPaths } from '../../log.ts';
import { createChatFeed } from '../../chat.ts';
import { PROJECT } from '../../project.ts';
import { BEGIN, END } from '../../roster.ts';
import { taskStore } from '../../task-store/index.ts';
import { realRunner } from '../../runner.ts';
import { writeInstallationSettings } from '../../runtime/settings.ts';
import { createStandaloneRuntime } from '../../runtime/standalone/runtime.ts';
import {
  createSessionStore,
  type SessionStore,
} from '../../runtime/standalone/store.ts';
import { projectFixture } from '../../test/project-fixture.ts';
import { writeFixture } from '../fixture.ts';
import { Chat, chatText, type ChatOptions } from '../src/chat.ts';
import type { ChatRoutes } from '../src/chat-view.ts';
import { appOf, bootOf, chatHtml } from './page.tsx';
import { createDashboard, type Dashboard } from '../src/http.ts';
import { Store } from '../src/store.ts';
import { NOW } from './fixtures/tonight.ts';
import { makeAssertion, makeKey, ORIGIN, RP_ID } from './passkey-fixture.ts';
import { bundle } from './bundle.ts';

const ENTRY = { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' };
const CLOCK = { now: NOW, timeZone: 'America/Los_Angeles' };
const line = (event: unknown) => `${JSON.stringify(event)}\n`;
const said = (text: string) =>
  line({
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
  });

/** A standalone installation with a project checkout, a seated lead and a builder. */
function installation(runtime: 'standalone' | 'paseo' = 'standalone') {
  const root = realpathSync(testTempDir('dashboard-chat-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const checkout = projectFixture(join(root, 'product'));
  writeInstallationSettings(home, { runtime: 'standalone' }, { VITEST: '1' });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: process.env.TMPDIR,
    VITEST: '1',
    FACTORY_HOME: home,
    FACTORY_PRODUCT_DIR: checkout,
  };
  const sessions = createStandaloneRuntime({ home, run: realRunner, env });
  const start = (role: string, labels: Record<string, string>) =>
    sessions.start({
      role,
      entry: ENTRY,
      workspace: { folder: checkout },
      labels: { team: PROJECT.team, phase: '2', ...labels },
      prompt: `You are the ${role}.`,
      interactive: true,
    }).id!;
  const lead = start('lead', { role: 'lead' });
  const builder = start('platform', { role: 'platform' });
  const roster = (leadId: string) =>
    writeFileSync(
      join(home, 'roster.md'),
      [
        '## Roster',
        BEGIN,
        '| Role | Agent ID | Model |',
        '| --- | --- | --- |',
        `| Lead | ${leadId} | Claude |`,
        `| Platform | ${builder} | Claude |`,
        END,
        '',
      ].join('\n'),
    );
  roster(lead);
  const store = createSessionStore({ home, env });
  // Each session has taken its start prompt and answered it.
  ranTurn(store, lead, 1, ['Ready.']);
  ranTurn(store, builder, 1, ['Ready.']);
  if (runtime === 'paseo')
    writeInstallationSettings(home, { runtime: 'paseo' }, { VITEST: '1' });
  return { root, home, env, lead, builder, store, roster, sessions };
}

type Installation = ReturnType<typeof installation>;

/** A turn the supervisor ran: it took what waited, its CLI said `replies`, and it ended. */
function ranTurn(
  store: SessionStore,
  id: string,
  n: number,
  replies: string[],
) {
  store.claim(id, n);
  writeFileSync(
    join(store.turnPath(id, n), 'output.jsonl'),
    line({ type: 'system', subtype: 'init' }) + replies.map(said).join(''),
  );
  store.update(id, (record) => {
    const next = { ...record, status: 'idle' as const, turns: n };
    delete next.turn;
    next.lastTurn = {
      n,
      outcome: 'completed',
      endedAt: new Date(NOW + n * 60_000).toISOString(),
      costUsd: 0.25,
    };
    return next;
  });
}

function paseo(t: Installation, goals?: ChatOptions['goals']) {
  const items: unknown[] = [
    { type: 'assistant_message', messageId: 'one', text: 'Ready.' },
  ];
  const seat = {
    id: t.lead,
    status: 'idle',
    labels: { team: PROJECT.team, role: 'lead' },
    updatedAt: new Date(NOW).toISOString(),
  };
  const state = {
    items,
    seat,
    history: { agentId: t.lead, items } as unknown,
    lists: [] as string[][],
    logs: [] as string[],
    failSend: false,
    sends: [] as string[][],
    clock: { now: NOW },
  };
  const run: ChatOptions['run'] = (command, args) => {
    expect(command).toBe('paseo');
    const result = (value: unknown) => ({
      code: 0,
      stdout: JSON.stringify(value),
      stderr: '',
    });
    if (args[0] === 'ls') {
      state.lists.push(args);
      if (args.includes('--label'))
        expect(args[args.indexOf('--label') + 1]).toBe('team=' + PROJECT.team);
      return result([seat]);
    }
    if (args[0] === 'logs') {
      state.logs.push(args[1]!);
      expect(args.slice(2)).toEqual([
        '--tail',
        '301',
        '--filter',
        'text',
        '--json',
      ]);
      if (!state.history) return { code: 1, stdout: '', stderr: 'private' };
      return result(state.history);
    }
    if (args[0] === 'send') {
      state.sends.push(args.slice(1, 3));
      if (state.failSend)
        return { code: 1, stdout: '', stderr: 'private diagnostic' };
      return result({});
    }
    throw Error('Unexpected operation');
  };
  return Object.assign(state, {
    chat: chatFor(t, state.clock, undefined, run, 'acme/shop', goals).chat,
    other: chatFor(t, state.clock, undefined, run, 'acme/other').chat,
  });
}

const key = makeKey();

function chatFor(
  t: Installation,
  clock = { now: NOW },
  send?: ChatOptions['send'],
  run: ChatOptions['run'] = realRunner,
  repository = 'acme/shop',
  goals?: ChatOptions['goals'],
) {
  const logged: string[] = [];
  const chat = new Chat({
    ...(send ? { send } : {}),
    ...(goals ? { goals } : {}),
    paths: factoryPaths(t.env),
    env: t.env,
    run,
    repository,
    origin: ORIGIN,
    loadKeys: () => ({ keys: [key.ownerKey], fetched: true }),
    logRefusal: (entry) => logged.push(entry),
    now: () => clock.now,
  });
  return { chat, logged };
}

/** The in-process chat as the dashboard's routes, as the chat process answers them. */
const routes = (chat: Chat): ChatRoutes => ({
  origin: chat.origin,
  view: async (role, session) => chat.view(role, session),
  issueChallenge: async (body) => chat.issueChallenge(body),
  submit: async (body) => chat.submit(body),
  recordRefusal: chat.recordRefusal,
});

let dashboard: Dashboard | undefined;
afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

async function serve(
  t: Installation,
  chat: Chat,
  override: Partial<ChatRoutes> = {},
) {
  const data = join(t.root, 'data');
  writeFixture(data, false, 'tonight');
  const store = new Store({
    statePath: join(data, 'state.json'),
    logPath: join(data, 'events.jsonl'),
    timeZone: CLOCK.timeZone,
    now: () => NOW,
  });
  dashboard = createDashboard({
    projects: [{ id: '', store, chat: { ...routes(chat), ...override } }],
    access: {
      ownerLogin: 'owner@example.com',
      tailnetHost: RP_ID,
      localPort: 0,
    },
    publicDir: join(import.meta.dirname, '../public'),
    bundle,
    pollMs: 60_000,
    heartbeatMs: 60_000,
  });
  return dashboard.listen({ local: 0, tailnet: 0 });
}

const TAILNET = {
  Host: RP_ID,
  'Tailscale-User-Login': 'owner@example.com',
};

function call(
  port: number,
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
) {
  return new Promise<{
    status: number;
    text: string;
    json: () => Record<string, unknown>;
  }>((done, fail) => {
    const req = request(
      {
        agent: false,
        host: '127.0.0.1',
        port,
        path,
        method: init.method ?? 'GET',
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(init.body === undefined
            ? {}
            : { 'Content-Type': 'application/json' }),
          ...init.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          done({
            status: res.statusCode!,
            text,
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on('error', fail);
    req.end(init.body === undefined ? undefined : JSON.stringify(init.body));
  });
}

const postTailnet = (port: number, path: string, body: unknown) =>
  call(port, path, {
    method: 'POST',
    headers: { ...TAILNET, Origin: ORIGIN },
    body,
  });

/** A challenge for `text` to `role` and the send it signs, both over the tailnet listener. */
async function sendSigned(port: number, role: string, text: string) {
  const challenge = await postTailnet(port, '/api/chat/challenge', {
    role,
    text,
  });
  expect(challenge.status, challenge.text).toBe(200);
  const issued = challenge.json() as { nonce: string; challenge: string };
  const signed = {
    role,
    text,
    nonce: issued.nonce,
    assertion: makeAssertion(key, issued.challenge),
  };
  return { signed, sent: await postTailnet(port, '/api/chat/send', signed) };
}

const inbox = (t: Installation, id = t.lead) =>
  t.store.inbox(id).map(({ message }) => message);

describe('the chat log', () => {
  test('renders a session’s turns in order, newest last, with what still waits', async () => {
    const t = installation();
    t.store.enqueue(t.lead, 'WATCH: main is red', 'queue');
    ranTurn(t.store, t.lead, 2, ['Looking at main.', 'It is green again.']);
    t.store.enqueue(t.lead, 'what is left today?', 'steer');
    ranTurn(t.store, t.lead, 3, ['Two pull requests.']);
    t.store.enqueue(t.lead, 'and tomorrow?', 'steer');
    const { chat } = chatFor(t);
    const ports = await serve(t, chat);

    const response = await call(ports.local, '/api/chat?role=lead');
    expect(response.status).toBe(200);
    const body = response.json();
    expect(body.role).toBe('lead');
    expect(body.roles).toEqual(['lead', 'platform']);
    // The local page reads the conversation and sends nothing.
    expect(body.sendable).toBe(false);
    const html = chatHtml(body, CLOCK);
    const entries = createChatFeed({
      store: t.store,
      id: t.lead,
      name: 'lead',
      sent: [],
    }).poll();
    const replies = entries
      .filter((entry) => entry.kind === 'text')
      .flatMap((entry) => entry.lines);
    expect(replies).toHaveLength(4);
    for (const reply of replies)
      expect(html).toContain(reply.replace(/^lead: /, ''));
    const shown = [
      'Turn 1',
      'You are the lead.',
      'Ready.',
      // The record keeps how its last turn ended; the session log has the rest.
      'Turn 2',
      'WATCH: main is red',
      'Looking at main.',
      'It is green again.',
      'Turn 3',
      'what is left today?',
      'Two pull requests.',
      'Turn 3 completed',
      'and tomorrow?',
    ];
    const order = shown.map((text) => html.indexOf(text));
    expect(shown.filter((_, at) => order[at]! < 0)).toEqual([]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain('not read yet');
    // Read again, nothing changed: the same version, and nothing read twice.
    const again = (await call(ports.local, '/api/chat?role=lead')).json();
    expect(again.version).toBe(body.version);
    expect(chatHtml(again, CLOCK)).toBe(html);
    expect(html.split('Looking at main.').length).toBe(2);
  });

  test('shows the chosen role’s session, and names a role with no session', async () => {
    const t = installation();
    t.store.enqueue(t.builder, 'Your task is issue 7.', 'queue');
    ranTurn(t.store, t.builder, 2, ['Claimed issue 7.']);
    const { chat } = chatFor(t);
    const view = chat.view('platform');
    expect(view.session?.id).toBe(t.builder);
    expect(chatHtml(view, CLOCK)).toContain('Claimed issue 7.');
    expect(chatHtml(view, CLOCK)).not.toContain('You are the lead.');
    const g5 = chat.view('g5');
    expect(g5.session).toBeUndefined();
    expect(chatHtml(g5, CLOCK)).toContain(
      'The roster names no standalone g5 session',
    );
  });

  test('markup in a message or a reply renders as text, never as HTML', async () => {
    const t = installation();
    t.store.enqueue(
      t.lead,
      'see <img src=x onerror="alert(1)"> & <b>this</b>',
      'steer',
    );
    ranTurn(t.store, t.lead, 2, [
      '<script>alert("reply")</script>\n**not markdown** either',
    ]);
    t.store.update(t.lead, (record) => ({
      ...record,
      held: '<i>no CLI</i>',
    }));
    const { chat } = chatFor(t);
    const ports = await serve(t, chat);
    const html = chatHtml(
      (await call(ports.local, '/api/chat?role=lead')).json(),
      CLOCK,
    );
    expect(html).toContain(
      'see &lt;img src=x onerror=&quot;alert(1)&quot;> &amp; &lt;b>this&lt;/b>',
    );
    expect(html).toContain(
      '&lt;script>alert(&quot;reply&quot;)&lt;/script>\n**not markdown** either',
    );
    expect(html).toContain('&lt;i>no CLI&lt;/i>');
    expect(html).not.toMatch(/<(img|script|b|i|strong)\b/);
  });

  test('standalone omits tool arguments and filters replies, taken messages and the inbox', () => {
    const t = installation();
    t.store.enqueue(t.lead, 'password=private', 'queue');
    ranTurn(t.store, t.lead, 2, ['api_key=private']);
    const file = join(t.store.turnPath(t.lead, 2), 'output.jsonl');
    writeFileSync(
      file,
      readFileSync(file, 'utf8') +
        line({
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'Read',
                input: { file_path: '/private' },
              },
            ],
          },
        }),
    );
    t.store.enqueue(t.lead, 'token=private', 'queue');
    const view = chatFor(t).chat.view('lead');
    expect(view.events).toContainEqual({ kind: 'tool', name: 'Read' });
    expect(view.events).toContainEqual(
      expect.objectContaining({ kind: 'message', text: 'password=[hidden]' }),
    );
    expect(view.events).toContainEqual({
      kind: 'text',
      text: 'api_key=[hidden]',
    });
    expect(view.waiting[0]?.text).toBe('token=[hidden]');
    expect(JSON.stringify(view)).not.toContain('private');
  });

  test('neither quote style leaks a value cut off at the display limit', () => {
    const p = paseo(installation('paseo'));
    for (const quote of ['"', "'"]) {
      p.items[0] = {
        type: 'assistant_message',
        messageId: 'long',
        text:
          'x'.repeat(7970) +
          ' password=' +
          quote +
          'first private second third fourth' +
          quote,
      };
      const view = p.chat.view('lead');
      expect(view.events[0]).toMatchObject({
        kind: 'text',
        text: 'x'.repeat(7970) + ' password=[hidden]',
      });
    }
  });

  test('Paseo filters team listings and refuses inactive or wrong-role seats before logs', () => {
    const p = paseo(installation('paseo'));
    expect(p.chat.view('lead').session).toBeDefined();
    for (const [status, role] of [
      ['closed', 'lead'],
      ['archived', 'lead'],
      ['idle', 'platform'],
    ] as const) {
      p.seat.status = status;
      p.seat.labels.role = role;
      expect(p.chat.view('lead').events).toEqual([]);
      expect(
        p.chat.issueChallenge({ role: 'lead', text: 'hello' }).status,
      ).toBe(409);
    }
    expect(p.lists[0]).toContain('--label');
    expect(p.lists[0]).toContain('team=' + PROJECT.team);
    expect(p.logs).toHaveLength(1);
    expect(p.sends).toEqual([]);
  });

  test('Paseo shows the initial prompt read-only until a reply exists', async () => {
    const t = installation('paseo');
    const p = paseo(t);
    p.items[0] = {
      type: 'user_message',
      messageId: 'first',
      text: 'Start here',
    };
    const ports = await serve(t, p.chat);
    const read = async () =>
      (
        await call(ports.tailnet, '/api/chat?role=lead', { headers: TAILNET })
      ).json();
    const view = await read();
    expect(view.sendable).toBe(false);
    expect(chatHtml(view, CLOCK)).toContain('Start here');
    expect(p.chat.issueChallenge({ role: 'lead', text: 'more' }).status).toBe(
      409,
    );
    p.items.push({
      type: 'assistant_message',
      messageId: 'reply',
      text: 'Ready.',
    });
    expect((await read()).sendable).toBe(true);
    expect(p.sends).toEqual([]);
  });

  test('a failed Paseo send withholds diagnostics and adds no waiting message', async () => {
    const t = installation('paseo');
    const p = paseo(t);
    p.failSend = true;
    const ports = await serve(t, p.chat);
    const { sent } = await sendSigned(ports.tailnet, 'lead', 'check');
    expect(sent.status).toBe(502);
    expect(sent.text).not.toContain('private diagnostic');
    expect(p.sends).toEqual([[t.lead, 'check']]);
    expect(p.chat.view('lead').waiting).toEqual([]);
  });

  test('Paseo refuses unavailable, incompatible and empty histories without leaking diagnostics', async () => {
    const t = installation('paseo');
    const p = paseo(t);
    const ports = await serve(t, p.chat);
    for (const bad of [
      null,
      {},
      { agentId: t.builder, items: p.items },
      { agentId: t.lead, items: [] },
      { agentId: t.lead, items: [{ type: 'tool_call', text: 'private' }] },
    ]) {
      p.history = bad;
      const body = (
        await call(ports.tailnet, '/api/chat?role=lead', { headers: TAILNET })
      ).json();
      expect(chatHtml(body, CLOCK)).toContain('Paseo history is unavailable');
      expect(body.sendable).toBe(false);
      expect(JSON.stringify(body)).not.toContain('private');
      expect(
        (
          await postTailnet(ports.tailnet, '/api/chat/challenge', {
            role: 'lead',
            text: 'hello',
          })
        ).status,
      ).toBe(409);
    }
    expect(p.sends).toEqual([]);
  });

  test('Paseo exposes only bounded visible text for the seated project and stops task output on a rotation', async () => {
    const t = installation('paseo');
    const p = paseo(t);
    p.items.unshift(
      ...Array.from({ length: 310 }, (_, i) => ({
        type: 'assistant_message',
        messageId: String(i),
        text: 'old' + i,
      })),
    );
    p.items.push(
      { type: 'tool_call', text: 'private', detail: 'private' },
      { type: 'reasoning', text: 'private' },
      { type: 'user_message', text: 'token=private', messageId: 'm' },
      { type: 'pending_message', text: 'waiting' },
    );
    const ports = await serve(t, p.chat);
    const pinned = await call(
      ports.tailnet,
      '/api/chat?role=lead&session=' + t.lead,
      { headers: TAILNET },
    );
    expect(pinned.json().sendable).toBe(false);
    const view = p.chat.view('lead', t.lead);
    expect(view.events.length).toBeLessThanOrEqual(300);
    expect(view.events.length).toBeGreaterThan(290);
    expect(view.earlier).toBe(true);
    expect(view.waiting[0]?.text).toBe('waiting');
    expect(view.events.at(-1)).toMatchObject({
      kind: 'ended',
      outcome: 'completed',
    });
    expect(JSON.stringify(view)).not.toMatch(/private|old0"/);
    expect(p.chat.view('lead').version).toBe(view.version);
    p.seat.status = 'running';
    const running = p.chat.view('lead');
    expect(running.events.some((e) => e.kind === 'ended')).toBe(false);
    expect(running.version).not.toBe(view.version);
    t.roster(t.builder);
    expect(p.chat.view('lead', t.lead).events).toEqual([]);
    expect(
      p.chat.issueChallenge({
        role: 'lead',
        session: t.lead,
        text: 'old draft',
      }).status,
    ).toBe(409);
    expect(p.logs).toEqual([t.lead, t.lead, t.lead, t.lead]);
  });

  test('Paseo signs the seated lead once, tracks pending delivery, and refuses changes and invalid proofs', async () => {
    const t = installation('paseo');
    const p = paseo(t);
    const ports = await serve(t, p.chat);
    const { signed, sent } = await sendSigned(
      ports.tailnet,
      'lead',
      'exact words',
    );
    expect(sent.status).toBe(200);
    expect(p.sends).toEqual([[t.lead, 'exact words']]);
    expect(p.chat.view('lead').waiting).toMatchObject([
      { own: true, text: 'exact words' },
    ]);
    p.items.push({
      type: 'assistant_message',
      messageId: 'new',
      text: 'reply',
    });
    const after = p.chat.view('lead');
    expect(after.waiting).toEqual([]);
    expect(after.events).toContainEqual(
      expect.objectContaining({
        kind: 'message',
        own: true,
        text: 'exact words',
      }),
    );
    expect(p.chat.submit(signed).status).toBe(400);
    const draft = { role: 'lead', text: 'again' };
    function request() {
      const issued = p.chat.issueChallenge(draft);
      expect(issued.status).toBe(200);
      const { nonce, challenge } = issued.body as {
        nonce: string;
        challenge: string;
      };
      return { ...draft, nonce, assertion: makeAssertion(key, challenge) };
    }
    expect(p.chat.submit({ ...request(), assertion: null }).status).toBe(400);
    expect(
      p.chat.submit({
        ...request(),
        assertion: makeAssertion(makeKey('other', 'other'), 'bad'),
      }).status,
    ).toBe(403);
    expect(p.chat.submit({ ...request(), text: 'changed' }).status).toBe(400);
    expect(p.chat.submit({ ...request(), session: t.builder }).status).toBe(
      409,
    );
    expect(p.chat.submit({ ...request(), role: 'platform' }).status).toBe(400);
    const expired = request();
    p.clock.now += 180000;
    expect(p.chat.submit(expired).status).toBe(410);
    const cross = request();
    expect(p.other.submit(cross).status).toBe(400);
    const down = request();
    p.history = null;
    expect(p.chat.submit(down).status).toBe(409);
    p.history = { agentId: t.lead, items: p.items };
    const moved = request();
    t.roster(t.builder);
    expect(p.chat.submit(moved).status).toBe(409);
    t.roster(t.lead);
    p.seat.labels.team = 'foreign';
    expect(p.chat.view('lead').events).toEqual([]);
    expect(p.chat.issueChallenge(draft).status).toBe(409);
    expect(p.sends).toEqual([[t.lead, 'exact words']]);
  });
});

test('only a signed goal to the lead can create an issue and a fresh retry tells the lead again', () => {
  const t = installation();
  const issues: object[] = [];
  const run: ChatOptions['run'] = (_, args) => {
    const result = (value: unknown) => ({
      code: 0,
      stdout: JSON.stringify(value),
      stderr: '',
    });
    if (args[0] === 'issue' && args[1] === 'list') return result(issues);
    if (args.includes('POST')) {
      const issue = {
        number: 41,
        id: 9041,
        state: 'open',
        title: 'Goal: One page',
        body: args.find((arg) => arg.startsWith('body='))!.slice(5),
        labels: [{ name: 'goal' }],
      };
      issues.push(issue);
      return result(issue);
    }
    throw new Error('Unexpected task request');
  };
  const store = taskStore(run, {
    repo: 'acme/shop',
    guard: { factoryRepo: undefined, terms: [] },
  });
  const messages: string[] = [];
  const { chat } = chatFor(
    t,
    undefined,
    (_, role, message) => {
      expect(role).toBe('lead');
      messages.push(message);
      return { code: messages.length === 1 ? 1 : 0 };
    },
    realRunner,
    store.target,
    { store, run, roles: ['backend'], askState: () => null },
  );
  const request = { role: 'lead', goal: { kind: 'create' }, text: 'One page' };
  expect(chat.issueChallenge({ ...request, role: 'backend' })).toMatchObject({
    status: 400,
    body: { error: 'Invalid goal request.' },
  });
  const sign = (recipient = chat) => {
    const issued = recipient.issueChallenge(request);
    expect(issued.status).toBe(200);
    const { nonce, challenge } = issued.body as {
      nonce: string;
      challenge: string;
    };
    return { ...request, nonce, assertion: makeAssertion(key, challenge) };
  };
  const altered = sign();
  expect(chat.submit({ ...altered, goal: undefined }).status).toBe(400);
  expect(chat.submit(altered).status).toBe(400);
  expect(issues).toHaveLength(0);
  expect(chat.submit(sign())).toMatchObject({
    status: 502,
    body: { issue: '41' },
  });
  expect(chat.submit(sign())).toMatchObject({
    status: 200,
    body: { issue: '41' },
  });
  expect(issues).toHaveLength(1);
  expect(messages).toEqual([
    expect.stringContaining('GOAL: issue #41'),
    messages[0],
  ]);
  // A fresh challenge on the other runtime must reach only its pinned lead.
  const other = installation('paseo');
  const p = paseo(other, {
    store,
    run,
    roles: ['backend'],
    askState: () => null,
  });
  expect(p.chat.issueChallenge({ ...request, session: 'stale' }).status).toBe(
    409,
  );
  expect(p.chat.submit(sign(p.chat)).status).toBe(200);
  expect(p.sends).toEqual([[other.lead, messages[0]]]);
  expect(issues).toHaveLength(1);
});

test('the lead receives the signed revision at the checked head exactly once', () => {
  const t = installation();
  const original = 'a'.repeat(40);
  let head = original;
  const plan = 'docs/plans/page.md';
  const task = {
    key: 'page',
    title: 'One page',
    role: 'backend',
    size: 'M',
    acceptance: ['All settings are visible.'],
  };
  const run: ChatOptions['run'] = (_, args) => {
    const path = args.find((arg) => arg.startsWith('repos/'));
    const data = (value: unknown) => ({
      code: 0,
      stdout: JSON.stringify(value),
      stderr: '',
    });
    if (args[1] === 'user') return data({ login: 'owner' });
    if (path?.endsWith('/issues/41'))
      return data({
        number: 41,
        id: 8041,
        title: 'One page',
        state: 'open',
        state_reason: null,
        body: 'Outcome',
        labels: [{ name: 'goal' }],
        repository_url: 'https://api.github.com/repos/acme/shop',
      });
    if (path?.endsWith('/pulls/7'))
      return data({
        state: 'open',
        body: 'Refs: issue 41',
        head: { sha: head, repo: { full_name: 'acme/shop' } },
        user: { login: 'owner' },
      });
    if (path?.includes('/files?')) return { code: 0, stdout: plan, stderr: '' };
    if (path?.includes('/contents/'))
      return {
        code: 0,
        stdout: [
          '```crewmill-tasks',
          JSON.stringify({ version: 1, tasks: [task] }),
          '```',
        ].join('\n'),
        stderr: '',
      };
    throw new Error('Unexpected task request');
  };
  const store = taskStore(run, {
    repo: 'acme/shop',
    guard: { factoryRepo: undefined, terms: [] },
  });
  const messages: string[] = [];
  const { chat, logged } = chatFor(
    t,
    undefined,
    (_, role, message) => {
      expect(role).toBe('lead');
      messages.push(message);
      return { code: 0 };
    },
    realRunner,
    store.target,
    { store, run, roles: ['backend'], askState: () => null },
  );
  const request = {
    role: 'lead',
    goal: { kind: 'revise', goal: '41', pull: 7, head: original },
    text: JSON.stringify([{ ...task, title: 'All settings' }]),
  };
  const sign = () => {
    const issued = chat.issueChallenge(request);
    expect(issued.status).toBe(200);
    const { nonce, challenge } = issued.body as {
      nonce: string;
      challenge: string;
    };
    return { ...request, nonce, assertion: makeAssertion(key, challenge) };
  };
  const deps = { store, run, roles: ['backend'], askState: () => 'open' };
  const slug = 'goal-41-' + original.slice(0, 12);
  const question =
    'Approve goal #41 "One page" as planned in pull request #7 at ' +
    original.slice(0, 8) +
    ', and file its 1 task?';
  expect(currentGoalAsk(deps, slug, question)).toBe(true);
  expect(
    currentGoalAsk(deps, slug, question.replace('1 task?', '2 tasks?')),
  ).toBe(false);
  expect(
    currentGoalAsk(deps, slug, question.replace('as planned', 'as discussed')),
  ).toBe(false);
  const moved = sign();
  head = 'b'.repeat(40);
  expect(chat.submit(moved).status).toBe(409);
  expect(currentGoalAsk(deps, slug, question)).toBe(false);
  expect(logged).toEqual([expect.stringContaining('/api/chat/send 409')]);
  expect(logged[0]).not.toContain(task.title);
  head = original;
  expect(
    chat.submit({ ...sign(), goal: { ...request.goal, pull: 8 } }).status,
  ).toBe(400);
  expect(chat.submit({ ...sign(), text: request.text + ' ' }).status).toBe(400);
  expect(messages).toHaveLength(0);
  const signed = sign();
  expect(chat.submit(signed).status).toBe(200);
  expect(chat.submit(signed).status).toBe(400);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain(original);
  const changes = JSON.parse(messages[0]!.split('\n').at(-1)!);
  expect(changes.before.tasks[0].title).toBe(task.title);
  expect(changes.after.tasks[0].title).toBe('All settings');
});

describe('sending from the chat page', () => {
  test('a send with the owner’s passkey reaches the session’s inbox exactly once', async () => {
    const t = installation();
    const { chat } = chatFor(t);
    const ports = await serve(t, chat);
    const view = (
      await call(ports.tailnet, '/api/chat?role=lead', { headers: TAILNET })
    ).json();
    expect(view.sendable).toBe(true);

    const { signed, sent } = await sendSigned(
      ports.tailnet,
      'lead',
      '  what is left?\r\nand <b>why</b>?  ',
    );
    expect(sent.status, sent.text).toBe(200);
    expect(sent.json().delivery).toContain('sent to lead');
    // The same send path as crewmill chat from the owner's shell: it joins the
    // running turn where it can.
    expect(inbox(t)).toEqual([
      expect.objectContaining({
        text: 'what is left?\nand <b>why</b>?',
        behavior: 'steer',
      }),
    ]);
    // The signed send again, as a retry or a replay, sends nothing more.
    const replay = await postTailnet(ports.tailnet, '/api/chat/send', signed);
    expect(replay.status).toBe(400);
    expect(inbox(t)).toHaveLength(1);
    // The log names the passkey it came with, and the page shows it as the owner's.
    expect(
      readLog(t).some((entry) =>
        entry.includes(
          "the owner's message from the dashboard, confirmed with the iphone passkey",
        ),
      ),
    ).toBe(true);
    const after = (
      await call(ports.tailnet, '/api/chat?role=lead', { headers: TAILNET })
    ).json();
    expect(after.version).not.toBe(view.version);
    expect(chatHtml(after, CLOCK)).toMatch(
      /chat-msg own"><p class="chat-who">You · <time[^>]*>[^<]*<\/time> · not read yet<\/p><p class="chat-text">what is left\?\nand &lt;b>why&lt;\/b>\?<\/p>/,
    );
    // Once a turn takes it, it is still the owner's, and the page following
    // the session shows how that turn ended.
    ranTurn(t.store, t.lead, 2, ['Nothing.']);
    const taken = chat.view('lead');
    expect(taken.events.slice(-4)).toEqual([
      { kind: 'turn', n: 2 },
      expect.objectContaining({ kind: 'message', own: true }),
      { kind: 'text', text: 'Nothing.' },
      expect.objectContaining({ kind: 'ended', n: 2, outcome: 'completed' }),
    ]);
    expect(taken.waiting).toEqual([]);
  });

  test('a send without a valid passkey is refused, and nothing reaches the inbox', async () => {
    const t = installation();
    const { chat, logged } = chatFor(t);
    const ports = await serve(t, chat);
    const challenge = (
      await postTailnet(ports.tailnet, '/api/chat/challenge', {
        role: 'lead',
        text: 'stop the train',
      })
    ).json() as { nonce: string; challenge: string };
    const base = {
      role: 'lead',
      text: 'stop the train',
      nonce: challenge.nonce,
    };

    // No assertion at all.
    expect(
      (await postTailnet(ports.tailnet, '/api/chat/send', base)).status,
    ).toBe(400);
    // That challenge is used up; the next ones are refused for what is wrong with them.
    const fresh = async () =>
      (
        await postTailnet(ports.tailnet, '/api/chat/challenge', {
          role: 'lead',
          text: 'stop the train',
        })
      ).json() as { nonce: string; challenge: string };
    const stranger = makeKey('stranger', 'cred-stranger');
    let issued = await fresh();
    expect(
      (
        await postTailnet(ports.tailnet, '/api/chat/send', {
          ...base,
          nonce: issued.nonce,
          assertion: makeAssertion(stranger, issued.challenge),
        })
      ).status,
    ).toBe(403);
    issued = await fresh();
    expect(
      (
        await postTailnet(ports.tailnet, '/api/chat/send', {
          ...base,
          nonce: issued.nonce,
          assertion: makeAssertion(key, issued.challenge, { corruptSig: true }),
        })
      ).status,
    ).toBe(403);
    // A signature over one text does not send another.
    issued = await fresh();
    expect(
      (
        await postTailnet(ports.tailnet, '/api/chat/send', {
          ...base,
          text: 'merge everything',
          nonce: issued.nonce,
          assertion: makeAssertion(key, issued.challenge),
        })
      ).status,
    ).toBe(400);
    // No challenge, or one from another page's origin.
    expect(
      (
        await postTailnet(ports.tailnet, '/api/chat/send', {
          ...base,
          nonce: 'unknown',
          assertion: makeAssertion(key, challenge.challenge),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(ports.tailnet, '/api/chat/challenge', {
          method: 'POST',
          headers: { ...TAILNET, Origin: 'https://evil.example' },
          body: { role: 'lead', text: 'hi' },
        })
      ).status,
    ).toBe(403);
    // The local listener has no write route at all.
    expect(
      (
        await call(ports.local, '/api/chat/challenge', {
          method: 'POST',
          headers: { Origin: `http://127.0.0.1:${ports.local}` },
          body: { role: 'lead', text: 'hi' },
        })
      ).status,
    ).toBe(405);
    expect(inbox(t)).toEqual([]);
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain('stop the train');
  });

  test('a session replaced after the challenge gets nothing the owner signed for the old one', async () => {
    const t = installation();
    const { chat } = chatFor(t);
    const ports = await serve(t, chat);
    const issued = (
      await postTailnet(ports.tailnet, '/api/chat/challenge', {
        role: 'lead',
        text: 'hello',
      })
    ).json() as { nonce: string; challenge: string };
    const successor = t.sessions.start({
      role: 'lead',
      entry: ENTRY,
      workspace: { folder: t.env.FACTORY_PRODUCT_DIR! },
      labels: { team: PROJECT.team, role: 'lead', phase: '2' },
      prompt: 'You are the new lead.',
      interactive: true,
    }).id!;
    t.roster(successor);
    const sent = await postTailnet(ports.tailnet, '/api/chat/send', {
      role: 'lead',
      text: 'hello',
      nonce: issued.nonce,
      assertion: makeAssertion(key, issued.challenge),
    });
    expect(sent.status).toBe(409);
    expect(inbox(t)).toEqual([]);
    expect(inbox(t, successor).map(({ text }) => text)).toEqual([
      'You are the new lead.',
    ]);
  });

  test('an expired challenge, or a role with no chat, sends nothing', async () => {
    const t = installation();
    const clock = { now: NOW };
    const { chat } = chatFor(t, clock);
    const ports = await serve(t, chat);
    const issued = (
      await postTailnet(ports.tailnet, '/api/chat/challenge', {
        role: 'lead',
        text: 'hello',
      })
    ).json() as { nonce: string; challenge: string };
    clock.now += 2 * 60_000 + 1;
    const late = await postTailnet(ports.tailnet, '/api/chat/send', {
      role: 'lead',
      text: 'hello',
      nonce: issued.nonce,
      assertion: makeAssertion(key, issued.challenge),
    });
    expect(late.status).toBe(410);
    for (const role of ['rm', 'release-manager', 'nobody', '__proto__'])
      expect(
        (
          await postTailnet(ports.tailnet, '/api/chat/challenge', {
            role,
            text: 'hello',
          })
        ).status,
      ).toBe(400);
    // A seat the roster does not fill has no session to send to.
    expect(
      (
        await postTailnet(ports.tailnet, '/api/chat/challenge', {
          role: 'g6',
          text: 'hello',
        })
      ).status,
    ).toBe(409);
    expect(inbox(t)).toEqual([]);
  });

  test('the send gets the roster read that named the signed session, not a later one', () => {
    const t = installation();
    const sentWith: unknown[] = [];
    // Each read of the roster after the one that checks the send names
    // another lead, as a seat rotation between two reads would.
    let reads = 0;
    const checked = 2;
    const chat = new Chat({
      paths: factoryPaths(t.env),
      env: t.env,
      run: realRunner,
      repository: 'acme/shop',
      origin: ORIGIN,
      loadKeys: () => ({ keys: [key.ownerKey], fetched: true }),
      logRefusal: () => undefined,
      now: () => NOW,
      readRoster: () => {
        reads += 1;
        return {
          lead:
            reads <= checked ? t.lead : '99999999-9999-4999-8999-999999999999',
          platform: t.builder,
        };
      },
      send: (deps) => {
        sentWith.push(deps.roster);
        return { code: 0 };
      },
    });
    const issued = chat.issueChallenge({ role: 'lead', text: 'hello' });
    expect(issued.status).toBe(200);
    const { nonce, challenge } = issued.body as {
      nonce: string;
      challenge: string;
    };
    const sent = chat.submit({
      role: 'lead',
      text: 'hello',
      nonce,
      assertion: makeAssertion(key, challenge),
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    // One read for the challenge, one for the check the send is given.
    expect(reads).toBe(checked);
    expect(sentWith).toEqual([{ lead: t.lead, platform: t.builder }]);
  });

  test('a signature for one role does not send to another', async () => {
    const t = installation();
    const sentWith: unknown[] = [];
    const { chat } = chatFor(t, { now: NOW }, (deps) => {
      sentWith.push(deps.roster);
      return { code: 0 };
    });
    const ports = await serve(t, chat);
    const issued = (
      await postTailnet(ports.tailnet, '/api/chat/challenge', {
        role: 'lead',
        text: 'hello',
      })
    ).json() as { nonce: string; challenge: string };
    const other = await postTailnet(ports.tailnet, '/api/chat/send', {
      role: 'platform',
      text: 'hello',
      nonce: issued.nonce,
      assertion: makeAssertion(key, issued.challenge),
    });
    expect(other.status).toBe(400);
    expect(sentWith).toEqual([]);
  });

  test('a message is plain text of a bounded size', () => {
    expect(chatText(' hi\r\n there ')).toEqual({ text: 'hi\n there' });
    expect(chatText('   ')).toEqual({ error: 'Write a message first.' });
    expect(chatText(42)).toEqual({ error: 'Write a message first.' });
    expect(chatText('x'.repeat(4001))).toHaveProperty('error');
    expect(chatText('ring \u0007')).toHaveProperty('error');
    expect(chatText('--interrupt')).toHaveProperty('error');
    expect(chatText('tab\there')).toEqual({ text: 'tab\there' });
  });
});

describe('the chat view on the page', () => {
  test('links only explicit references in a known repository and escapes markup', () => {
    const message = {
      role: 'lead',
      events: [
        {
          kind: 'text',
          text: 'Issue #42, PR:43, Actions run 44. #45 <script> https://github.com/elsewhere/repo/issues/46 https://github.com/example/repo/actions/runs/47',
        },
      ],
      waiting: [],
    };
    const html = chatHtml(message, CLOCK, 'example/repo');
    expect(html.match(/<a /g)).toHaveLength(4);
    for (const path of [
      'issues/42',
      'pull/43',
      'actions/runs/44',
      'actions/runs/47',
    ])
      expect(html).toContain(
        'href="https://github.com/example/repo/' + path + '"',
      );
    expect(html).toContain('#45 &lt;script>');
    expect(chatHtml(message, CLOCK)).not.toContain('<a ');
    expect(chatHtml(message, CLOCK, '../repo')).not.toContain('<a ');
  });
  test('the tailnet page has the box to send with a passkey; the local page says where to send from', async () => {
    const t = installation();
    const { chat } = chatFor(t);
    const ports = await serve(t, chat);
    const tailnetPage = (await call(ports.tailnet, '/', { headers: TAILNET }))
      .text;
    expect(bootOf(tailnetPage).config.chat).toEqual({ send: true });
    const tailnet = appOf(tailnetPage, '/#chat');
    expect(tailnet).toContain('aria-label="Lead chat"');
    // The box shows once the chat says it is sendable (the send test below).
    expect(tailnet).not.toContain('Sending a message needs your passkey');
    const localPage = (await call(ports.local, '/')).text;
    expect(bootOf(localPage).config.chat).toEqual({ send: false });
    const local = appOf(localPage, '/#chat');
    expect(local).toContain('aria-label="Lead chat"');
    expect(local).not.toContain('class="chat-form"');
    expect(local).toContain(
      `Sending a message needs your passkey, on <a href="${ORIGIN}/#chat" rel="noopener noreferrer">the tailnet page</a>.`,
    );
  });

  test('links the tailnet page only at an https origin', async () => {
    const t = installation();
    const { chat } = chatFor(t);
    for (const origin of ['javascript:alert(1)', 'http://mac.example.ts.net']) {
      const ports = await serve(t, chat, { origin });
      const page = (await call(ports.local, '/')).text;
      expect(bootOf(page).config.tailnetOrigin).toBeUndefined();
      const local = appOf(page, '/#chat');
      expect(local).toContain(
        'Sending a message needs your passkey, on the tailnet page.',
      );
      expect(local).not.toContain(origin);
      await dashboard!.close();
      dashboard = undefined;
    }
  });
});

/** The lead session's log, a line each. */
const readLog = (t: Installation) =>
  readFileSync(t.store.logPath(t.lead), 'utf8').split('\n');
