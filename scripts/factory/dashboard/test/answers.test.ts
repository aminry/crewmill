import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { collect } from '../../collect.ts';
import { deskIssues } from '../../desk-issues.ts';
import { emptyState, foldLines } from '../../fold.ts';
import { issueAnswerContext } from '../../issue-decisions.ts';
import { slotIssues } from '../../task-runner.ts';
import { factoryPaths } from '../../log.ts';
import { notifyDecision } from '../../decision-notice.ts';
import {
  passkeyFieldProblem,
  decodeBase64Url,
  encodeBase64Url,
  challengeBytes,
  type AskChallengePayload,
} from '../../passkey.ts';
import { stamp } from '../../schema.ts';
import { current, writeSnapshot } from '../../state.ts';
import { Answers } from '../src/answers.ts';
import { createDashboard, type Dashboard } from '../src/http.ts';
import { OwnerDevices } from '../src/owner-devices.ts';
import { Store } from '../src/store.ts';
import { PRODUCT_REPO, PROJECT } from '../../project.ts';
import {
  makeAssertion,
  makeKey,
  ORIGIN,
  RP_ID,
  type KeyPair,
} from './passkey-fixture.ts';
import { bundle } from './bundle.ts';
import { bootOf, inboxOf } from './page.tsx';

const here = import.meta.dirname;

const OWNER_LOGIN = 'owner@example.com';
const ASKER = 'abc12345-1234-4234-8234-123456789abc';
const DESK = '12345678-1234-4234-8234-123456789abc';

let running: Dashboard | null = null;

afterEach(async () => {
  await running?.close();
  running = null;
});

function httpCall(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function setup(
  opts: {
    approval?: string;
    extraEvents?: Record<string, unknown>[];
    batchProject?: string;
    revoked?: () => boolean;
    useWallTime?: boolean;
    key?: KeyPair;
    issue?: string;
    goal?: string;
    currentGoal?: (slug: string, question: string) => boolean;
  } = {},
) {
  const dir = testTempDir('shop-dash-answers-');
  const paths = factoryPaths({ FACTORY_HOME: dir });
  const key = opts.key ?? makeKey();
  const baseTime = opts.useWallTime
    ? Date.now()
    : Date.parse('2026-12-10T05:00:00Z');
  let clock = baseTime;

  const events = [
    {
      v: 1,
      ts: '2026-12-10T04:50:00Z',
      by: 'platform:abc12345',
      op: 'ask',
      subject: 'ask:' + (opts.goal ?? 'fleet-routing'),
      ...(opts.issue ? { links: [`issue:${opts.issue}`] } : {}),
      title: 'Enable fleet routing?',
      fields: {
        for: 'owner',
        question: 'Enable fleet routing?',
        answer_kind: 'choice',
        options: [
          { id: '1', label: 'Enable now' },
          { id: '2', label: 'Keep off' },
        ],
        recommend: '1',
      },
    },
    {
      v: 1,
      ts: '2026-12-10T04:51:00Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:prod-deploy',
      title: 'Deploy to production?',
      fields: {
        for: 'owner',
        question: 'Deploy to production?',
        answer_kind: 'choice',
        approval: opts.approval ?? 'production',
        options: [
          { id: '1', label: 'Deploy' },
          { id: '2', label: 'Hold' },
        ],
      },
    },
    {
      v: 1,
      ts: '2026-12-10T04:52:00Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:ack-notice',
      title: 'Acknowledge notice',
      fields: {
        for: 'owner',
        question: 'Acknowledge notice',
        answer_kind: 'ack',
      },
    },
    {
      v: 1,
      ts: '2026-12-10T04:53:00Z',
      by: 'lead:12345678',
      op: 'ask',
      subject: 'ask:free-text',
      title: 'Pick a release name',
      fields: {
        for: 'owner',
        question: 'Pick a release name',
        answer_kind: 'text',
      },
    },
    ...(opts.extraEvents ?? []),
  ];
  writeFileSync(
    paths.log,
    `${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
  );
  writeSnapshot(paths, new Date(clock));

  const notices: string[] = [];
  const askerNotices: string[] = [];
  const refusals: string[] = [];
  const answers = new Answers({
    project: opts.batchProject,
    ...(opts.currentGoal ? { currentGoal: opts.currentGoal } : {}),
    paths,
    origin: ORIGIN,
    loadKeys: () => ({
      keys: opts.revoked?.() ? [] : [key.ownerKey],
      fetched: true,
    }),
    notifyResolved: (ask, event) =>
      notifyDecision(
        {
          roster: { lead: DESK, platform: ASKER },
          env: {},
          out: () => undefined,
          run: (_command, args) => {
            if (args[0] === 'send')
              (args[1] === DESK ? notices : askerNotices).push(args[2]!);
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify([
                {
                  id: DESK,
                  status: 'idle',
                  labels: { team: PROJECT.team, role: 'lead' },
                },
                {
                  id: ASKER,
                  status: 'idle',
                  labels: { team: PROJECT.team, role: 'platform' },
                },
              ]),
            };
          },
        },
        ask,
        event,
      ),
    logRefusal: (line) => refusals.push(line),
    now: () => clock,
    refusalRateLimit: { max: 5, windowMs: 60_000 },
  });
  const store = new Store({
    statePath: paths.state,
    logPath: paths.log,
    timeZone: 'UTC',
    now: () => clock,
  });
  const dashboard = createDashboard({
    batchNow: () => clock,
    batchRefusal: answers.recordRefusal,

    ...(opts.batchProject
      ? { projects: [{ id: opts.batchProject, store, answers }] }
      : { store, answers }),
    ownerDevices: new OwnerDevices({
      origin: ORIGIN,
      logs: () => new Map([[PRODUCT_REPO.toLowerCase(), paths]]),
      loadKeys: () => ({
        keys: [key.ownerKey],
        fetched: true,
        registry: {
          raw: JSON.stringify([key.ownerKey]),
          commit: 'a'.repeat(40),
          tree: 'b'.repeat(40),
        },
      }),
      publish: async () => {
        throw new Error('These route tests must not publish a PR.');
      },
    }),
    access: {
      ownerLogin: OWNER_LOGIN,
      tailnetHost: RP_ID,
      localPort: 0,
    },
    publicDir: join(here, '../public'),
    bundle,
  });
  running = dashboard;
  const ports = await dashboard.listen({ local: 0, tailnet: 0 });
  const tailnetHeaders = {
    Host: RP_ID,
    'Tailscale-User-Login': OWNER_LOGIN,
    Origin: ORIGIN,
    'Content-Type': 'application/json',
  };
  return {
    dir,
    paths,
    key,
    answers,
    dashboard,
    ports,
    notices,
    askerNotices,
    refusals,
    tailnetHeaders,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('dashboard passkey answering (G6 rulings A/B/C & V1-V5)', () => {
  test('one confirmation signs the exact list, consumes the nonce and resolves the remaining open questions', async () => {
    let revoked = false;
    const t = await setup({
      batchProject: 'planning',
      revoked: () => revoked,
      useWallTime: true,
    });
    const post = async (route: string, body: object) => {
      const response = await httpCall(
        t.ports.tailnet,
        '/api/ask/batch/' + route,
        {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify(body),
        },
      );
      return { status: response.status, ...JSON.parse(response.body) };
    };
    const state = current(t.paths, { ownerProject: 'planning' });
    const project = 'planning';
    const items = [
      ['fleet-routing', '1'],
      ['ack-notice', 'ack'],
      ['free-text', 'Spring'],
    ].map(([ask, answer]) => {
      const fields = state.subjects['ask:' + ask]!.fields;
      return {
        project,
        ask,
        answer,
        instance: fields.ask_instance,
        question: fields.question,
        answer_kind: fields.answer_kind,
        options: fields.options ?? [],
        note: 'Reviewed',
      };
    });
    for (const edit of [
      { question: 'Different?' },
      {
        options: [
          ...(items[0]!.options as { id: string; label: string }[]),
        ].reverse(),
      },
      { instance: 100 },
      { issue: '12345' },
    ]) {
      const stale = await post('challenge', {
        items: [items[1], { ...items[0], ...edit }],
      });
      expect(stale).toMatchObject({ status: 409, index: 1 });
    }
    expect(
      (await post('challenge', { items: Array(13).fill(items[0]) })).status,
    ).toBe(400);
    expect(
      (await post('challenge', { items: [items[0], items[0]] })).status,
    ).toBe(400);
    expect(
      (
        await post('challenge', {
          items: [{ ...items[0], project: 'missing' }],
        })
      ).status,
    ).toBe(403);
    for (let trial = 0; trial < 15; trial++) {
      expect(
        (await post('answer', { nonce: 'untrusted-value-' + trial })).status,
      ).toBe(400);
    }
    expect(
      t.refusals.filter((line) => line.includes('/api/ask/batch/answer'))
        .length,
    ).toBeLessThanOrEqual(5);
    expect(t.refusals.join(' ')).not.toContain('untrusted-value');
    for (const change of [
      'mutate',
      'append',
      'remove',
      'reorder',
      'repository',
      'origin',
    ]) {
      const issued = await post('challenge', { items });
      expect(issued.status, issued.error).toBe(200);
      const assertion = makeAssertion(t.key, issued.challenge);
      const batch = issued.batch;
      if (change === 'mutate') batch.items[1].note = 'Changed';
      if (change === 'append') batch.items.push(batch.items[0]);
      if (change === 'remove') batch.items.pop();
      if (change === 'reorder') batch.items.reverse();
      if (change === 'repository') batch.items[0].repository = 'sample/another';
      if (change === 'origin') batch.origin = 'https://another.example.com';
      expect(
        (await post('answer', { nonce: issued.nonce, batch, assertion }))
          .status,
      ).toBe(400);
    }
    for (const reason of ['expired', 'revoked', 'foreign proof']) {
      const ticket = await post('challenge', { items });
      expect(ticket.status, ticket.error).toBe(200);
      const assertion = makeAssertion(
        t.key,
        reason === 'foreign proof' ? 'A'.repeat(43) : ticket.challenge,
      );
      if (reason === 'expired') t.advance(180_000);
      if (reason === 'revoked') revoked = true;
      const result = await post('answer', {
        batch: ticket.batch,
        nonce: ticket.nonce,
        assertion,
      });
      if (reason === 'expired') {
        expect(result).toMatchObject({
          status: 410,
          error: expect.stringMatching(/expired/i),
        });
      } else {
        expect(result.status).toBe(200);
        expect(
          result.results.every((r: { error?: string }) => Boolean(r.error)),
        ).toBe(true);
      }
      expect(readFileSync(t.paths.log, 'utf8').trim().split('\n')).toHaveLength(
        4,
      );
      if (reason === 'expired') t.advance(-180_000);
      revoked = false;
    }
    const issued = await post('challenge', { items });
    const proof = {
      nonce: issued.nonce,
      batch: issued.batch,
      assertion: makeAssertion(t.key, issued.challenge),
    };
    const single = { ask: 'ack-notice', answer: 'ack' };
    const ch = t.answers.issueChallenge(single).body;
    expect(
      t.answers.submitAnswer({
        ...single,
        nonce: ch.nonce,
        assertion: makeAssertion(t.key, String(ch.challenge)),
      }).status,
    ).toBe(200);
    const response = await post('answer', proof);
    expect(response.results).toEqual([
      { ok: true },
      { status: 409, error: expect.stringMatching(/closed|answered/i) },
      { ok: true },
    ]);
    expect((await post('answer', proof)).status).toBe(400);
    const lines = readFileSync(t.paths.log, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(7);
    expect(
      t.refusals.some((line) => line.includes('/api/ask/batch/challenge')),
    ).toBe(true);
    expect(
      t.refusals.some((line) => line.includes('/api/ask/batch/answer')),
    ).toBe(true);
    expect(t.refusals.length).toBeLessThanOrEqual(10);
    expect(t.refusals.join(' ')).not.toContain('Reviewed');
    // A collector starts without the routing variables. Rebuild from the
    // registry at the log root, even after dropping the worker snapshot.
    unlinkSync(t.paths.state);
    writeFileSync(
      join(t.paths.root, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          { id: project, repo: PRODUCT_REPO, home: '.', enabled: true },
        ],
      }),
    );
    const registry = join(t.paths.root, 'projects.json');
    const installation = JSON.parse(readFileSync(registry, 'utf8'));
    const collector = writeSnapshot(t.paths, new Date(), {
      ownerKeys: [t.key.ownerKey],
      ownerOrigin: ORIGIN,
    });
    expect(collector.subjects['ask:' + items[0]!.ask]!.state).toBe('resolved');
    expect(
      current(t.paths, { ownerKeys: [t.key.ownerKey], ownerOrigin: ORIGIN })
        .owner_log_scope,
    ).toBe(collector.owner_log_scope);
    // A different registry binding must invalidate the snapshot and fail
    // verification even though the product and identical log bytes remain.
    installation.projects[0].id = 'operations';
    writeFileSync(registry, JSON.stringify(installation));
    const moved = current(t.paths, {
      ownerKeys: [t.key.ownerKey],
      ownerOrigin: ORIGIN,
    });
    expect(moved.subjects['ask:' + items[0]!.ask]!.state).toBe('open');
    expect(moved.owner_log_scope).not.toBe(collector.owner_log_scope);
    const replay = (list: string[]) => {
      const folded = emptyState();
      foldLines(folded, list, {
        ownerKeys: [t.key.ownerKey],
        ownerOrigin: ORIGIN,
        ownerProject: project,
      });
      return folded;
    };
    for (const line of lines.slice(-2)) {
      const event = JSON.parse(line);
      const isolated = [...lines.slice(0, 4), line];
      expect(replay(isolated).subjects[event.subject]!.state).toBe('resolved');
      expect(event.fields.passkey.batch).toEqual(proof.batch);
      const foreign = emptyState();
      foldLines(foreign, isolated, {
        ownerKeys: [t.key.ownerKey],
        ownerProject: 'operations',
        ownerOrigin: ORIGIN,
      });
      expect(foreign.subjects[event.subject]!.state).toBe('open');
      const twice = replay([...isolated, line]);
      expect(twice.subjects[event.subject]!.state).toBe('resolved');
      expect(twice.problems.ignored).toBeGreaterThan(0);
      for (const change of [
        'version',
        'extra',
        'unknown',
        'opening',
        'question',
        'options',
        'kind',
        'answer',
        'other',
        'note',
        'issue',
        'oversize',
        'project',
        'repo',
        'reorder',
        'edit',
        'remove',
        'append',
        'expired',
        'origin',
        'revocation',
      ]) {
        const copy = structuredClone(event);
        const batch = copy.fields.passkey.batch;
        if (change === 'version') batch.v = 2;
        if (change === 'extra') batch.unknown = true;
        if (change === 'unknown') batch.items[0].junk = 'unexpected';
        if (change === 'opening') batch.items[0].instance = false;
        if (change === 'question') batch.items[0].question = {};
        if (change === 'options') batch.items[0].options[0].label = 42;
        if (change === 'kind') batch.items[1].answer_kind = 'device';
        if (change === 'answer') batch.items[0].answer = null;
        if (change === 'other') batch.items[0].answer_text = 33;
        if (change === 'note') batch.items[0].note = [];
        if (change === 'issue') batch.items[0].issue = {};
        if (change === 'oversize') batch.items[0].note = 'x'.repeat(50 * 1024);
        if (
          [
            'version',
            'extra',
            'unknown',
            'opening',
            'question',
            'options',
            'kind',
            'answer',
            'other',
            'note',
            'issue',
            'oversize',
          ].includes(change)
        )
          expect(passkeyFieldProblem(copy.fields.passkey), change).toBeTruthy();
        if (change === 'project') batch.items[0].project = 'unrelated';
        if (change === 'repo') batch.items[0].repository = 'sample/another';
        if (change === 'reorder') batch.items.reverse();
        if (change === 'edit') batch.items[0].answer = '2';
        if (change === 'remove') batch.items.pop();
        if (change === 'append') batch.items.push(batch.items[0]);
        if (change === 'expired') copy.ts = batch.expires_at;
        const state = emptyState();
        foldLines(state, [...lines.slice(0, 4), JSON.stringify(copy)], {
          ownerProject: project,
          ownerKeys: change === 'revocation' ? [] : [t.key.ownerKey],
          ownerOrigin:
            change === 'origin' ? 'https://another.example.com' : ORIGIN,
        });
        expect(state.subjects[event.subject]!.state, change).toBe('open');
      }
    }
  });

  test('goal and approval questions require separate confirmation even with a correctly signed list', async () => {
    const goal = 'goal-41-aaaaaaaaaaaa';
    const t = await setup({ goal, currentGoal: () => true });
    const history = readFileSync(t.paths.log, 'utf8').trim().split('\n');
    const open = current(t.paths);
    const root = await t.answers.prepare({ ask: 'ack-notice', answer: 'ack' });
    expect(root.status).toBe(200);
    for (const slug of [goal, 'prod-deploy']) {
      const subject = open.subjects['ask:' + slug]!;
      const fields = subject.fields;
      const item = {
        ...(root.body.payload as AskChallengePayload),
        project: '',
        ask: slug,
        instance: fields.ask_instance as number,
        question: fields.question as string,
        options: fields.options as { id: string; label: string }[],
        answer_kind: 'choice' as const,
        answer: '1',
      };
      const blocked = await httpCall(
        t.ports.tailnet,
        '/api/ask/batch/challenge',
        {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify({ items: [item] }),
        },
      );
      expect(blocked.status).toBe(403);
      const batch = {
        v: 3 as const,
        origin: item.origin,
        nonce: item.nonce,
        expires_at: item.expires_at,
        items: [item],
      };
      const assertion = makeAssertion(
        t.key,
        encodeBase64Url(challengeBytes(batch)),
      );
      const result = t.answers.commit({ batch, index: 0, assertion });
      expect(result.status).toBe(403);
      const forged = {
        v: 1,
        ts: stamp(new Date(Date.parse(batch.expires_at) - 60_000)),
        by: 'owner:' + t.key.ownerKey.device,
        op: 'resolve',
        subject: 'ask:' + slug,
        fields: {
          answer: '1',
          passkey: {
            ...assertion,
            batch,
            repository: item.repository,
            nonce: batch.nonce,
            origin: ORIGIN,
            expires_at: batch.expires_at,
          },
        },
      };
      const replay = emptyState();
      foldLines(replay, [...history, JSON.stringify(forged)], {
        ownerKeys: [t.key.ownerKey],
        ownerOrigin: ORIGIN,
      });
      expect(replay.subjects[forged.subject]!.state).toBe('open');
      expect(JSON.stringify(replay.problems)).toMatch(/separate|approval/i);
    }
    expect(readFileSync(t.paths.log, 'utf8').trim().split('\n')).toEqual(
      history,
    );
  });

  test.each(['batch/challenge', 'batch/answer'])(
    'batch listener and header checks for %s',
    async (route) => {
      const t = await setup();
      const post = (port: number, headers: Record<string, string>) =>
        httpCall(port, '/api/ask/' + route, {
          method: 'POST',
          headers,
          body: '{}',
        });
      expect((await post(t.ports.local, t.tailnetHeaders)).status).toBe(405);
      expect(
        (
          await post(t.ports.tailnet, {
            ...t.tailnetHeaders,
            Origin: 'https://untrusted.example',
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await post(t.ports.tailnet, {
            ...t.tailnetHeaders,
            'Tailscale-User-Login': 'other@example.net',
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await post(t.ports.tailnet, {
            ...t.tailnetHeaders,
            'Content-Type': 'text/plain',
          })
        ).status,
      ).toBe(415);
    },
  );

  test.each([
    ['moved', 409, 'open', 1],
    ['missing', 409, 'open', 0],
    ['invalid signature', 403, 'open', 0],
    ['current', 200, 'resolved', 1],
    ['expired during read', 410, 'open', 1],
  ] as const)(
    'goal approval with %s design verification',
    async (scenario, status, state, reads) => {
      const goal = 'goal-41-dddddddddddd';
      const calls: string[] = [];
      const t = await setup({
        goal,
        ...(scenario === 'missing'
          ? {}
          : {
              currentGoal: (slug: string) => {
                calls.push(slug);
                if (scenario === 'expired during read') t.advance(600000);
                return scenario !== 'moved';
              },
            }),
      });
      const post = (route: string, body: object) =>
        httpCall(t.ports.tailnet, '/api/ask/' + route, {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify(body),
        });
      const choice = { ask: goal, answer: '1' };
      const issued = await post('challenge', choice);
      expect(issued.status).toBe(200);
      const { nonce, challenge } = JSON.parse(issued.body);
      const assertion = makeAssertion(
        t.key,
        scenario === 'invalid signature' ? 'A'.repeat(43) : challenge,
      );
      const result = await post('answer', { ...choice, nonce, assertion });
      expect(result.status, result.body).toBe(status);
      expect(calls).toEqual(reads ? [goal] : []);
      const folded = current(t.paths, {
        ownerKeys: [t.key.ownerKey],
        ownerOrigin: ORIGIN,
      });
      expect(folded.subjects['ask:' + goal]?.state).toBe(state);
    },
  );

  test('local listener stays GET/HEAD only for asks and hides passkey controls (G6 B & V5)', async () => {
    const t = await setup();
    const localPage = await httpCall(t.ports.local, '/');
    expect(localPage.status).toBe(200);
    // The app offers passkey devices and answers only when its config says so.
    expect(bootOf(localPage.body).config.passkeys).toBe(false);
    expect(bootOf(localPage.body).views.interactive).toBe(false);
    expect(inboxOf(localPage.body)).not.toContain('class="option-btn"');

    const inbox = inboxOf(localPage.body);
    const production = inbox.slice(
      inbox.indexOf('id="ask-prod-deploy"'),
      inbox.indexOf('</article>', inbox.indexOf('id="ask-prod-deploy"')),
    );
    expect(production).toContain('Production change');
    expect(production).toContain(`href="${ORIGIN}/#ask-prod-deploy"`);
    expect(production).not.toContain('<button');
    const localChallenge = await httpCall(t.ports.local, '/api/ask/challenge', {
      method: 'POST',
      headers: {
        Origin: `http://127.0.0.1:${t.ports.local}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ask: 'prod-deploy', answer: '1' }),
    });
    expect(localChallenge.status).toBe(405);

    // Routine asks are read-only too.
    const ch = await httpCall(t.ports.local, '/api/ask/challenge', {
      method: 'POST',
      headers: {
        Origin: `http://127.0.0.1:${t.ports.local}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ask: 'fleet-routing', answer: '1' }),
    });
    expect(ch.status).toBe(405);
    const ans = await httpCall(t.ports.local, '/api/ask/answer', {
      method: 'POST',
      headers: {
        Origin: `http://127.0.0.1:${t.ports.local}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ask: 'fleet-routing', answer: '1' }),
    });
    expect(ans.status).toBe(405);
    expect((await httpCall(t.ports.local, '/api/passkey/config')).status).toBe(
      404,
    );
    expect(current(t.paths).subjects['ask:fleet-routing']!.state).toBe('open');
  });

  test('device changes require the tailnet listener, owner header, exact origin and JSON', async () => {
    const t = await setup();
    const path = '/api/passkey/change';
    const body = JSON.stringify({
      action: 'add',
      entry: makeKey('phone', 'second').ownerKey,
    });
    const post = { method: 'POST', headers: t.tailnetHeaders, body };
    expect((await httpCall(t.ports.local, path, post)).status).toBe(405);
    const requests = [
      [
        '/api/passkey/change',
        'https://untrusted.example',
        'application/json',
        OWNER_LOGIN,
        403,
      ],
      [
        '/api/passkey/confirm',
        'https://untrusted.example',
        'application/json',
        OWNER_LOGIN,
        403,
      ],
      ['/api/passkey/change', ORIGIN, 'text/plain', OWNER_LOGIN, 415],
      [
        '/api/passkey/change',
        ORIGIN,
        'application/json',
        'another@example.com',
        403,
      ],
    ] as const;
    for (const [route, Origin, contentType, login, status] of requests) {
      const result = await httpCall(t.ports.tailnet, route, {
        ...post,
        headers: {
          ...t.tailnetHeaders,
          Origin,
          'Content-Type': contentType,
          'Tailscale-User-Login': login,
        },
      });
      expect(result.status).toBe(status);
    }
    expect((await httpCall(t.ports.tailnet, path, post)).status).toBe(200);
  });

  test('tailnet listener renders buttons for routine asks and Passkey registration, never for desk-only asks', async () => {
    const t = await setup({ approval: 'billing' });
    const page = await httpCall(t.ports.tailnet, '/', {
      headers: { Host: RP_ID, 'Tailscale-User-Login': OWNER_LOGIN },
    });
    expect(page.status).toBe(200);
    expect(bootOf(page.body).config.passkeys).toBe(true);
    expect(bootOf(page.body).views.interactive).toBe(true);
    const inbox = inboxOf(page.body);
    expect(inbox).toContain('data-ask-slug="fleet-routing"');
    expect(inbox).toContain('data-option-id="1"');
    // A desk-only ask has NO controls, NO options, and NO data-ask-slug.
    const prodCard = inbox.slice(
      inbox.indexOf('data-key="ask:prod-deploy"'),
      inbox.indexOf('</article>', inbox.indexOf('data-key="ask:prod-deploy"')),
    );
    expect(prodCard).toContain('Give your approval in the desk session');
    expect(prodCard).not.toContain('option-btn');
    expect(inbox).toContain(
      'Answer here with your passkey or in the desk session.',
    );
    expect(prodCard).not.toContain('data-ask-slug');
    // Doubled question check (#2589): question equal to title is printed once.
    const routineCard = inbox.slice(
      inbox.indexOf('data-key="ask:fleet-routing"'),
      inbox.indexOf(
        '</article>',
        inbox.indexOf('data-key="ask:fleet-routing"'),
      ),
    );
    expect(routineCard).not.toContain('<p class="question">');
  });

  test.each(['secret', 'billing', 'data', 'standing-exception', 'unknown'])(
    'keeps %s in the desk session',
    async (approval) => {
      const t = await setup({ approval });
      const page = await httpCall(t.ports.tailnet, '/', {
        headers: { Host: RP_ID, 'Tailscale-User-Login': OWNER_LOGIN },
      });
      const inbox = inboxOf(page.body);
      expect(inbox).not.toContain('data-ask-slug="prod-deploy"');
      const result = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
        method: 'POST',
        headers: t.tailnetHeaders,
        body: JSON.stringify({ ask: 'prod-deploy', answer: '1' }),
      });
      expect(result.status).toBe(approval === 'unknown' ? 409 : 403);
    },
  );

  test('signs a production text ask without options separately on the tailnet', async () => {
    const t = await setup({
      extraEvents: [
        {
          v: 1,
          ts: '2026-12-10T04:54:00Z',
          by: 'lead:12345678',
          op: 'ask',
          subject: 'ask:prod-note',
          title: 'Confirm production target',
          fields: {
            for: 'owner',
            question: 'Confirm production target',
            answer_kind: 'text',
            approval: 'production',
          },
        },
      ],
    });
    const page = await httpCall(t.ports.tailnet, '/', {
      headers: { Host: RP_ID, 'Tailscale-User-Login': OWNER_LOGIN },
    });
    const inbox = inboxOf(page.body);
    const start = inbox.indexOf('data-key="ask:prod-note"');
    const card = inbox.slice(start, inbox.indexOf('</article>', start));
    expect(card).toContain('Production change');
    expect(card).toContain('Review answer');
    expect(card).not.toContain('Save draft');
    const draft = { ask: 'prod-note', answer: 'Deploy v2' };
    const challenge = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify(draft),
    });
    expect(challenge.status).toBe(200);
    const { nonce, challenge: digest } = JSON.parse(challenge.body);
    const result = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ...draft,
        nonce,
        assertion: makeAssertion(t.key, digest),
      }),
    });
    expect(result.status, result.body).toBe(200);
    const replay = current(t.paths, {
      ownerKeys: [t.key.ownerKey],
      ownerOrigin: ORIGIN,
    });
    expect(replay.subjects['ask:prod-note']).toMatchObject({
      state: 'resolved',
      fields: { answer: 'Deploy v2', answered_by: 'owner:iphone' },
    });
  });

  test.each(['1', '2'])(
    'signs production option %s separately on the tailnet and verifies it on replay',
    async (answer) => {
      const t = await setup();
      const page = await httpCall(t.ports.tailnet, '/', {
        headers: { Host: RP_ID, 'Tailscale-User-Login': OWNER_LOGIN },
      });
      const inbox = inboxOf(page.body);
      const start = inbox.indexOf('data-key="ask:prod-deploy"');
      const card = inbox.slice(start, inbox.indexOf('</article>', start));
      expect(card).toContain('Production change');
      expect(card).toContain('data-ask-slug="prod-deploy"');
      expect(card).not.toContain('Save draft');
      expect(card).toContain(`data-option-id="${answer}"`);
      const draft = { ask: 'prod-deploy', answer };
      const challenge = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
        method: 'POST',
        headers: t.tailnetHeaders,
        body: JSON.stringify(draft),
      });
      expect(challenge.status).toBe(200);
      const { nonce, challenge: digest } = JSON.parse(challenge.body);
      const result = await httpCall(t.ports.tailnet, '/api/ask/answer', {
        method: 'POST',
        headers: t.tailnetHeaders,
        body: JSON.stringify({
          ...draft,
          nonce,
          assertion: makeAssertion(t.key, digest),
        }),
      });
      expect(result.status, result.body).toBe(200);
      const replay = current(t.paths, {
        ownerKeys: [t.key.ownerKey],
        ownerOrigin: ORIGIN,
      });
      expect(replay.subjects['ask:prod-deploy']).toMatchObject({
        state: 'resolved',
        fields: { answer, answered_by: 'owner:iphone' },
      });
    },
  );

  test('full choice, ack, and text flows verify ES256 assertion, update state, and notify lead with slug+option only (G6 V4)', async () => {
    const t = await setup();
    const secretNote = 'Private note text that must never enter agent notices';

    // 1. Choice ask with note
    const chRes = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: '1',
        note: secretNote,
      }),
    });
    expect(chRes.status).toBe(200);
    const ch = JSON.parse(chRes.body) as {
      nonce: string;
      challenge: string;
      rpId: string;
      allowCredentials: string[];
    };
    expect(ch.rpId).toBe(RP_ID);
    expect(ch.allowCredentials).toEqual([t.key.ownerKey.credential_id]);
    expect(decodeBase64Url(ch.challenge)?.length).toBe(32);

    const assertion = makeAssertion(t.key, ch.challenge);
    const ansRes = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: '1',
        note: secretNote,
        nonce: ch.nonce,
        assertion,
      }),
    });
    expect(ansRes.status, ansRes.body).toBe(200);

    // State moved to resolved and verified from scratch by fold.
    const state = current(t.paths, {
      ownerKeys: [t.key.ownerKey],
      ownerOrigin: ORIGIN,
    });
    expect(state.subjects['ask:fleet-routing']!.state).toBe('resolved');
    expect(state.subjects['ask:fleet-routing']!.fields.answer).toBe('1');
    expect(state.subjects['ask:fleet-routing']!.fields.answered_by).toBe(
      'owner:iphone',
    );
    expect(state.asks_open).not.toContain('ask:fleet-routing');

    // G6 V4: lead notice carries ONLY slug and option id, NEVER note or card text.
    expect(t.notices).toEqual(['OWNER ANSWER: ask:fleet-routing option:1']);
    expect(t.notices[0]).not.toContain(secretNote);
    expect(t.askerNotices).toEqual([
      `OWNER ANSWER: ask:fleet-routing ${JSON.stringify({ answer: '1', note: secretNote })}`,
    ]);
    expect(t.notices[0]).not.toContain('Enable now');

    // Rendered Brief moves the card to Answered with the time.
    const page = await httpCall(t.ports.tailnet, '/', {
      headers: { Host: RP_ID, 'Tailscale-User-Login': OWNER_LOGIN },
    });
    const inbox = inboxOf(page.body);
    expect(inbox).toContain('class="sheet rows answered-asks"');
    expect(inbox).toContain('Enable fleet routing?');
    expect(inbox).toContain('Enable now');

    // Replaying the same used challenge fails and changes nothing.
    const replay = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: '1',
        note: secretNote,
        nonce: ch.nonce,
        assertion,
      }),
    });
    expect(replay.status).toBe(400);
    expect(t.askerNotices).toHaveLength(1);
    expect(t.notices).toHaveLength(1);

    // 2. Ack ask
    const ackCh = JSON.parse(
      (
        await httpCall(t.ports.tailnet, '/api/ask/challenge', {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify({ ask: 'ack-notice', answer: 'ack' }),
        })
      ).body,
    ) as { nonce: string; challenge: string };
    const ackRes = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'ack-notice',
        answer: 'ack',
        nonce: ackCh.nonce,
        assertion: makeAssertion(t.key, ackCh.challenge),
      }),
    });
    expect(ackRes.status).toBe(200);
    expect(t.notices[1]).toBe('OWNER ANSWER: ask:ack-notice ack');

    // 3. Text ask: free-text answer never leaks into lead notice (G6 V4)
    const textSecret = 'codename-super-secret';
    const txtCh = JSON.parse(
      (
        await httpCall(t.ports.tailnet, '/api/ask/challenge', {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify({ ask: 'free-text', answer: textSecret }),
        })
      ).body,
    ) as { nonce: string; challenge: string };
    const txtRes = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'free-text',
        answer: textSecret,
        nonce: txtCh.nonce,
        assertion: makeAssertion(t.key, txtCh.challenge),
      }),
    });
    expect(txtRes.status).toBe(200);
    expect(t.notices[2]).toContain('ask:free-text');
    expect(t.notices[2]).not.toContain(textSecret);
  });

  test('binds a linked issue into the verified answer and posts it before releasing the builder', async () => {
    const t = await setup({ issue: '3819' });
    const issue = {
      v: 1,
      ts: '2026-12-10T04:54:00Z',
      by: 'collector:backlog',
      op: 'set',
      subject: 'issue:3819',
      state: 'open',
      fields: { task_role: 'platform', backlog: true },
    };
    writeFileSync(t.paths.log, JSON.stringify(issue) + '\n', { flag: 'a' });
    const available = () =>
      slotIssues(
        current(t.paths, { ownerKeys: [t.key.ownerKey] }),
        'platform',
        new Date(),
      ).map(({ id }) => id);
    expect(available()).toEqual([]);
    const page = await httpCall(t.ports.tailnet, '/', {
      headers: t.tailnetHeaders,
    });
    expect(inboxOf(page.body)).toContain(
      'The answer will be posted on issue #3819.',
    );
    const reply = {
      ask: 'fleet-routing',
      answer: '1',
      note: 'Start with the pilot',
    };
    const post = (path: string, body: unknown) =>
      httpCall(t.ports.tailnet, path, {
        method: 'POST',
        headers: t.tailnetHeaders,
        body: JSON.stringify(body),
      });
    const challenge = await post('/api/ask/challenge', reply);
    expect(challenge.status).toBe(200);
    const ch = JSON.parse(challenge.body);
    expect(
      (
        await post('/api/ask/answer', {
          ...reply,
          nonce: ch.nonce,
          assertion: makeAssertion(t.key, ch.challenge),
        })
      ).status,
    ).toBe(200);
    expect(available()).toEqual([]);
    const before = readFileSync(t.paths.log, 'utf8').trim().split('\n');
    const tampered = before.map((line) => {
      const event = JSON.parse(line);
      if (event.subject !== 'ask:fleet-routing') return line;
      if (event.op === 'ask') event.links = ['issue:3820'];
      if (event.op === 'resolve') event.fields.passkey.issue = '3820';
      return JSON.stringify(event);
    });
    const replay = emptyState();
    foldLines(replay, tampered, {
      ownerKeys: [t.key.ownerKey],
      ownerOrigin: ORIGIN,
    });
    expect(replay.subjects['ask:fleet-routing']!.state).toBe('open');
    const sent: string[][] = [];
    collect([deskIssues], {
      paths: t.paths,
      run: (_command, args) => {
        sent.push(args);
        const response = args[1]?.includes('/comments?')
          ? []
          : { number: 3819, state: 'open', title: 'Factory hold', labels: [] };
        return { code: 0, stdout: JSON.stringify(response), stderr: '' };
      },
    });
    const comment = sent.find((args) => args.includes('--method'));
    expect(comment?.join(' ')).toContain('/issues/3819/comments');
    expect(comment?.at(-1)).toContain('"answer":"1","option":"Enable now"');
    expect(comment?.at(-1)).not.toContain('Start with the pilot');
    expect(available()).toEqual(['3819']);
    expect(issueAnswerContext(current(t.paths), '3819')).toContain(
      '"note":"Start with the pilot","via":"passkey"',
    );
  });

  test('refuses missing assertion, forged Origin, approval ask, expired challenge, note edit, UV off, and wrong ask', async () => {
    const t = await setup({ approval: 'billing' });

    // Missing assertion (agent case) -> refused & logged, changes nothing.
    const noAssertion = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({ ask: 'fleet-routing', answer: '1' }),
    });
    expect(noAssertion.status).toBe(400);
    expect(t.refusals.length).toBeGreaterThan(0);

    // Forged Origin (even with valid Host header) -> 403 (G6 B).
    const badOrigin = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
      method: 'POST',
      headers: { ...t.tailnetHeaders, Origin: 'https://mac.example.ts.net' },
      body: JSON.stringify({ ask: 'fleet-routing', answer: '1' }),
    });
    expect(badOrigin.status).toBe(403);

    // Desk-only approval ask -> 403.
    const approvalCh = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({ ask: 'prod-deploy', answer: '1' }),
    });
    expect(approvalCh.status).toBe(403);

    // Expired challenge (> 2 minutes) -> 410.
    const expCh = JSON.parse(
      (
        await httpCall(t.ports.tailnet, '/api/ask/challenge', {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify({ ask: 'fleet-routing', answer: '1' }),
        })
      ).body,
    ) as { nonce: string; challenge: string };
    t.advance(121_000);
    const expRes = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: '1',
        nonce: expCh.nonce,
        assertion: makeAssertion(t.key, expCh.challenge),
      }),
    });
    expect(expRes.status).toBe(410);

    // Note changed after signing -> 400.
    const noteCh = JSON.parse(
      (
        await httpCall(t.ports.tailnet, '/api/ask/challenge', {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify({
            ask: 'fleet-routing',
            answer: '1',
            note: 'Original',
          }),
        })
      ).body,
    ) as { nonce: string; challenge: string };
    const noteRes = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: '1',
        note: 'Tampered',
        nonce: noteCh.nonce,
        assertion: makeAssertion(t.key, noteCh.challenge),
      }),
    });
    expect(noteRes.status).toBe(400);

    // UV off -> 403.
    const uvCh = JSON.parse(
      (
        await httpCall(t.ports.tailnet, '/api/ask/challenge', {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify({ ask: 'fleet-routing', answer: '1' }),
        })
      ).body,
    ) as { nonce: string; challenge: string };
    const uvRes = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: '1',
        nonce: uvCh.nonce,
        assertion: makeAssertion(t.key, uvCh.challenge, { flags: 0x01 }),
      }),
    });
    expect(uvRes.status).toBe(403);

    // Assertion signed for ack-notice replayed against fleet-routing -> 403.
    const chA = JSON.parse(
      (
        await httpCall(t.ports.tailnet, '/api/ask/challenge', {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify({ ask: 'ack-notice', answer: 'ack' }),
        })
      ).body,
    ) as { nonce: string; challenge: string };
    const chB = JSON.parse(
      (
        await httpCall(t.ports.tailnet, '/api/ask/challenge', {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify({ ask: 'fleet-routing', answer: '1' }),
        })
      ).body,
    ) as { nonce: string; challenge: string };
    const crossAsk = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: '1',
        nonce: chB.nonce,
        assertion: makeAssertion(t.key, chA.challenge),
      }),
    });
    expect(crossAsk.status).toBe(403);

    // Nothing was written to events.jsonl.
    expect(readFileSync(t.paths.log, 'utf8').trim().split('\n')).toHaveLength(
      4,
    );
    expect(t.notices).toEqual([]);
  });

  test('caps outstanding challenges at 20 (oldest dropped) and rate-limits refusal logs (G6 B)', async () => {
    const t = await setup();
    const nonces: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const res = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
        method: 'POST',
        headers: t.tailnetHeaders,
        body: JSON.stringify({ ask: 'fleet-routing', answer: '1' }),
      });
      expect(res.status).toBe(200);
      nonces.push((JSON.parse(res.body) as { nonce: string }).nonce);
    }
    expect(t.answers.pendingCount).toBe(20);
    // The oldest nonce (index 0) was dropped.
    const oldest = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: '1',
        nonce: nonces[0],
        assertion: {
          credential_id: 'a',
          authenticator_data: 'a',
          client_data_json: 'a',
          signature: 'a',
        },
      }),
    });
    expect(oldest.status).toBe(400);

    // Rate-limit refusal logs (configured max 5 per 60s).
    for (let i = 0; i < 12; i += 1) {
      await httpCall(t.ports.tailnet, '/api/ask/answer', {
        method: 'POST',
        headers: t.tailnetHeaders,
        body: JSON.stringify({ ask: 'fleet-routing', answer: '1' }),
      });
    }
    expect(t.refusals.length).toBeLessThanOrEqual(5);
  });

  test('local page links each open non-gated card to configured tailnetOrigin regardless of Host, and never links gated asks', async () => {
    const t = await setup({ approval: 'billing' });
    const localPage = await httpCall(t.ports.local, '/', {
      headers: { Host: `localhost:${t.ports.local}` },
    });
    expect(localPage.status).toBe(200);
    const inbox = inboxOf(localPage.body);
    // Routine card links to configured ORIGIN, never localhost:<port>.
    const routineCard = inbox.slice(
      inbox.indexOf('id="ask-fleet-routing"'),
      inbox.indexOf('</article>', inbox.indexOf('id="ask-fleet-routing"')),
    );
    expect(routineCard).toContain(`href="${ORIGIN}/#ask-fleet-routing"`);
    expect(routineCard).toContain('Answer with your passkey');
    expect(routineCard).not.toContain('localhost');
    expect(routineCard).not.toContain('<button');
    // Approval (gated) card gets NO passkey link.
    const gatedCard = inbox.slice(
      inbox.indexOf('id="ask-prod-deploy"'),
      inbox.indexOf('</article>', inbox.indexOf('id="ask-prod-deploy"')),
    );
    expect(gatedCard).not.toContain('ask-passkey-link');
    expect(gatedCard).not.toContain('Answer with your passkey');
  });

  test('choice ask accepts passkey-verified "other" free-text answer, refuses invalid/missing/tampered text, and renders answered card in Seattle time', async () => {
    const t = await setup({ approval: 'billing' });
    // 1. Refuse answer not in options and not "other".
    const invalidOpt = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({ ask: 'fleet-routing', answer: 'not-an-option' }),
    });
    expect(invalidOpt.status).toBe(400);

    // 2. Refuse "other" without free-text answer_text.
    const missingText = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({ ask: 'fleet-routing', answer: 'other' }),
    });
    expect(missingText.status).toBe(400);

    // 3. Refuse answer_text on a listed option.
    const extraText = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: '1',
        answer_text: 'should not be here',
      }),
    });
    expect(extraText.status).toBe(400);

    // 4. Refuse "other" on a desk-only ask.
    const gatedOther = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'prod-deploy',
        answer: 'other',
        answer_text: 'Bypass approval',
      }),
    });
    expect(gatedOther.status).toBe(403);

    // 5. Tampered answer_text on submit is refused (400).
    const chTamper = JSON.parse(
      (
        await httpCall(t.ports.tailnet, '/api/ask/challenge', {
          method: 'POST',
          headers: t.tailnetHeaders,
          body: JSON.stringify({
            ask: 'fleet-routing',
            answer: 'other',
            answer_text: 'Original choice text',
          }),
        })
      ).body,
    ) as { nonce: string; challenge: string };
    const tamperRes = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: 'other',
        answer_text: 'Tampered choice text',
        nonce: chTamper.nonce,
        assertion: makeAssertion(t.key, chTamper.challenge),
      }),
    });
    expect(tamperRes.status).toBe(400);
    expect(current(t.paths).subjects['ask:fleet-routing']!.state).toBe('open');

    // 6. Valid "other" + answer_text with passkey succeeds end to end.
    const freeText = 'Defer fleet routing until Wave 3';
    const chRes = await httpCall(t.ports.tailnet, '/api/ask/challenge', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: 'other',
        answer_text: freeText,
        note: 'Internal builder note',
      }),
    });
    expect(chRes.status).toBe(200);
    const ch = JSON.parse(chRes.body) as { nonce: string; challenge: string };
    const ansRes = await httpCall(t.ports.tailnet, '/api/ask/answer', {
      method: 'POST',
      headers: t.tailnetHeaders,
      body: JSON.stringify({
        ask: 'fleet-routing',
        answer: 'other',
        answer_text: freeText,
        note: 'Internal builder note',
        nonce: ch.nonce,
        assertion: makeAssertion(t.key, ch.challenge),
      }),
    });
    expect(ansRes.status).toBe(200);
    expect(JSON.parse(ansRes.body)).toMatchObject({
      ok: true,
      ask: 'fleet-routing',
      answer: 'other',
      answer_text: freeText,
      device: 'iphone',
    });

    // Fold independently verifies the passkey assertion with answer_text.
    const folded = current(t.paths, {
      ownerKeys: [t.key.ownerKey],
      ownerOrigin: ORIGIN,
    });
    expect(folded.subjects['ask:fleet-routing']).toMatchObject({
      state: 'resolved',
      fields: {
        answer: 'other',
        answer_text: freeText,
        answered_by: 'owner:iphone',
        answered_via: 'passkey',
      },
    });
    // Lead notice contains identifiers only (never freeText or note, G6 V4).
    expect(t.notices).toEqual([
      'OWNER ANSWER: ask:fleet-routing option:other (read with crewmill-task show ask:fleet-routing)',
    ]);
    // Asker receives the free-text answer and note.
    expect(t.askerNotices).toEqual([
      `OWNER ANSWER: ask:fleet-routing ${JSON.stringify({ answer: 'other', text: freeText, note: 'Internal builder note' })}`,
    ]);

    // Tailnet page moves ask out of Waiting on you and shows it under Answered in Seattle time.
    const page = await httpCall(t.ports.tailnet, '/', {
      headers: { Host: RP_ID, 'Tailscale-User-Login': OWNER_LOGIN },
    });
    const inbox = inboxOf(page.body);
    expect(inbox).not.toContain('data-ask-slug="fleet-routing"');
    const answeredRow =
      /<li class="row answered" data-key="answered:ask:fleet-routing"[\s\S]*?<\/li>/.exec(
        inbox,
      )?.[0];
    expect(answeredRow).toBeDefined();
    expect(answeredRow).toContain(`Other: ${freeText}`);
    // 2026-12-10T05:00:00Z is Dec 9, 9:00 PM PST in Seattle.
    expect(answeredRow).toContain('Dec 9, 9:00 PM PST');
  });
});
