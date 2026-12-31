import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { get, request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { testTempDir } from '../../../testing/temp-dir.ts';
import { writeFixture } from '../fixture.ts';
import type { Alerts } from '../src/alerts.ts';
import type { AnswerRoutes } from '../src/answers.ts';
import {
  createDashboard,
  type Dashboard,
  type DashboardProject,
} from '../src/http.ts';
import { appOf, bootOf } from './page.tsx';
import type { ViewData } from '../ui/data.ts';
import { Store } from '../src/store.ts';
import { NOW } from './fixtures/tonight.ts';
import type { Variant } from './fixtures/variants.ts';
import { bundle } from './bundle.ts';

const here = import.meta.dirname;
let dashboard: Dashboard | undefined;
afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
});

/** A project whose home holds the fixture of `variant`. */
function project(id: string, variant: Variant, answers?: AnswerRoutes) {
  const dir = testTempDir(`dashboard-${id}-`);
  writeFixture(dir, false, variant);
  const store = new Store({
    statePath: join(dir, 'state.json'),
    logPath: join(dir, 'events.jsonl'),
    timeZone: 'America/Los_Angeles',
    now: () => NOW,
  });
  const entry: DashboardProject = { id, store, answers };
  return { dir, store, entry };
}

async function serve(
  projects: DashboardProject[],
  extra: Partial<Parameters<typeof createDashboard>[0]> = {},
) {
  dashboard = createDashboard({
    projects,
    access: {
      ownerLogin: 'owner@example.com',
      tailnetHost: 'mac.example.ts.net',
      localPort: 0,
    },
    publicDir: join(here, '../public'),
    bundle,
    pollMs: 30,
    heartbeatMs: 60_000,
    ...extra,
  });
  return dashboard.listen({ local: 0, tailnet: 0 });
}

function call(
  port: number,
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
) {
  return new Promise<{ status: number; body: string }>((done, fail) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: init.method ?? 'GET',
        headers: init.headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => done({ status: res.statusCode!, body }));
      },
    );
    req.on('error', fail);
    req.end(init.body);
  });
}

/** The `views` messages of a stream. */
function stream(port: number, path: string) {
  const messages: ViewData[] = [];
  let close = () => {};
  const opened = new Promise<void>((ready, fail) => {
    const req = get({ host: '127.0.0.1', port, path }, (res) => {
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
    });
    req.on('error', fail);
    close = () => req.destroy();
  });
  return { messages, opened, close: () => close() };
}

describe('the page of an installation with several projects', () => {
  test('is the first project, with a switcher that marks it and counts what waits for the owner', async () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'alpha');
    const { local } = await serve([shop.entry, blog.entry]);
    const page = await call(local, '/');
    expect(page.status).toBe(200);
    const boot = bootOf(page.body);
    expect(boot.config.project).toBe('shop');
    expect(shop.store.views!.needs).toBeGreaterThan(0);
    expect(boot.views.projects).toEqual([
      { id: 'shop', needs: shop.store.views!.needs },
      { id: 'blog', needs: blog.store.views!.needs },
    ]);
    const app = appOf(page.body);
    // The bar makes room for the select on the phone (style.css `.bar.several`).
    expect(app).toContain('<header class="bar several">');
    expect(app).toContain('<select class="project-pick" aria-label="Project">');
    expect(app).toContain(
      `<option selected value="shop">shop (${shop.store.views!.needs} waiting)</option>`,
    );
    expect(app).toMatch(
      /<option value="blog">blog( \(\d+ waiting\))?<\/option>/,
    );
  });

  test('issue histories and snapshots use the owning project even for equal numbers', async () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'alpha');
    for (const { dir, entry } of [shop, blog]) {
      const path = join(dir, 'state.json');
      const state = JSON.parse(readFileSync(path, 'utf8'));
      state.subjects['issue:17'] = {
        kind: 'issue',
        id: '17',
        title: entry.id,
        state: 'open',
        fields: { backlog: true },
      };
      writeFileSync(path, JSON.stringify(state));
      appendFileSync(
        join(dir, 'events.jsonl'),
        JSON.stringify({
          v: 1,
          ts: new Date(NOW).toISOString(),
          op: 'set',
          subject: 'issue:17',
          fields: { claimed_by: entry.id + ':12345678' },
        }) + '\n',
      );
    }
    const { local } = await serve([shop.entry, blog.entry]);
    const snapshot: ViewData = JSON.parse(
      (await call(local, '/api/views?project=blog')).body,
    );
    expect(
      snapshot.taskProjects?.map(
        (tasks) => tasks.rows.find((row) => row.n === 17)?.project,
      ),
    ).toEqual(['shop', 'blog']);
    expect(
      snapshot.taskProjects?.every((project) =>
        Number.isInteger(project.version),
      ),
    ).toBe(true);
    const path = '/api/issue?subject=issue:17&project=';
    for (const id of ['shop', 'blog']) {
      const result = await call(local, path + id);
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toMatchObject({
        project: id,
        entries: [
          {
            title: 'Claimed by ' + id,
            link: { project: id, subject: 'issue:17' },
          },
        ],
      });
    }
    expect((await call(local, path + 'absent')).status).toBe(404);
    expect(
      (await call(local, '/api/issue?project=shop&subject=issue:98765432'))
        .status,
    ).toBe(404);
    expect(
      (await call(local, '/api/issue?project=shop&subject=pr:17')).status,
    ).toBe(400);
  });

  test('is the project named, with its own views', async () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'alpha');
    const { local } = await serve([shop.entry, blog.entry]);
    const page = await call(local, '/?project=blog');
    const boot = bootOf(page.body);
    expect(boot.config.project).toBe('blog');
    expect(boot.views.model).toEqual(blog.store.views!.model);
    expect(appOf(page.body, '/?project=blog')).toContain(
      '<option selected value="blog">',
    );
    const views = JSON.parse(
      (await call(local, '/api/views?project=blog')).body,
    );
    expect(views.model).toEqual(blog.store.views!.model);
    expect(views.model).not.toEqual(shop.store.views!.model);
    expect(views.projects.map((one: { id: string }) => one.id)).toEqual([
      'shop',
      'blog',
    ]);
    const state = JSON.parse(
      (await call(local, '/api/state?project=blog')).body,
    );
    expect(state).toEqual(blog.store.state);
  });

  test('refuses a project that is not there, on every route about one, and serves the files', async () => {
    const { local } = await serve([
      project('shop', 'tonight').entry,
      project('blog', 'alpha').entry,
    ]);
    for (const path of [
      '/',
      '/api/views',
      '/api/state',
      '/api/stream',
      '/api/task?subject=pr:1&',
    ]) {
      for (const name of ['nope', '', 'SHOP', 'shop%00']) {
        const answer = await call(
          local,
          `${path}${path.includes('?') ? '' : '?'}project=${name}`,
        );
        expect([path, name, answer.status]).toEqual([path, name, 404]);
      }
    }
    expect((await call(local, '/assets/app.css')).status).toBe(200);
    expect((await call(local, '/sw.js?project=nope')).status).toBe(200);
  });

  test("reads a pull request's timeline from the chosen project's own log", async () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'alpha');
    appendFileSync(
      join(shop.dir, 'events.jsonl'),
      JSON.stringify({
        v: 1,
        ts: new Date(NOW).toISOString(),
        op: 'set',
        subject: 'pr:9001',
        state: 'ci',
        title: 'Only in the shop',
      }) + '\n',
    );
    const { local } = await serve([shop.entry, blog.entry]);
    const inShop = await call(local, '/api/task?project=shop&subject=pr:9001');
    expect(inShop.status).toBe(200);
    expect(JSON.parse(inShop.body).title).toBe('Only in the shop');
    expect(
      (await call(local, '/api/task?project=blog&subject=pr:9001')).status,
    ).toBe(404);
  });

  test('a review history change publishes analytics across projects without changing the selected version', async () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'alpha');
    shop.store.options.repository = 'org/shop';
    blog.store.options.repository = 'org/blog';
    const path = join(blog.dir, 'state.json');
    const state = JSON.parse(readFileSync(path, 'utf8'));
    state.repository = 'org/blog';
    delete state.boundary;
    delete state.repositoryHistory;
    writeFileSync(path, JSON.stringify(state));
    writeFileSync(join(blog.dir, 'review-sessions.json'), '[]');
    const { local } = await serve([shop.entry, blog.entry]);
    const initial = JSON.parse(
      (await call(local, '/api/views?project=shop')).body,
    ) as ViewData;
    expect(initial.analytics).toBeUndefined();
    expect(initial.analyticsProjects?.map((s) => s.project)).toEqual([
      'shop',
      'blog',
    ]);
    expect(
      initial.analyticsProjects?.every((s) => typeof s.version === 'number'),
    ).toBe(true);
    const feed = stream(local, '/api/stream?project=shop');
    try {
      await feed.opened;
      const previous = feed.messages.at(-1)!;
      const before = previous.analyticsProjects!.find(
        (s) => s.project === 'blog',
      )!;
      expect(before.unavailable).not.toContain('reviews');
      writeFileSync(join(blog.dir, 'review-sessions.json'), '{');
      await expect
        .poll(
          () =>
            feed.messages
              .at(-1)
              ?.analyticsProjects?.find((s) => s.project === 'blog')
              ?.unavailable,
          { timeout: 5000 },
        )
        .toContain('reviews');
      expect(feed.messages.at(-1)?.version).toBe(previous.version);
    } finally {
      feed.close();
    }
  });

  test('tells a stream of one project about its own changes and every stream about the counts', async () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'empty');
    const { local } = await serve([shop.entry, blog.entry]);
    const shopStream = stream(local, '/api/stream?project=shop');
    const blogStream = stream(local, '/api/stream?project=blog');
    await Promise.all([shopStream.opened, blogStream.opened]);
    const before = shopStream.messages.length;
    writeFixture(blog.dir, false, 'tonight');
    await expect
      .poll(() => shopStream.messages.length, { timeout: 5000 })
      .toBeGreaterThan(before);
    const last = shopStream.messages.at(-1)!;
    // The shop page's views did not change; its switcher now counts the blog's asks.
    expect(last.model).toEqual(shop.store.views!.model);
    expect(blog.store.views!.needs).toBeGreaterThan(0);
    expect(last.projects).toContainEqual({
      id: 'blog',
      needs: blog.store.views!.needs,
    });
    await expect
      .poll(() => JSON.stringify(blogStream.messages.at(-1)?.model), {
        timeout: 5000,
      })
      .toBe(JSON.stringify(blog.store.views!.model));
    // The switcher changed while the shop's own version did not.
    expect(last.version).toBe(shop.store.version);
    shopStream.close();
    blogStream.close();
  });

  test('a session change reaches Agents in another project even when the ask count stays put', async () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'alpha');
    const { local } = await serve([shop.entry, blog.entry]);
    const events = stream(local, '/api/stream?project=shop');
    try {
      await events.opened;
      const path = join(blog.dir, 'state.json');
      const snapshot = JSON.parse(readFileSync(path, 'utf8'));
      snapshot.subjects['agent:lead'] = {
        kind: 'agent',
        id: 'lead',
        fields: {
          session_details: [
            {
              id: '12345678-1111-4222-8333-444444444444',
              status: 'idle',
              provider: 'codex',
            },
          ],
        },
      };
      writeFileSync(path, JSON.stringify(snapshot));
      await expect
        .poll(
          () =>
            events.messages
              .at(-1)
              ?.projects?.find((project) => project.id === 'blog')?.agents,
          { timeout: 5000 },
        )
        .toMatchObject([{ role: 'lead', status: 'idle', provider: 'codex' }]);
      expect(events.messages.at(-1)!.version).toBe(shop.store.version);
    } finally {
      events.close();
    }
  });

  test('Agents streams another project becoming unreadable and recovering without a count change', async () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'alpha');
    const { local } = await serve([shop.entry, blog.entry]);
    const events = stream(local, '/api/stream?project=shop');
    try {
      await events.opened;
      const path = join(blog.dir, 'state.json');
      const snapshot = readFileSync(path, 'utf8');
      const other = () =>
        events.messages
          .at(-1)
          ?.projects?.find((project) => project.id === 'blog');
      await expect
        .poll(other, { timeout: 5000 })
        .toEqual({ id: 'blog', needs: 0 });
      writeFileSync(path, '{');
      await expect
        .poll(other, { timeout: 5000 })
        .toEqual({ id: 'blog', needs: 0, status: 'error' });
      writeFileSync(path, snapshot);
      await expect
        .poll(other, { timeout: 5000 })
        .toEqual({ id: 'blog', needs: 0 });
      expect(events.messages.at(-1)!.version).toBe(shop.store.version);
    } finally {
      events.close();
    }
  });

  test('the other project sees a replacement question even when the count stays the same', async () => {
    const shop = project('shop', 'tonight');
    const site = project('blog', 'alpha');
    const { local } = await serve([shop.entry, site.entry]);
    const events = stream(local, '/api/stream?project=blog');
    try {
      await events.opened;
      const path = join(shop.dir, 'state.json');
      const snapshot = JSON.parse(readFileSync(path, 'utf8'));
      const question = snapshot.subjects[snapshot.asks_open[0]];
      const count = events.messages.at(-1)?.inboxAsks?.length;
      expect(question).toBeDefined();
      question.fields.question = 'Did you read the revised schedule?';
      snapshot.log_lines += 1;
      writeFileSync(path, JSON.stringify(snapshot));
      await expect
        .poll(
          () =>
            events.messages
              .at(-1)
              ?.inboxAsks?.find(
                (a) => a.project === 'shop' && a.slug === question.id,
              )?.question,
          { timeout: 5000 },
        )
        .toBe(question.fields.question);
      expect(events.messages.at(-1)?.inboxAsks?.length).toBe(count);
    } finally {
      events.close();
    }
  });

  test('tells only the streams of a project about a change that stays inside it', async () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'alpha');
    const { local } = await serve([shop.entry, blog.entry]);
    const shopStream = stream(local, '/api/stream?project=shop');
    const blogStream = stream(local, '/api/stream?project=blog');
    await Promise.all([shopStream.opened, blogStream.opened]);
    // Let the first poll settle, then count.
    await new Promise((done) => setTimeout(done, 300));
    const shopBefore = shopStream.messages.length;
    const blogBefore = blogStream.messages.length;
    appendFileSync(
      join(shop.dir, 'events.jsonl'),
      JSON.stringify({
        v: 1,
        ts: '2026-12-01T10:54:58Z',
        by: 'design:check',
        op: 'note',
        subject: 'pr:1397',
        note: 'An event inside the shop',
      }) + '\n',
    );
    await expect
      .poll(() => shopStream.messages.length, { timeout: 5000 })
      .toBeGreaterThan(shopBefore);
    await new Promise((done) => setTimeout(done, 300));
    expect(blogStream.messages.length).toBe(blogBefore);
    shopStream.close();
    blogStream.close();
  });
});

describe('a single project', () => {
  test('a sole registered project uses its sample id even when the switcher is absent', async () => {
    const only = project('shop', 'alpha');
    only.store.options.repository = 'org/shop';
    const { local } = await serve([only.entry]);
    const page = await call(local, '/');
    const boot = bootOf(page.body);
    expect(boot.config.project).toBeUndefined();
    expect(boot.views.analytics?.project).toBe('shop');
    const html = appOf(
      {
        ...boot,
        views: {
          ...boot.views,
          analytics: { ...boot.views.analytics!, unavailable: [] },
        },
      },
      '/#analytics',
    );
    expect(html).toContain('1/1 projects');
    expect(html).not.toContain('Project unavailable');
  });

  test('a named single project refuses another project on an issue read', async () => {
    const shop = project('shop', 'tonight');
    const { local } = await serve([shop.entry]);
    expect(
      (await call(local, '/api/issue?project=absent&subject=issue:1')).status,
    ).toBe(404);
    expect(
      (await call(local, '/api/issue?project=absent&subject=bad')).status,
    ).toBe(404);
  });
  test('has no switcher and no project on its page, and ignores ?project=', async () => {
    const one = project('', 'tonight');
    const { local } = await serve([one.entry]);
    const page = await call(local, '/?project=other');
    expect(page.status).toBe(200);
    expect(bootOf(page.body).config).not.toHaveProperty('project');
    expect(bootOf(page.body).views).not.toHaveProperty('projects');
    expect(appOf(page.body)).not.toContain('project-pick');
    expect(
      JSON.parse((await call(local, '/api/views')).body),
    ).not.toHaveProperty('projects');
  });

  test('is the same through the old option', async () => {
    const one = project('', 'tonight');
    dashboard = createDashboard({
      store: one.store,
      access: { localPort: 0 },
      publicDir: join(here, '../public'),
      bundle,
    });
    const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
    expect(bootOf((await call(local, '/')).body).views.model).toEqual(
      one.store.views!.model,
    );
  });

  test('needs a store, and projects with different ids', () => {
    const options = {
      access: { localPort: 0 },
      publicDir: join(here, '../public'),
      bundle,
    };
    expect(() => createDashboard(options)).toThrow(/needs a store/);
    const a = project('a', 'alpha').entry;
    expect(() =>
      createDashboard({ ...options, projects: [a, { ...a }] }),
    ).toThrow(/must differ/);
  });
});

describe('the switcher', () => {
  test('escapes ids and shows a count only when something waits', async () => {
    const { local } = await serve([
      project('shop', 'tonight').entry,
      project('blog', 'alpha').entry,
    ]);
    const boot = bootOf((await call(local, '/')).body);
    const html = appOf({
      ...boot,
      config: { ...boot.config, project: 'c' },
      views: {
        ...boot.views,
        projects: [
          { id: 'a<b', needs: 0 },
          { id: 'c', needs: 3 },
        ],
      },
    });
    expect(html).toContain('<option value="a&lt;b">a&lt;b</option>');
    expect(html).not.toContain('a<b');
    expect(html).toContain('<option selected value="c">c (3 waiting)</option>');
    expect(html.match(/waiting\)/g)).toHaveLength(1);
  });
});

describe('phone alerts across projects', () => {
  test('announce every project’s asks together, each named by its project', () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'tonight');
    const announce = vi.fn();
    dashboard = createDashboard({
      projects: [shop.entry, blog.entry],
      access: { localPort: 0 },
      publicDir: join(here, '../public'),
      bundle,
      alerts: { announce, announceDeskLimit: vi.fn() } as unknown as Alerts,
    });
    const asks = shop.store.model!.asks;
    expect(asks.length).toBeGreaterThan(0);
    const given = announce.mock.calls.at(-1)![0] as {
      key: string;
      title: string;
      project: string;
    }[];
    expect(given).toHaveLength(asks.length * 2);
    expect(given.map(({ key }) => key)).toEqual([
      ...asks.map(({ key }) => `shop:${key}`),
      ...asks.map(({ key }) => `blog:${key}`),
    ]);
    expect(given.every(({ title }) => /^\[(shop|blog)\] /.test(title))).toBe(
      true,
    );
    expect(given.map(({ project }) => project)).toEqual([
      ...asks.map(() => 'shop'),
      ...asks.map(() => 'blog'),
    ]);
  });

  test('sends only unresolved incidents with their project and a distinct key', () => {
    const projects = [project('shop', 'tonight'), project('blog', 'tonight')];
    const announce = vi.fn();
    dashboard = createDashboard({
      projects: projects.map(({ entry }) => entry),
      access: { localPort: 0 },
      publicDir: join(here, '../public'),
      bundle,
      alerts: { announce, announceDeskLimit: vi.fn() } as unknown as Alerts,
    });
    const open = projects[0]!.store.model!.incidents.filter(
      (item) => item.state !== 'resolved',
    );
    expect(open.length).toBeGreaterThan(0);
    expect(announce.mock.calls.at(-1)![2]).toEqual(
      ['shop', 'blog'].flatMap((project) =>
        open.map((item) => ({
          key: project + ':' + item.key,
          title: '[' + project + '] ' + item.title,
          project,
        })),
      ),
    );
  });

  test('reports simultaneous desk limits for both projects', () => {
    const shop = project('shop', 'tonight');
    const blog = project('blog', 'tonight');
    const incident = {
      session: '12345678',
      account: 'claude',
      until: new Date(NOW + 30 * 60_000).toISOString(),
      observedAt: new Date(NOW).toISOString(),
    };
    for (const { dir } of [shop, blog]) {
      const path = join(dir, 'state.json');
      const snapshot = JSON.parse(readFileSync(path, 'utf8'));
      snapshot.subjects['agent:lead'] = {
        kind: 'agent',
        id: 'lead',
        fields: { desk_limit: incident },
      };
      writeFileSync(path, JSON.stringify(snapshot));
    }
    const announceDeskLimit = vi.fn();
    dashboard = createDashboard({
      projects: [shop.entry, blog.entry],
      access: { localPort: 0 },
      publicDir: join(here, '../public'),
      bundle,
      alerts: { announce: vi.fn(), announceDeskLimit } as unknown as Alerts,
    });
    expect(announceDeskLimit.mock.calls).toEqual([
      [incident, new Date(NOW), 'shop'],
      [incident, new Date(NOW), 'blog'],
    ]);
  });

  test('stay as they were for one project', () => {
    const one = project('', 'tonight');
    const announce = vi.fn();
    dashboard = createDashboard({
      store: one.store,
      access: { localPort: 0 },
      publicDir: join(here, '../public'),
      bundle,
      alerts: { announce, announceDeskLimit: vi.fn() } as unknown as Alerts,
    });
    expect(announce.mock.calls.at(-1)![0]).toEqual(one.store.model!.asks);
  });
});

describe('owner answers', () => {
  const origin = 'https://mac.example.ts.net';
  const answersStub = () => {
    const calls: string[] = [];
    return {
      calls,
      answers: {
        origin,
        issueChallenge: () => {
          calls.push('challenge');
          return { status: 200, body: { nonce: 'n' } };
        },
        submitAnswer: () => {
          calls.push('answer');
          return { status: 200, body: {} };
        },
        recordRefusal: () => undefined,
      } satisfies AnswerRoutes,
    };
  };
  const tailnet = {
    Host: 'mac.example.ts.net',
    'Tailscale-User-Login': 'owner@example.com',
    Origin: origin,
    'Content-Type': 'application/json',
  };
  const post = (port: number, path: string, host?: string) =>
    call(port, path, {
      method: 'POST',
      headers: host ? { ...tailnet, Host: host } : tailnet,
      body: '{}',
    });

  test('route each project to its own answers and refuse a read-only project', async () => {
    const shop = answersStub();
    const blog = answersStub();
    const { tailnet: port } = await serve([
      project('shop', 'tonight', shop.answers).entry,
      project('blog', 'alpha', blog.answers).entry,
      project('quiet', 'empty').entry,
    ]);
    expect((await post(port, '/api/ask/challenge')).status).toBe(200);
    expect((await post(port, '/api/ask/answer?project=blog')).status).toBe(200);
    expect((await post(port, '/api/ask/challenge?project=quiet')).status).toBe(
      405,
    );
    expect((await post(port, '/api/ask/answer?project=unknown')).status).toBe(
      404,
    );
    expect(
      (await post(port, '/api/ask/answer?project=missing', 'wrong.example'))
        .status,
    ).toBe(421);
    expect(shop.calls).toEqual(['challenge']);
    expect(blog.calls).toEqual(['answer']);
  });

  test('several projects without them are read-only on the tailnet too: no passkey script, no answer route', async () => {
    const { tailnet: port } = await serve([
      project('shop', 'tonight').entry,
      project('blog', 'alpha').entry,
    ]);
    for (const name of ['shop', 'blog']) {
      const page = await call(port, `/?project=${name}`, { headers: tailnet });
      expect(page.status).toBe(200);
      expect(bootOf(page.body).views.interactive).toBe(false);
      for (const route of ['challenge', 'answer'])
        expect(
          (await post(port, `/api/ask/${route}?project=${name}`)).status,
        ).toBe(405);
    }
  });

  test('of one project reach its own answers on both routes, only on the tailnet port', async () => {
    const one = answersStub();
    const { local, tailnet: port } = await serve([
      project('', 'tonight', one.answers).entry,
    ]);
    expect((await post(port, '/api/ask/challenge')).status).toBe(200);
    expect((await post(port, '/api/ask/answer?project=ignored')).status).toBe(
      200,
    );
    expect(one.calls).toEqual(['challenge', 'answer']);
    expect(
      (await post(local, '/api/ask/challenge', `127.0.0.1:${local}`)).status,
    ).toBe(405);
    expect(one.calls).toEqual(['challenge', 'answer']);
    const page = await call(port, '/', { headers: tailnet });
    expect(bootOf(page.body).views.interactive).toBe(true);
  });

  test('of a project without them are refused, not sent to anyone', async () => {
    const { tailnet: port } = await serve([project('', 'tonight').entry]);
    expect((await post(port, '/api/ask/challenge')).status).toBe(405);
  });
});
