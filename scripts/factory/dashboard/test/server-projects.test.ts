import {
  execFileSync,
  fork,
  spawn,
  type ChildProcess,
} from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { standIn } from '../../../testing/stand-in.ts';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { factoryPaths, ownerLogPrefix } from '../../log.ts';
import {
  FACTORY_ROOT,
  OWNER_KEYS_REL,
  parseOwnerRegistry,
} from '../../passkey.ts';
import { projectEnv, type Registry } from '../../projects.ts';
import { realRunner } from '../../runner.ts';
import { SESSION_ID_VARIABLES } from '../../runtime/runtime.ts';
import { writeInstallationSettings } from '../../runtime/settings.ts';
import { createStandaloneRuntime } from '../../runtime/standalone/runtime.ts';
import { createSessionStore } from '../../runtime/standalone/store.ts';
import type { FactoryState } from '../../fold.ts';
import type { FactoryEvent } from '../../schema.ts';
import type { ProjectFile } from '../../project-types.ts';
import {
  defaultProjectYaml,
  fixtureGit,
  projectFixture,
} from '../../test/project-fixture.ts';
import { writeFixture } from '../fixture.ts';
import { OwnerDevices } from '../src/owner-devices.ts';
import { makeAssertion, makeKey, ORIGIN, RP_ID } from './passkey-fixture.ts';
import { bootOf, chatHtml } from './page.tsx';
import type { ChatData } from '../ui/chat.tsx';

/** The clock the chat panel renders times with; any is fine here. */
const CHAT_CLOCK = { now: Date.now(), timeZone: 'America/Los_Angeles' };
import type {
  ProjectLogOperation,
  ProjectLogResult,
} from './project-log-process.ts';

const entry = join(import.meta.dirname, '../server.ts');
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

/** Starts the real server on `home`, and gives its output and how it ends. */
function spawnServer(
  home: string,
  product: string,
  settings: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = process.env,
) {
  const preload = join(home, 'listen.mjs');
  writeFileSync(
    preload,
    `import { Server } from 'node:net';
import { mock } from 'node:test';
const listen = Server.prototype.listen;
mock.method(Server.prototype, 'listen', function (_port, ...args) {
  return listen.call(this, 0, ...args);
});
`,
  );
  const config = join(home, 'dashboard.json');
  writeFileSync(config, JSON.stringify(settings));
  const child = fork(entry, {
    cwd: product,
    env: {
      ...env,
      FACTORY_DASHBOARD_CONFIG: config,
      FACTORY_DASHBOARD_RESTART_ON_CHANGE: '0',
      FACTORY_DASHBOARD_NOW: new Date(1_790_000_000_000).toISOString(),
      FACTORY_HOME: home,
      FACTORY_DATA: home,
      FACTORY_PRODUCT_DIR: product,
    },
    execArgv: [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--import',
      preload,
    ],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.push(child);
  let output = '';
  for (const stream of [child.stdout!, child.stderr!])
    stream.on('data', (data: Buffer) => {
      output += data.toString();
    });
  return { output: () => output, exit: () => once(child, 'exit') };
}

/** Starts it and resolves with its addresses once it listens. */
async function start(
  home: string,
  product: string,
  settings: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = process.env,
) {
  const { output } = spawnServer(home, product, settings, env);
  // Both sockets are already bound, but stdout can deliver these lines in
  // separate chunks. Wait for both complete addresses before making requests.
  const addresses =
    /this Mac: (http:\/\/127\.0\.0\.1:\d+\/)\r?\n\s*tailnet:\s+(127\.0\.0\.1:\d+),/;
  await expect.poll(output, { timeout: 10_000 }).toMatch(addresses);
  const [, url, tailnet] = addresses.exec(output())!;
  return { output, url: url!, tailnet: `http://${tailnet}/` };
}

/** Reuse the project's configured process for sequential log inspections. */
function startProjectLogInspector(env: NodeJS.ProcessEnv) {
  const child = fork(join(import.meta.dirname, 'project-log-process.ts'), {
    cwd: env.FACTORY_PRODUCT_DIR,
    env,
    execArgv: [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
    ],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  children.push(child);
  return async <T extends ProjectLogOperation>(operation: T) => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const reply = once(child, 'message', options);
    const disconnected = once(child, 'disconnect', options).then(() => {
      throw new Error('Project log inspector disconnected');
    });
    const sent = new Promise<void>((resolve, reject) => {
      child.send(operation, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    try {
      const [[result]] = await Promise.all([
        Promise.race([reply, disconnected]),
        sent,
      ]);
      return result as ProjectLogResult<T>;
    } finally {
      controller.abort();
    }
  };
}

test('serves each enabled project of a registry from its own home, the first by default', async () => {
  const home = realpathSync(testTempDir('dashboard-projects-'));
  const product = projectFixture(join(home, 'product'));
  writeFixture(home, false, 'tonight');
  mkdirSync(join(home, 'projects/blog'), { recursive: true });
  writeFixture(join(home, 'projects/blog'), false, 'alpha');
  writeFixture(join(home, 'projects/quiet'), false, 'empty');
  writeFileSync(
    join(home, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'shop', repo: 'acme/shop', home: '.', enabled: true },
        { id: 'blog', repo: 'acme/blog', home: 'projects/blog', enabled: true },
        {
          id: 'quiet',
          repo: 'acme/quiet',
          home: 'projects/quiet',
          enabled: false,
        },
      ],
    }),
  );
  const server = await start(home, product);
  const page = async (path: string) => {
    const response = await fetch(new URL(path, server.url), {
      signal: AbortSignal.timeout(3_000),
    });
    return { status: response.status, body: await response.text() };
  };
  const first = await page('');
  expect(first.status).toBe(200);
  expect(bootOf(first.body).config.project).toBe('shop');
  expect(bootOf(first.body).views.projects?.map((one) => one.id)).toEqual([
    'shop',
    'blog',
  ]);
  expect(first.body).not.toContain('quiet');
  const second = await page('?project=blog');
  expect(bootOf(second.body).config.project).toBe('blog');
  const views = async (name: string) =>
    JSON.parse((await page(`api/views?project=${name}`)).body) as {
      model: unknown;
    };
  // Each project independently fills in the loading page.
  for (const name of ['blog', 'shop'])
    await expect
      .poll(async () => (await views(name)).model, { timeout: 10000 })
      .toBeTruthy();
  expect((await views('blog')).model).not.toEqual((await views('shop')).model);
  expect(second.status).toBe(200);
  expect((await page('?project=quiet')).status).toBe(404);
  expect(server.output()).toContain(join(home, 'projects/blog'));
});

test('without a registry serves the data folder as before', async () => {
  const home = realpathSync(testTempDir('dashboard-one-'));
  const product = projectFixture(join(home, 'product'));
  writeFixture(home, false, 'tonight');
  const server = await start(home, product);
  const response = await fetch(server.url, {
    signal: AbortSignal.timeout(3_000),
  });
  const body = await response.text();
  expect(response.status).toBe(200);
  expect(body).not.toContain('data-project');
  expect(body).not.toContain('id="projects"');
});

test('a request after a long blocking command does not reuse a connection the server closed', async () => {
  // A server in another process that closes idle connections after 2 s,
  // standing in for the dashboard's 5 s keep-alive timeout.
  const child = spawn(
    process.execPath,
    [
      '--eval',
      `const server = require('node:http').createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      });
      server.keepAliveTimeout = 2000;
      server.listen(0, '127.0.0.1', () => console.log(server.address().port));`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  try {
    const [chunk] = (await once(child.stdout!, 'data')) as [Buffer];
    const target = `http://127.0.0.1:${Number(chunk.toString())}/`;
    expect((await post(target, 'first', {})).status).toBe(200);
    // Stop this process reading the server's close, as the synchronous Git
    // fixture commands do, for longer than the idle timeout.
    execFileSync('sleep', ['3.5']);
    expect((await post(target, 'second', {})).status).toBe(200);
  } finally {
    child.kill();
  }
});

const tailnetSettings = {
  owner_login: 'owner@example.com',
  tailnet_host: 'mac.example.ts.net',
};

/**
 * One request on its own connection. The tests below run slow synchronous
 * commands (`execFileSync`) between requests, which stop this process reading
 * from its sockets. A pooled keep-alive connection that the server closed
 * after its idle timeout (5 s) in that time is still taken from the pool, and
 * the request on it fails with `ECONNRESET` (issue 4439).
 */
function post(
  target: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return new Promise<{ status: number; body: Record<string, unknown> }>(
    (done, fail) => {
      const url = new URL(path, target);
      const req = request(
        {
          agent: false,
          host: '127.0.0.1',
          port: url.port,
          path: url.pathname + url.search,
          method: 'POST',
          headers: {
            Host: RP_ID,
            'Tailscale-User-Login': 'owner@example.com',
            Origin: ORIGIN,
            'Content-Type': 'application/json',
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            done({
              status: res.statusCode!,
              body: res.headers['content-type']?.startsWith('application/json')
                ? JSON.parse(Buffer.concat(chunks).toString('utf8'))
                : {},
            }),
          );
        },
      );
      req.on('error', fail);
      req.end(JSON.stringify(body));
    },
  );
}

test('keeps passkey answering for a standalone project and accepts a registered project outside the data folder', async () => {
  const one = realpathSync(testTempDir('dashboard-answers-one-'));
  writeFixture(one, false, 'tonight');
  const single = await start(
    one,
    projectFixture(join(one, 'product')),
    tailnetSettings,
  );
  expect(
    (
      await post(
        single.tailnet,
        'api/ask/challenge',
        {},
        { Origin: 'https://wrong.example' },
      )
    ).status,
  ).toBe(403);

  const away = realpathSync(testTempDir('dashboard-answers-away-'));
  writeFixture(join(away, 'projects/blog'), false, 'alpha');
  writeFileSync(
    join(away, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        { id: 'blog', repo: 'acme/blog', home: 'projects/blog', enabled: true },
      ],
    }),
  );
  const elsewhere = await start(
    away,
    projectFixture(join(away, 'product')),
    tailnetSettings,
  );
  expect(
    (
      await post(
        elsewhere.tailnet,
        'api/ask/challenge',
        {},
        { Origin: 'https://wrong.example' },
      )
    ).status,
  ).toBe(403);
  expect(
    (await post(elsewhere.tailnet, 'api/ask/challenge?project=shop', {}))
      .status,
  ).toBe(404);
});

test('a registry with no enabled project is an error, not the data folder', async () => {
  const home = realpathSync(testTempDir('dashboard-none-'));
  writeFixture(home, false, 'tonight');
  writeFileSync(
    join(home, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [{ id: 'shop', repo: 'acme/shop', home: '.', enabled: false }],
    }),
  );
  const server = spawnServer(home, projectFixture(join(home, 'product')));
  const [code] = await server.exit();
  expect(code).not.toBe(0);
  expect(server.output()).toContain('has no enabled project');
});

const answerAsk = { ask: 'shipping-policy', answer: 'ack' };
const openedAt = '2026-12-10T04:30:00Z';

/**
 * The registered owner keys as the dashboard reads them, from a test-local
 * Git remote with real commits and fetches: a `git` on `PATH` that runs in
 * the key repository whenever it is run in the factory's own checkout.
 */
function ownerKeysRemote(home: string) {
  const keyRepo = join(home, 'keys');
  const keyFile = join(keyRepo, OWNER_KEYS_REL);
  mkdirSync(dirname(keyFile), { recursive: true });
  fixtureGit(keyRepo, 'init', '--quiet', '--initial-branch=main');
  fixtureGit(keyRepo, 'remote', 'add', 'origin', '.');
  const key = makeKey();
  const commitKeys = (raw: string) => {
    writeFileSync(keyFile, raw);
    fixtureGit(keyRepo, 'add', OWNER_KEYS_REL);
    fixtureGit(keyRepo, 'commit', '--quiet', '-m', 'Owner key registry');
    fixtureGit(keyRepo, 'fetch', '--quiet', 'origin', 'main');
  };
  commitKeys(JSON.stringify([key.ownerKey]));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  standIn(
    join(bin, 'git'),
    `#!/bin/sh
if [ "$(pwd -P)" = "$TEST_FACTORY_ROOT" ]; then
  exec "$TEST_REAL_GIT" -C "$TEST_KEY_REPO" "$@"
fi
exec "$TEST_REAL_GIT" "$@"
`,
  );
  const keyEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TEST_FACTORY_ROOT: realpathSync(FACTORY_ROOT),
    TEST_REAL_GIT: execFileSync('which', ['git'], { encoding: 'utf8' }).trim(),
    TEST_KEY_REPO: keyRepo,
  };
  return { key, keyFile, commitKeys, bin, keyEnv };
}

async function twoAnswerProjects() {
  const home = realpathSync(testTempDir('dashboard-passkey-projects-'));
  const registry: Registry = {
    version: 1,
    projects: [
      { id: 'shop', repo: 'acme/shop', home: '.', enabled: true },
      { id: 'blog', repo: 'acme/blog', home: 'projects/blog', enabled: true },
    ],
  };
  const shopProduct = projectFixture(join(home, 'product'));
  const blogConfig = parse(defaultProjectYaml()) as ProjectFile;
  blogConfig.product.repo = 'acme/blog';
  blogConfig.project.team = 'blog';
  blogConfig.builderSeats.push({
    role: 'editorial',
    row: 'Editorial',
    key: 'editorial',
    label: 'editorial',
  });
  projectFixture(join(home, 'projects/blog/product'), stringify(blogConfig));
  writeFileSync(join(home, 'projects.json'), JSON.stringify(registry));

  const { key, keyFile, commitKeys, bin, keyEnv } = ownerKeysRemote(home);

  const sessions = [
    {
      asker: '11111111-1111-4111-8111-111111111111',
      desk: '22222222-2222-4222-8222-222222222222',
      role: 'platform',
      row: 'Platform',
    },
    {
      asker: '33333333-3333-4333-8333-333333333333',
      desk: '44444444-4444-4444-8444-444444444444',
      role: 'editorial',
      row: 'Editorial',
    },
  ];
  const notices = join(home, 'notices.jsonl');
  writeFileSync(notices, '');
  standIn(
    join(bin, 'paseo'),
    `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const [verb, id, message] = process.argv.slice(2);
if (verb === 'ls') {
  console.log(${JSON.stringify(
    JSON.stringify(
      registry.projects.flatMap(({ id }, index) => {
        const { asker, desk, role } = sessions[index]!;
        return [
          { id: asker, status: 'idle', labels: { team: id, role } },
          { id: desk, status: 'idle', labels: { team: id, role: 'lead' } },
        ];
      }),
    ),
  )});
} else if (verb === 'inspect') {
  console.log(JSON.stringify({ Id: id, Archived: false, UpdatedAt: '2026-12-10T04:00:00Z' }));
} else if (verb === 'send') {
  appendFileSync(process.env.TEST_NOTICES, JSON.stringify([id, message]) + '\\n');
} else {
  process.exitCode = 1;
}
`,
  );
  const env = { ...keyEnv, TEST_NOTICES: notices };
  const projects = [];
  for (const [index, entry] of registry.projects.entries()) {
    const scoped = projectEnv(registry, home, entry, env);
    const paths = factoryPaths(scoped);
    const { asker, desk, role, row } = sessions[index]!;
    const opening = (ask: string, question: string): FactoryEvent => ({
      v: 1,
      ts: openedAt,
      by: `${role}:${asker.slice(0, 8)}`,
      op: 'ask',
      subject: `ask:${ask}`,
      title: question,
      fields: { for: 'owner', question, answer_kind: 'ack' },
    });
    const original =
      [
        opening(answerAsk.ask, 'Acknowledge the shipping policy?'),
        opening(`${entry.id}-follow-up`, `Review ${entry.id}'s schedule?`),
      ]
        .map((event) => JSON.stringify(event))
        .join('\n') + '\n';
    writeFileSync(paths.log, original);
    writeFileSync(
      join(paths.root, 'roster.md'),
      `## Roster

| Role | Session |
| --- | --- |
| Lead | ${desk} |
| ${row} | ${asker} |
`,
    );
    const run = startProjectLogInspector(scoped);
    await run('snapshot');
    projects.push({
      ...entry,
      paths,
      original,
      asker,
      desk,
      state: () => run('state'),
      doctor: () => run('doctor'),
    });
  }
  const server = await start(home, shopProduct, tailnetSettings, env);
  const challenge = async (project: string, fields = answerAsk) => {
    const result = await post(
      server.tailnet,
      `api/ask/challenge?project=${project}`,
      fields,
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body as { challenge: string; nonce: string };
  };
  const submit = (
    project: string,
    issued: Awaited<ReturnType<typeof challenge>>,
  ) =>
    post(server.tailnet, `api/ask/answer?project=${project}`, {
      ...answerAsk,
      nonce: issued.nonce,
      assertion: makeAssertion(key, issued.challenge),
    });
  return {
    key,
    keyFile,
    commitKeys,
    server,
    challenge,
    submit,
    shop: projects[0]!,
    blog: projects[1]!,
    notices: () =>
      readFileSync(notices, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as [string, string]),
  };
}

test('binds owner proofs to the repository even for the same ask and log instance', async () => {
  const t = await twoAnswerProjects();
  const issued = await t.challenge('blog');
  expect((await t.submit('shop', issued)).status).toBe(400);
  expect(readFileSync(t.shop.paths.log, 'utf8')).toBe(t.shop.original);
  expect((await t.submit('blog', issued)).status).toBe(200);

  const resolved = readFileSync(t.blog.paths.log, 'utf8')
    .trim()
    .split('\n')
    .at(-1)!;
  const proof = JSON.parse(resolved);
  expect(proof.fields.passkey.repository).toBe('acme/blog');

  // Independently fold in Shop, whose matching ask has the same log line.
  appendFileSync(t.shop.paths.log, resolved + '\n');
  expect((await t.shop.state()).subjects['ask:shipping-policy']?.state).toBe(
    'open',
  );
  expect((await t.shop.doctor()).lines.join('\n')).toContain(
    'passkey proof does not belong to this repository',
  );
  proof.fields.passkey.repository = 'acme/shop';
  writeFileSync(
    t.shop.paths.log,
    t.shop.original + JSON.stringify(proof) + '\n',
  );
  expect((await t.shop.state()).subjects['ask:shipping-policy']?.state).toBe(
    'open',
  );
  expect((await t.shop.doctor()).lines.join('\n')).toContain(
    'clientDataJSON challenge mismatch',
  );
  expect((await t.blog.doctor()).ok).toBe(true);
});

test('writes and notifies under each project’s own roles, team and snapshot', async () => {
  const t = await twoAnswerProjects();
  expect(
    (await post(t.server.url, 'api/ask/challenge?project=blog', answerAsk))
      .status,
  ).toBe(405);
  expect(
    (
      await post(
        t.server.tailnet,
        'api/ask/challenge?project=unknown',
        answerAsk,
      )
    ).status,
  ).toBe(404);

  expect((await t.submit('blog', await t.challenge('blog'))).status).toBe(200);
  expect(readFileSync(t.shop.paths.log, 'utf8')).toBe(t.shop.original);
  expect((await t.submit('shop', await t.challenge('shop'))).status).toBe(200);
  for (const project of [t.shop, t.blog]) {
    const snapshot = JSON.parse(
      readFileSync(project.paths.state, 'utf8'),
    ) as FactoryState;
    expect(snapshot.subjects['ask:shipping-policy']?.state).toBe('resolved');
    expect(snapshot.subjects[`ask:${project.id}-follow-up`]?.state).toBe(
      'open',
    );
    const byRecipient = new Map(t.notices());
    expect(byRecipient.get(project.asker), t.server.output()).toBe(
      'OWNER ANSWER: ask:shipping-policy {"answer":"ack"}',
    );
    expect(byRecipient.get(project.desk)).toContain(
      `[${project.id}] OWNER ANSWER: ask:shipping-policy ack`,
    );
    expect(byRecipient.get(project.desk)).toContain(
      `"ask":"ask:${project.id}-follow-up"`,
    );
    expect(byRecipient.get(project.desk)).not.toContain(
      project.id === 'shop' ? 'blog-follow-up' : 'shop-follow-up',
    );
  }
  expect(t.notices()).toHaveLength(4);
});

test('signs and verifies an independent removal checkpoint for both project logs', async () => {
  const t = await twoAnswerProjects();
  expect((await t.submit('shop', await t.challenge('shop'))).status).toBe(200);
  expect((await t.submit('blog', await t.challenge('blog'))).status).toBe(200);
  const survivor = makeKey('mac', 'cred-dash-2');
  const devices = new OwnerDevices({
    origin: ORIGIN,
    logs: () =>
      new Map([
        [t.shop.repo, t.shop.paths],
        [t.blog.repo, t.blog.paths],
      ]),
    loadKeys: () => {
      const raw = readFileSync(t.keyFile, 'utf8');
      return {
        ...parseOwnerRegistry(raw),
        fetched: true,
        registry: { raw, commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
      };
    },
    publish: async ({ content }) => {
      t.commitKeys(content);
      return 'https://github.com/acme/crewmill/pull/1';
    },
  });
  const confirm = async (change: unknown, signer: typeof t.key) => {
    const pending = devices.issue(change);
    expect(pending.status).toBe(200);
    const { nonce, challenge } = pending.body as {
      nonce: string;
      challenge: string;
    };
    return devices.submit({
      nonce,
      assertion: makeAssertion(signer, challenge),
    });
  };
  expect(
    (await confirm({ action: 'add', entry: survivor.ownerKey }, t.key)).status,
  ).toBe(201);

  const pendingShop = await t.challenge('shop', {
    ask: 'shop-follow-up',
    answer: 'ack',
  });
  const removal = { action: 'remove', fingerprint: t.key.ownerKey.fingerprint };
  const issued = devices.issue(removal);
  expect(issued.status).toBe(200);
  const { nonce, challenge } = issued.body as {
    nonce: string;
    challenge: string;
  };
  const shopEnd = ownerLogPrefix(t.shop.paths);
  const blogEnd = ownerLogPrefix(t.blog.paths);
  expect(shopEnd.sha256).not.toBe(blogEnd.sha256);
  expect(
    (
      await devices.submit({
        nonce,
        assertion: makeAssertion(survivor, challenge),
      })
    ).status,
  ).toBe(201);
  expect(parseOwnerRegistry(readFileSync(t.keyFile, 'utf8')).revoked).toEqual([
    {
      key: t.key.ownerKey,
      reason: 'removed',
      log_prefixes: {
        [t.shop.repo]: shopEnd,
        [t.blog.repo]: blogEnd,
      },
    },
  ]);
  for (const project of [t.shop, t.blog]) {
    expect((await project.doctor()).ok).toBe(true);
    expect((await project.state()).subjects['ask:shipping-policy']?.state).toBe(
      'resolved',
    );
  }
  expect(
    (
      await post(t.server.tailnet, 'api/ask/answer?project=shop', {
        ask: 'shop-follow-up',
        answer: 'ack',
        nonce: pendingShop.nonce,
        assertion: makeAssertion(t.key, pendingShop.challenge),
      })
    ).status,
  ).toBe(403);
  expect((await t.shop.state()).subjects['ask:shop-follow-up']?.state).toBe(
    'open',
  );

  const cleanBlog = readFileSync(t.blog.paths.log, 'utf8');
  appendFileSync(
    t.blog.paths.log,
    JSON.stringify({
      v: 1,
      ts: openedAt,
      by: 'lead:44444444',
      op: 'ask',
      subject: 'ask:later',
      title: 'Later question',
      fields: { question: 'Later question', for: 'owner', answer_kind: 'ack' },
    }) + '\n',
  );
  expect((await t.blog.doctor()).ok).toBe(true);
  expect((await t.blog.state()).subjects['ask:later']?.state).toBe('open');
  writeFileSync(
    t.blog.paths.log,
    cleanBlog.replace('shipping policy', 'shipping method'),
  );
  expect((await t.blog.doctor()).lines.join('\n')).toContain(
    'revocation log checkpoint does not match',
  );
  expect((await t.shop.doctor()).ok).toBe(true);
});

test('the chat page reads a standalone lead and sends it the owner’s passkey-confirmed message once, through the project’s own process', async () => {
  const home = realpathSync(testTempDir('dashboard-chat-'));
  writeFixture(home, false, 'tonight');
  const product = projectFixture(join(home, 'product'));
  const team = (parse(defaultProjectYaml()) as ProjectFile).project.team;
  const { key, keyEnv } = ownerKeysRemote(home);
  // The owner's shell: no agent session of its own.
  const env = { ...keyEnv };
  for (const name of [...SESSION_ID_VARIABLES, 'FACTORY_AGENT_ROLE'])
    delete env[name];
  writeInstallationSettings(home, { runtime: 'standalone' }, env);
  const sessions = createStandaloneRuntime({
    home,
    run: realRunner,
    env: { ...env, FACTORY_HOME: home, FACTORY_PRODUCT_DIR: product },
  });
  const lead = sessions.start({
    role: 'lead',
    entry: { provider: 'claude', model: 'claude-opus-5-5', mode: 'auto' },
    workspace: { folder: product },
    labels: { team, role: 'lead', phase: '2' },
    prompt: 'You are the lead <b>here</b>.',
    interactive: true,
  }).id!;
  writeFileSync(
    join(home, 'roster.md'),
    `## Roster

| Role | Session |
| --- | --- |
| Lead | ${lead} |
`,
  );
  const server = await start(home, product, tailnetSettings, env);
  const tailnetHeaders = {
    Host: RP_ID,
    'Tailscale-User-Login': 'owner@example.com',
  };
  const wrong = await fetch(new URL('api/goals?project=unknown', server.url));
  expect(wrong.status).toBe(404);
  for (const route of ['challenge', 'send']) {
    const rejected = await post(
      server.tailnet,
      'api/chat/' + route + '?project=unknown',
      { role: 'lead', text: 'Wrong project' },
    );
    expect(rejected.status).toBe(404);
  }
  const invalidGoal = await fetch(new URL('api/goals?goal=bad', server.url));
  expect(invalidGoal.status, server.output()).toBe(400);
  expect(invalidGoal.headers.get('cache-control')).toBe('no-store');
  const view = await fetch(new URL('api/chat?role=lead', server.url));
  expect(view.status, server.output()).toBe(200);
  const read = (await view.json()) as ChatData;
  expect(chatHtml(read, CHAT_CLOCK)).toContain(
    'You are the lead &lt;b>here&lt;/b>.',
  );
  expect(read.sendable).toBe(false);

  const output = async (session: string) => {
    const response = await fetch(
      new URL(
        'api/chat?role=lead&session=' + encodeURIComponent(session),
        server.url,
      ),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as ChatData;
  };
  expect((await output(lead)).events).toEqual(read.events);
  expect((await output('reassigned')).events).toEqual([]);

  const text = 'Hello from the dashboard.';
  const challenge = await post(server.tailnet, 'api/chat/challenge', {
    role: 'lead',
    text,
  });
  expect(challenge.status, JSON.stringify(challenge.body)).toBe(200);
  const signed = {
    role: 'lead',
    text,
    nonce: challenge.body.nonce,
    assertion: makeAssertion(key, challenge.body.challenge as string),
  };
  const sent = await post(server.tailnet, 'api/chat/send', signed);
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  expect((await post(server.tailnet, 'api/chat/send', signed)).status).toBe(
    400,
  );
  const inbox = createSessionStore({ home, env })
    .inbox(lead)
    .map(({ message }) => [message.text, message.behavior]);
  expect(inbox).toEqual([
    ['You are the lead <b>here</b>.', 'queue'],
    [text, 'steer'],
  ]);
  const after = await new Promise<string>((done, fail) =>
    request(
      {
        agent: false,
        host: '127.0.0.1',
        port: new URL(server.tailnet).port,
        path: '/api/chat?role=lead',
        headers: tailnetHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
      },
    )
      .on('error', fail)
      .end(),
  );
  const shown = JSON.parse(after) as ChatData;
  expect(shown.sendable).toBe(true);
  expect(chatHtml(shown, CHAT_CLOCK)).toContain(`<p class="chat-who">You · `);
  expect(chatHtml(shown, CHAT_CLOCK)).toContain(text);
});

const bundledFont = readFileSync(
  join(import.meta.dirname, '../public/fonts/inter-tight.woff2'),
);

test.each([
  {
    brings: 'its own font',
    font: Buffer.from('wOF2 the project’s own heading font'),
    served: 'its own',
    warns: false,
  },
  {
    brings: 'no font',
    font: undefined,
    served: 'bundled',
    warns: false,
  },
  {
    brings: 'a file that is no font',
    font: Buffer.from('not a font'),
    served: 'bundled',
    warns: true,
  },
])(
  'headings are drawn with the $served font for a project that brings $brings',
  async ({ font, served, warns }) => {
    const product = projectFixture(testTempDir('dashboard-font-product-'));
    if (font) {
      writeFileSync(join(product, '.factory/dashboard-font.woff2'), font);
      fixtureGit(product, 'add', '.factory');
      fixtureGit(product, 'commit', '-qm', 'Dashboard font');
      fixtureGit(product, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    }
    const home = testTempDir('dashboard-font-home-');
    writeFixture(home, false, 'tonight');
    const { url, output } = await start(home, product);
    const response = await fetch(new URL('/fonts/display.woff2', url));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
      served === 'its own' ? font : bundledFont,
    );
    expect(output().includes('keeps its own heading font')).toBe(warns);
  },
);
