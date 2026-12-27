/**
 * The dashboard's browser check: every view of every fixture variant at
 * 390 x 844, 1024 x 768 and 1440 x 900, light and dark, in Chromium. It fails
 * on a console error, horizontal overflow, a child spilling out of its box,
 * or a label its box clips (ellipsis truncation is meant and allowed), and
 * saves a full-page screenshot of each for a pixel pass.
 *
 * It renders the setup page the same way: a plan with every preview open, a
 * failed read and a read going; and the tailnet setup page with Apply, an
 * apply going, and the outcomes an apply can have. Then it applies a step
 * through the page with a stand-in passkey, and a stale one.
 *
 * Then it checks the page live: a new event rises into the Log, a new
 * snapshot's ask reaches Needs you and the badge, the section links switch
 * views, and the page says "Reconnecting" while the server is down and
 * recovers by itself when it is back.
 *
 *   node --disable-warning=ExperimentalWarning --experimental-strip-types \
 *     scripts/factory/dashboard/check.ts <out dir> [variant ...]
 *
 * Ported from Design's mockup checker (factory/dashboard/tools/dash-shots.mjs).
 */
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFixture } from './fixture.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';
import { projectDisplayFont } from './src/display-font.ts';
import { Alerts } from './src/alerts.ts';
import { createDashboard, type Dashboard } from './src/http.ts';
import { SetupApply, type ApplyRunResult } from './src/setup-apply.ts';
import { SetupPlans, type PlanRunResult } from './src/setup-plan.ts';
import { Store } from './src/store.ts';
import { VIEWS } from './src/render.ts';
import { fixtureChat } from './test/fixtures/chat.ts';
import { NOW } from './test/fixtures/tonight.ts';
import { SETUP_PLAN } from './test/fixtures/setup-plan.ts';
import { makeAssertion, makeKey, ORIGIN } from './test/passkey-fixture.ts';
import { VARIANTS, type Variant } from './test/fixtures/variants.ts';
import { chromium, type Page } from '@playwright/test';

const here = import.meta.dirname;
const out = process.argv[2];
if (!out) {
  console.error('Usage: check.ts <out dir> [variant...]');
  process.exit(2);
}
const only = process.argv.slice(3);
mkdirSync(out, { recursive: true });

const SIZES = [
  [390, 844, 'phone'],
  [1024, 768, 'tablet'],
  [1440, 900, 'desktop'],
] as const;
// Boxes whose children must stay inside them, and that must not clip text.
const BOXES =
  '.setup-more, .setup-step-head, .setup-question, .setup-detail, .setup-approval, .setup-refresh, .sheet, .goal-task, .goal-layer, .depends, .goal-task summary, .ask, .row, .ticket, .chip, .option, .incident, .ev, .wave, .epic, .prod, .lane .label, .station h3, .block > .head, .topbar, .fresh, .alerts, .tabs a, .top-tabs a, .projects .project, .lede, .gate-note, .stale, .chat-log, .chat-msg, .chat-actions';

/** The name of the check's installation with several projects, besides the fixture variants. */
const SEVERAL = 'projects';
/** The name of the setup page's check, besides the fixture variants. */
const SETUP = 'setup';
/** The name of the check of Apply on the tailnet setup page. */
const APPLY = 'apply';
/** The owner's tailnet login and the Mac's tailnet name, for the apply check. */
const APPLY_OWNER = 'owner@example.com';
const APPLY_HOST = 'mac.example.ts.net';

/** A project's setup plan that reads the fixture plan, or what `result` says. */
function setupPlans(
  result: PlanRunResult | 'reading' = {
    code: 0,
    stdout: JSON.stringify(SETUP_PLAN),
    stderr: '',
  },
) {
  return new SetupPlans({
    repo: 'example/shop',
    now: () => NOW,
    run: () =>
      result === 'reading'
        ? new Promise<PlanRunResult>(() => {})
        : Promise.resolve(result),
  });
}

const scratch = mkdtempSync(join(tmpdir(), 'dash-check-'));
let problems = 0;
const browser = await chromium.launch();
try {
  for (const name of [...VARIANTS, SEVERAL].filter(
    (v) => !only.length || only.includes(v),
  )) {
    const dir = join(scratch, name);
    const storeAt = (at: string, variant: Variant) => {
      writeFixture(at, false, variant);
      return new Store({
        statePath: join(at, 'state.json'),
        logPath: join(at, 'events.jsonl'),
        timeZone: 'America/Los_Angeles',
        now: () => NOW,
      });
    };
    // The installation with several projects: the page of the first, with the switcher.
    const several = name === SEVERAL;
    const store = storeAt(dir, several ? 'tonight' : (name as Variant));
    const dashboard = createDashboard({
      ...(several
        ? {
            projects: [
              { id: 'shop', store, chat: fixtureChat(), setup: setupPlans() },
              { id: 'blog', store: storeAt(join(dir, 'blog'), 'alpha') },
              {
                id: 'a-longer-project-name',
                store: storeAt(join(dir, 'long'), 'trouble'),
              },
            ],
          }
        : {
            projects: [
              { id: '', store, chat: fixtureChat(), setup: setupPlans() },
            ],
          }),
      access: { localPort: 0 },
      publicDir: join(here, 'public'),
      // What this installation's owner sees: its project's heading font.
      displayFont: projectDisplayFont(PRODUCT_DIR),
      // Alerts on, so the bell is on every screen; nothing is ever sent.
      alerts: new Alerts({
        keysPath: join(dir, 'push-keys.json'),
        statePath: join(dir, 'push-state.json'),
        subject: 'https://mac.example.ts.net',
        fetcher: async () => ({ status: 201 }),
      }),
    });
    const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
    for (const [width, height, size] of SIZES)
      for (const theme of ['light', 'dark'] as const) {
        const context = await browser.newContext({
          viewport: { width, height },
          deviceScaleFactor: 2,
          colorScheme: theme,
        });
        // Headless Chromium always reports notifications as denied; the
        // owner's phone starts at "default" (not chosen yet), so the pages
        // here report that, and the bell shows the state the owner sees.
        await context.addInitScript(() => {
          Object.defineProperty(Notification, 'permission', {
            get: () => 'default',
          });
        });
        const page = await context.newPage();
        await page.clock.setFixedTime(NOW);
        const report = (line: string) => {
          problems += 1;
          console.log(`${line}`);
        };
        const where = (view: string) => `${name} ${view} ${size} ${theme}`;
        let view = 'brief';
        page.on('console', (message) => {
          if (message.type() === 'error')
            report(`ERROR ${where(view)}: ${message.text()}`);
        });
        page.on('pageerror', (error) =>
          report(`PAGEERROR ${where(view)}: ${error.message}`),
        );
        await page.goto(`http://127.0.0.1:${local}/`);
        await page.evaluate(() => document.fonts.ready);
        // With alerts on, the bell shows once the page has asked for the key.
        await page
          .waitForFunction(
            () => !document.getElementById('alerts')?.hidden,
            null,
            { timeout: 5000 },
          )
          .catch(() =>
            report(
              `NO BELL ${where('top bar')}: the alerts button stayed hidden`,
            ),
          );
        for (const id of [...VIEWS.map((one) => one.id), 'chat']) {
          view = id;
          await page.evaluate((target) => {
            location.hash = target;
          }, id);
          await page.waitForFunction(
            (target) => document.body.dataset.view === target,
            id,
          );
          if (id === 'chat')
            await page
              .waitForSelector('#chat-log .chat-list', { timeout: 5000 })
              .catch(() =>
                report(`NO CHAT ${where(id)}: the conversation did not load`),
              );
          if (id === 'plan' && name === 'tonight') {
            const graph = page.locator('#view-plan .goal');
            if (
              (await graph.locator('.critical').count()) !== 3 ||
              (await graph.locator('.depends a').count()) !== 4
            )
              report('Missing goal path or edges ' + where(id));
            const task = graph.locator('details');
            await task.locator('summary').click();
            if (!(await task.locator('.stream .ev').isVisible()))
              report('Missing task timeline ' + where(id));
            for (const problem of await layoutProblems(page, '#view-plan'))
              report(problem.kind + ' ' + where(id) + ': ' + problem.detail);
            await task.locator('summary').click();
            await graph.locator('.depends a').first().click();
            await page.waitForSelector('#view-plan .goal-task:target');
            await page.evaluate(() => {
              location.hash = 'plan';
              window.scrollTo(0, 0);
            });
          }
          await page.waitForTimeout(150);
          for (const { kind, detail } of await layoutProblems(
            page,
            `.view[data-view="${id}"]`,
          ))
            report(`${kind} ${where(id)}: ${detail}`);
          // Playwright paints position:fixed elements at the viewport fold in
          // full-page screenshots, stamping the phone tab bar across mid-page
          // content. Anchor it to the page bottom during
          // capture, then restore fixed positioning for live checks.
          await page.evaluate(() => {
            const tabs = document.querySelector<HTMLElement>('.tabs');
            if (tabs && getComputedStyle(tabs).position === 'fixed') {
              document.body.style.position = 'relative';
              tabs.style.position = 'absolute';
            }
          });
          try {
            await page.screenshot({
              path: join(out, `${name}-${id}-${size}-${theme}.png`),
              fullPage: true,
            });
          } finally {
            await page.evaluate(() => {
              const tabs = document.querySelector<HTMLElement>('.tabs');
              if (tabs) tabs.style.position = '';
              document.body.style.position = '';
            });
          }
        }
        await context.close();
      }
    await dashboard.close();
  }
  if (!only.length || only.includes(SETUP)) await setupPages();
  if (!only.length || only.includes(APPLY)) await applyPages();
  if (!only.length || only.includes('live')) await live();
  if (!only.length || only.includes(SEVERAL)) await liveProjects();
} finally {
  await browser.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(
  problems
    ? `FAILED: ${problems} problems`
    : 'PASSED: no console errors, overflow, spills or clipped labels; live updates and reconnection work',
);

async function live() {
  const dir = join(scratch, 'live');
  writeFixture(dir, false, 'tonight');
  const serve = async (port: number) => {
    const dashboard = createDashboard({
      store: new Store({
        statePath: join(dir, 'state.json'),
        logPath: join(dir, 'events.jsonl'),
        timeZone: 'America/Los_Angeles',
        now: () => NOW,
      }),
      access: { localPort: 0 },
      publicDir: join(here, 'public'),
      pollMs: 100,
    });
    const ports = await dashboard.listen({ local: port, tailnet: 0 });
    return { dashboard, port: ports.local };
  };
  const first = await serve(0);
  const port = first.port;
  let dashboard = first.dashboard;
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  const step = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      problems += 1;
      console.log(`LIVE ${name}: ${(error as Error).message.split('\n')[0]}`);
    }
  };
  try {
    await page.goto(`http://127.0.0.1:${port}/#log`);
    await step('the Log opens from its link', () =>
      page.waitForFunction(() => document.body.dataset.view === 'log', null, {
        timeout: 3000,
      }),
    );
    await step('a new event rises into the Log', async () => {
      appendFileSync(
        join(dir, 'events.jsonl'),
        JSON.stringify({
          v: 1,
          ts: '2026-12-01T10:54:58Z',
          by: 'design:check',
          op: 'note',
          subject: 'pr:1397',
          note: 'Live check event',
        }) + '\n',
      );
      await page
        .locator('#view-log .ev.rise', { hasText: 'Live check event' })
        .waitFor({ timeout: 5000 });
    });
    await step('a tab link switches the view', async () => {
      await page.click('.top-tabs a[data-view="brief"]');
      await page.waitForFunction(
        () => document.body.dataset.view === 'brief',
        null,
        { timeout: 3000 },
      );
      const current = await page.getAttribute(
        '.top-tabs a[data-view="brief"]',
        'aria-current',
      );
      if (current !== 'page')
        throw new Error('the Brief link is not marked current');
    });
    await step('a new ask reaches Needs you and the badge', async () => {
      const path = join(dir, 'state.json');
      const state = JSON.parse(readFileSync(path, 'utf8'));
      state.subjects['ask:live-check'] = {
        kind: 'ask',
        id: 'live-check',
        title: 'A new ask from the live check',
        state: 'open',
        since: '2026-12-01T10:54:59Z',
        role: 'lead',
        fields: {
          for: 'owner',
          question: 'Is this rising in?',
          options: [{ id: 'y', label: 'Yes' }],
          answer_kind: 'choice',
        },
      };
      state.asks_open.push('ask:live-check');
      writeFileSync(`${path}.tmp`, JSON.stringify(state));
      renameSync(`${path}.tmp`, path);
      await page
        .locator('.ask.rise', { hasText: 'A new ask from the live check' })
        .waitFor({ timeout: 5000 });
      await page.waitForFunction(
        () => document.querySelector('.top-tabs .count')?.textContent === '4',
        null,
        { timeout: 3000 },
      );
    });
    await step('the page says so while the server is down', async () => {
      await dashboard.close();
      await page.waitForFunction(
        () =>
          document.querySelector('#fresh .conn')?.textContent ===
          'Reconnecting',
        null,
        { timeout: 5000 },
      );
    });
    await step('and recovers by itself when it is back', async () => {
      ({ dashboard } = await serve(port));
      await page.waitForFunction(
        () =>
          document.querySelector('#fresh .conn')?.textContent === 'Live' &&
          !document.body.dataset.conn,
        null,
        { timeout: 15000 },
      );
    });
  } finally {
    await context.close();
    await dashboard.close();
  }
}

/**
 * The setup page at every size and theme: a plan with every preview open, a
 * plan that failed to load, and a read still going. Then Refresh reads the
 * plan again and the page follows the read until it ends.
 */
async function setupPages() {
  const dir = join(scratch, SETUP);
  writeFixture(dir, false, 'tonight');
  const store = () =>
    new Store({
      statePath: join(dir, 'state.json'),
      logPath: join(dir, 'events.jsonl'),
      timeZone: 'America/Los_Angeles',
      now: () => NOW,
    });
  const read = setupPlans();
  await read.refresh();
  const failed = setupPlans({
    code: 1,
    stdout: '',
    stderr:
      'setup: the project file .factory/project.yml does not load: review.policy.default must be an array of gates\n',
  });
  await failed.refresh();
  const reading = setupPlans('reading');
  void reading.refresh();
  // Never read: the page reads it on its first open.
  const unread = setupPlans();
  const dashboard = createDashboard({
    projects: [
      { id: 'plan', store: store(), setup: read },
      { id: 'failed', store: store(), setup: failed },
      { id: 'reading', store: store(), setup: reading },
      { id: 'unread', store: store(), setup: unread },
    ],
    access: { localPort: 0 },
    publicDir: join(here, 'public'),
    displayFont: projectDisplayFont(PRODUCT_DIR),
  });
  const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
  try {
    for (const [width, height, size] of SIZES)
      for (const theme of ['light', 'dark'] as const) {
        const context = await browser.newContext({
          viewport: { width, height },
          deviceScaleFactor: 2,
          colorScheme: theme,
        });
        const page = await context.newPage();
        await page.clock.setFixedTime(NOW);
        let state = 'plan';
        const where = () => `${SETUP} ${state} ${size} ${theme}`;
        page.on('console', (message) => {
          if (message.type() === 'error')
            report(`ERROR ${where()}: ${message.text()}`);
        });
        page.on('pageerror', (error) =>
          report(`PAGEERROR ${where()}: ${error.message}`),
        );
        for (const project of ['plan', 'failed', 'reading']) {
          state = project;
          await page.goto(`http://127.0.0.1:${local}/setup?project=${project}`);
          await page.evaluate(() => document.fonts.ready);
          await page.evaluate(() => {
            for (const details of document.querySelectorAll('details'))
              details.open = true;
          });
          for (const { kind, detail } of await layoutProblems(page, 'main'))
            report(`${kind} ${where()}: ${detail}`);
          await page.screenshot({
            path: join(out, `${SETUP}-${project}-${size}-${theme}.png`),
            fullPage: true,
          });
        }
        await context.close();
      }
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    await page.clock.setFixedTime(NOW);
    const step = async (name: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (error) {
        report(`SETUP ${name}: ${(error as Error).message.split('\n')[0]}`);
      } finally {
        // A step's stand-in answers never outlive it.
        await page.unrouteAll();
      }
    };
    try {
      await page.goto(`http://127.0.0.1:${local}/setup?project=failed`);
      await step('Refresh reads the plan again', async () => {
        await page.click('#setup-refresh');
        await page.waitForFunction(
          () =>
            document.getElementById('setup-view')?.dataset.state === 'error' &&
            !(document.getElementById('setup-refresh') as HTMLButtonElement)
              .disabled,
          null,
          { timeout: 5000 },
        );
      });
      await step('a refused refresh says why', async () => {
        await page.route('**/api/setup/refresh*', (route) =>
          route.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({
              error: 'Only the dashboard’s own page can do this.',
            }),
          }),
        );
        await page.click('#setup-refresh');
        await page
          .locator('.setup-refused', {
            hasText:
              'The plan was not read: Only the dashboard’s own page can do this.',
          })
          .waitFor({ timeout: 3000 });
      });
      await step(
        'a refresh that cannot reach the dashboard says so',
        async () => {
          await page.route('**/api/setup/refresh*', (route) => route.abort());
          await page.click('#setup-refresh');
          await page
            .locator('.setup-refused', {
              hasText: 'Could not reach the dashboard',
            })
            .waitFor({ timeout: 3000 });
          if (
            await page.evaluate(
              () =>
                (document.getElementById('setup-refresh') as HTMLButtonElement)
                  .disabled,
            )
          )
            throw new Error('Refresh stayed disabled');
        },
      );
      await step(
        'a page never read reads the plan on its first open',
        async () => {
          await page.goto(`http://127.0.0.1:${local}/setup?project=unread`);
          await page.waitForFunction(
            () => document.getElementById('setup-view')?.dataset.state === 'ok',
            null,
            { timeout: 5000 },
          );
          await page.locator('.setup-step').first().waitFor({ timeout: 3000 });
        },
      );
      await step('the dashboard links to the setup page', async () => {
        await page.goto(`http://127.0.0.1:${local}/?project=plan`);
        await page.click('.topbar .setup-link');
        await page.waitForURL(/\/setup\?project=plan$/, { timeout: 3000 });
        await page.locator('.setup-step').first().waitFor({ timeout: 3000 });
      });
    } finally {
      await context.close();
    }
  } finally {
    await dashboard.close();
  }
}

/**
 * The tailnet setup page with Apply: ready, an apply going, and each outcome,
 * at every size and theme; then Apply through the page's own script with a
 * stand-in passkey that Node signs, and Apply on a plan that changed.
 */
async function applyPages() {
  const dir = join(scratch, APPLY);
  writeFixture(dir, false, 'tonight');
  const key = makeKey('iphone', 'cred-check-apply');
  const step = 'github-settings';
  const digest = SETUP_PLAN.steps.find((one) => one.id === step)!.digest!;
  const failure = [
    '[1/1] github-settings: GitHub labels, merge settings and the ruleset',
    '  detected:',
    '    labels: 3 of 12 in place',
    ...Array.from(
      { length: 18 },
      (_, n) =>
        `  GitHub POST repos/example/shop/labels: add the label area:${'x'.repeat(n * 4)}`,
    ),
    'setup: stopped at github-settings: labels failed; fix it and run crewmill setup again',
  ].join('\n');
  const project = (id: string, result: ApplyRunResult | 'held' | 'slow') => {
    const setup = setupPlans();
    const apply = new SetupApply({
      origin: ORIGIN,
      repository: 'example/shop',
      plan: () => {
        const last = setup.status().last;
        return last?.ok ? last.plan : null;
      },
      run: () =>
        result === 'held'
          ? new Promise<ApplyRunResult>(() => {})
          : result === 'slow'
            ? new Promise<ApplyRunResult>((done) =>
                setTimeout(
                  () =>
                    done({
                      code: 0,
                      stdout: `[1/1] ${step}: done\n  ${step}: done\n`,
                      stderr: '',
                    }),
                  400,
                ),
              )
            : Promise.resolve(result),
      ended: () => void setup.refresh(),
      loadKeys: () => ({ keys: [key.ownerKey], fetched: true }),
      logRefusal: () => {},
      now: () => NOW,
    });
    return {
      id,
      setup,
      apply,
      store: new Store({
        statePath: join(dir, 'state.json'),
        logPath: join(dir, 'events.jsonl'),
        timeZone: 'America/Los_Angeles',
        now: () => NOW,
      }),
    };
  };
  const shots = [
    project('ready', 'slow'),
    project('applying', 'held'),
    project('applied', {
      code: 0,
      stdout: `[1/1] ${step}: GitHub labels\n  ${step}: done\n`,
      stderr: '',
    }),
    project('failed', { code: 1, stdout: '', stderr: failure }),
    project('stale', {
      code: 3,
      stdout: '',
      stderr: `setup: step ${step} now plans fedcba9876543210, not the ${digest} the owner approved: reload the setup page and approve the new preview`,
    }),
  ];
  const changed = project('changed', 'slow');
  for (const one of [...shots, changed]) await one.setup.refresh();
  // Each outcome as the owner's passkey yes leaves it.
  for (const one of shots.slice(1)) {
    const issued = one.apply.issueChallenge({ step, digest });
    const body = issued.body as { nonce: string; challenge: string };
    one.apply.submit({
      step,
      digest,
      nonce: body.nonce,
      assertion: makeAssertion(key, body.challenge),
    });
    if (one.id !== 'applying') await one.apply.settled();
  }
  // One dashboard of one project per state, as most installations have.
  const dashboards = new Map<
    string,
    { dashboard: Dashboard; local: number; tailnet: number }
  >();
  for (const { id, setup, apply, store } of [...shots, changed]) {
    const dashboard = createDashboard({
      projects: [{ id: '', store, setup, setupApply: apply }],
      access: {
        localPort: 0,
        ownerLogin: APPLY_OWNER,
        tailnetHost: APPLY_HOST,
      },
      tailnetOrigin: ORIGIN,
      publicDir: join(here, 'public'),
      displayFont: projectDisplayFont(PRODUCT_DIR),
    });
    dashboards.set(id, {
      dashboard,
      ...(await dashboard.listen({ local: 0, tailnet: 0 })),
    });
  }
  /** The dashboard the tailnet origin reaches now. */
  let serving = 'ready';
  const open = (page: Page, id: string) => {
    serving = id;
    return page.goto(`${ORIGIN}/setup`);
  };
  // The browser opens the tailnet origin; `tailscale serve` is played by a
  // route that hands each request to the tailnet listener with its headers.
  const serve = async (page: Page) =>
    page.route(`${ORIGIN}/**`, async (route) => {
      const asked = new URL(route.request().url());
      const body = route.request().postDataBuffer();
      const answer = await new Promise<{
        status: number;
        headers: Record<string, string>;
        body: Buffer;
      }>((done, fail) => {
        const forwarded = httpRequest(
          {
            host: '127.0.0.1',
            port: dashboards.get(serving)!.tailnet,
            path: `${asked.pathname}${asked.search}`,
            method: route.request().method(),
            headers: {
              ...route.request().headers(),
              host: APPLY_HOST,
              'tailscale-user-login': APPLY_OWNER,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () =>
              done({
                status: res.statusCode ?? 502,
                headers: Object.fromEntries(
                  Object.entries(res.headers).map(([name, value]) => [
                    name,
                    String(value),
                  ]),
                ),
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        forwarded.on('error', fail);
        forwarded.end(body ?? undefined);
      });
      await route.fulfill(answer);
    });
  try {
    for (const [width, height, size] of SIZES)
      for (const theme of ['light', 'dark'] as const) {
        const context = await browser.newContext({
          viewport: { width, height },
          deviceScaleFactor: 2,
          colorScheme: theme,
        });
        const page = await context.newPage();
        await page.clock.setFixedTime(NOW);
        await serve(page);
        let state = 'ready';
        const where = () => `${APPLY} ${state} ${size} ${theme}`;
        page.on('console', (message) => {
          if (message.type() === 'error')
            report(`ERROR ${where()}: ${message.text()}`);
        });
        page.on('pageerror', (error) =>
          report(`PAGEERROR ${where()}: ${error.message}`),
        );
        for (const id of [...shots.map((one) => one.id), 'local']) {
          state = id;
          if (id === 'local')
            await page.goto(
              `http://127.0.0.1:${dashboards.get('failed')!.local}/setup`,
            );
          else await open(page, id);
          await page.evaluate(() => document.fonts.ready);
          for (const { kind, detail } of await layoutProblems(page, 'main'))
            report(`${kind} ${where()}: ${detail}`);
          await page.screenshot({
            path: join(out, `${APPLY}-${id}-${size}-${theme}.png`),
            fullPage: true,
          });
        }
        await context.close();
      }

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    await serve(page);
    // The authenticator: Node signs the challenge with the registered key.
    await page.exposeFunction('signForCheck', (challenge: string) =>
      makeAssertion(key, challenge),
    );
    await page.addInitScript(() => {
      const bytes = (text: string) =>
        Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
          c.charCodeAt(0),
        ).buffer;
      const text = (buffer: ArrayBuffer) =>
        btoa(String.fromCharCode(...new Uint8Array(buffer)))
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');
      Object.defineProperty(navigator, 'credentials', {
        value: {
          get: async (options: CredentialRequestOptions) => {
            const signed = await (
              window as unknown as {
                signForCheck: (challenge: string) => Promise<{
                  credential_id: string;
                  authenticator_data: string;
                  client_data_json: string;
                  signature: string;
                }>;
              }
            ).signForCheck(text(options.publicKey!.challenge as ArrayBuffer));
            return {
              rawId: bytes(signed.credential_id),
              response: {
                authenticatorData: bytes(signed.authenticator_data),
                clientDataJSON: bytes(signed.client_data_json),
                signature: bytes(signed.signature),
              },
            };
          },
        },
      });
    });
    const check = async (name: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (error) {
        report(`APPLY ${name}: ${(error as Error).message.split('\n')[0]}`);
      }
    };
    await check('Apply runs the step and shows its outcome', async () => {
      await open(page, 'ready');
      await page.click('button.setup-apply');
      await page
        .locator('.setup-result[data-outcome="applied"]')
        .waitFor({ timeout: 5000 });
      await page.waitForFunction(
        () => document.getElementById('setup-view')?.dataset.state === 'ok',
        null,
        { timeout: 5000 },
      );
    });
    await check('Apply on a plan that changed asks to refresh', async () => {
      await open(page, 'changed');
      // The plan is read again and now plans something else.
      const last = changed.setup.status().last;
      if (!last?.ok) throw new Error('the plan did not load');
      last.plan.steps.find((one) => one.id === step)!.digest =
        'fedcba9876543210';
      await page.click('button.setup-apply');
      await page
        .locator('.setup-apply-status .setup-reload')
        .waitFor({ timeout: 5000 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({
        path: join(out, `${APPLY}-changed-desktop-light.png`),
        fullPage: true,
      });
      await page.click('.setup-apply-status .setup-reload');
      await page.waitForFunction(
        () => document.getElementById('setup-view')?.dataset.state === 'ok',
        null,
        { timeout: 5000 },
      );
    });
    await context.close();
  } finally {
    for (const { dashboard } of dashboards.values()) await dashboard.close();
  }
}

function report(line: string) {
  problems += 1;
  console.log(line);
}

/** The switcher of an installation with several projects follows the other projects live. */
async function liveProjects() {
  const dir = join(scratch, 'live-projects');
  const storeAt = (at: string, variant: Variant) => {
    writeFixture(at, false, variant);
    return new Store({
      statePath: join(at, 'state.json'),
      logPath: join(at, 'events.jsonl'),
      timeZone: 'America/Los_Angeles',
      now: () => NOW,
    });
  };
  const dashboard = createDashboard({
    projects: [
      { id: 'shop', store: storeAt(join(dir, 'shop'), 'tonight') },
      { id: 'blog', store: storeAt(join(dir, 'blog'), 'alpha') },
    ],
    access: { localPort: 0 },
    publicDir: join(here, 'public'),
    pollMs: 100,
  });
  const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  await page.clock.setFixedTime(NOW);
  const step = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      problems += 1;
      console.log(`LIVE ${name}: ${(error as Error).message.split('\n')[0]}`);
    }
  };
  try {
    await page.goto(`http://127.0.0.1:${local}/`);
    await step(
      'a change in the other project reaches the switcher',
      async () => {
        if (
          await page
            .locator('.projects a[href="/?project=blog"] .count')
            .count()
        )
          throw new Error('the alpha project already shows a count');
        writeFixture(join(dir, 'blog'), false, 'tonight');
        await page
          .locator('.projects a[href="/?project=blog"] .count')
          .waitFor({ timeout: 5000 });
      },
    );
    await step('the switcher opens the other project', async () => {
      await page.click('.projects a[href="/?project=blog"]');
      await page.waitForFunction(
        () => document.body.dataset.project === 'blog',
        null,
        { timeout: 3000 },
      );
    });
  } finally {
    await context.close();
    await dashboard.close();
  }
}

/**
 * What is wrong with the page's layout inside `scope` (and in its bar):
 * horizontal overflow, a child spilling out of its box, or a clipped label.
 */
async function layoutProblems(page: Page, scope: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth,
  );
  const spills = await page.evaluate(
    ({ selector, scope }) => {
      const found: string[] = [];
      const visible = document.querySelector(scope)!;
      const boxes = [
        ...visible.querySelectorAll<HTMLElement>(selector),
        ...document.querySelectorAll<HTMLElement>(
          '.topbar, .topbar *, .tabs a',
        ),
      ];
      for (const box of new Set(boxes)) {
        if (!box.matches(selector)) continue;
        const b = box.getBoundingClientRect();
        if (!b.width) continue;
        const style = getComputedStyle(box);
        const clips = /hidden|clip|auto|scroll/.test(style.overflowX);
        if (
          clips &&
          style.textOverflow !== 'ellipsis' &&
          box.scrollWidth > box.clientWidth + 1
        )
          found.push(
            `clipped ${box.className}: "${box.textContent!.trim().slice(0, 40)}" (${box.scrollWidth} > ${box.clientWidth})`,
          );
        if (clips) continue;
        for (const el of box.querySelectorAll<HTMLElement>('*')) {
          const r = el.getBoundingClientRect();
          if (!r.width) continue;
          const own = getComputedStyle(el);
          if (own.textOverflow === 'ellipsis' || own.position === 'fixed')
            continue;
          // Rail stops and status marks sit on edges by design, and the
          // highlighter's swash hangs past the text as the mockups'.
          if (el.matches('.stop, .mark, .mark *, .hl')) continue;
          if (r.right > b.right + 1 || r.left < b.left - 1) {
            found.push(
              `spills ${box.className} > ${el.tagName.toLowerCase()}.${el.className}: "${el.textContent!.trim().slice(0, 40)}" by ${Math.round(Math.max(r.right - b.right, b.left - r.left))}px`,
            );
            break;
          }
        }
      }
      // Unwrapped text that runs past its own box into a neighbour.
      for (const el of visible.querySelectorAll<HTMLElement>('*')) {
        const style = getComputedStyle(el);
        if (style.whiteSpace !== 'nowrap' || style.textOverflow === 'ellipsis')
          continue;
        if (/hidden|clip/.test(style.overflowX) || !el.clientWidth) continue;
        if (el.scrollWidth > el.clientWidth + 1)
          found.push(
            `overruns ${el.tagName.toLowerCase()}.${el.className}: "${el.textContent!.trim().slice(0, 40)}" (${el.scrollWidth} > ${el.clientWidth})`,
          );
      }
      return [...new Set(found)];
    },
    { selector: BOXES, scope },
  );
  return [
    ...(overflow > 0 ? [{ kind: 'OVERFLOW', detail: `${overflow}px` }] : []),
    ...spills.map((detail) => ({ kind: 'SPILL', detail })),
  ];
}

process.exit(problems ? 1 : 0);
