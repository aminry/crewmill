/**
 * The dashboard's browser check: every view (Inbox, Control room, Plan,
 * Activity and Setup) of every fixture variant at 390 x 844, 1024 x 768 and
 * 1440 x 900, light and dark, in Chromium, with the chat, timeline and
 * command palette open over it. It fails on a console error, horizontal
 * overflow, a child spilling out of its box, a label its box clips (ellipsis
 * truncation is meant and allowed), or, where the tab bar is fixed to the
 * bottom, content the bar covers at the end of the page. It saves a
 * full-page screenshot of each for a pixel pass.
 *
 * It renders the setup page the same way: a plan with every preview open, a
 * failed read and a read going; and the tailnet setup page with Apply, an
 * apply going, and the outcomes an apply can have. Then it applies a step
 * through the page with a stand-in passkey, and a stale one.
 *
 * Then it checks the page live: a new event rises into Activity, a new
 * snapshot's ask reaches the Inbox and the tab badge, the tabs switch views,
 * and the page says "Reconnecting" while the server is down and recovers by
 * itself when it is back. It checks the theme toggle, the Cmd-K palette, a
 * pull request's timeline panel, an ask's address, the Plan chart's tooltips,
 * and the project select of an installation with several projects.
 *
 *   node --disable-warning=ExperimentalWarning --experimental-strip-types \
 *     scripts/factory/dashboard/check.ts <out dir> [variant ...]
 *
 * Its scratch files go under `FACTORY_SCRATCH` (the scratch root by default).
 *
 * Ported from Design's mockup checker (factory/dashboard/tools/dash-shots.mjs).
 */
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer as createHttpServer,
  request as httpRequest,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { writeFixture } from './fixture.ts';
import { PRODUCT_DIR } from '../project-bootstrap.ts';
import { sharedScratchRoot } from '../scratch.ts';
import { projectDisplayFont } from './src/display-font.ts';
import { Alerts } from './src/alerts.ts';
import { bundleUi } from './src/bundle.ts';
import { createDashboard, type Dashboard } from './src/http.ts';
import { SetupApply, type ApplyRunResult } from './src/setup-apply.ts';
import { SetupPlans, type PlanRunResult } from './src/setup-plan.ts';
import type { Subject } from './src/types.ts';
import { Store } from './src/store.ts';
import { CHAT_VIEW, fixtureChat } from './test/fixtures/chat.ts';
import { NOW } from './test/fixtures/tonight.ts';
import { SETUP_PLAN } from './test/fixtures/setup-plan.ts';
import { makeAssertion, makeKey, ORIGIN } from './test/passkey-fixture.ts';
import { VARIANTS, type Variant } from './test/fixtures/variants.ts';
import { chromium, type BrowserContext, type Page } from '@playwright/test';

const here = import.meta.dirname;
const out = process.argv[2];
if (!out) {
  console.error('Usage: check.ts <out dir> [variant...]');
  process.exit(2);
}
const only = process.argv.slice(3);
const wanted = (name: string) => !only.length || only.includes(name);
mkdirSync(out, { recursive: true });

const SIZES = [
  [390, 844, 'phone'],
  [1024, 768, 'tablet'],
  [1440, 900, 'desktop'],
] as const;
const THEMES = ['light', 'dark'] as const;
type Theme = (typeof THEMES)[number];

/** The app's views, as the tab bar names them. */
const ROUTES = [
  ['inbox', 'Inbox'],
  ['control', 'Control room'],
  ['plan', 'Plan'],
  ['activity', 'Activity'],
  ['analytics', 'Analytics'],
  ['setup', 'Setup'],
] as const;
type Route = (typeof ROUTES)[number][0];
const LABEL = Object.fromEntries(ROUTES) as Record<Route, string>;

// Boxes whose children must stay inside them, and that must not clip text.
const BOXES = [
  '.goal-task, .goal-layer, .depends, .goal-task summary',

  // The bar and its tabs.
  '.bar, .brand, .tools, .tools > button, .tools > a.button, .fresh, .alerts, .project-pick, .tabs a',
  // Shared parts.
  '.page-head, .block-head, .sheet, .card, .chip, .badge, .stale, .empty-state, .empty-view',
  // Inbox.
  '.lede, .briefing, .truth, .truth-ok, .truth-plain, .ask .card-meta, .ask .links, .option, .option-btn, .option-head, .ask-confirm, .ask-controls .inline, .ask-controls .field, .gate-note, .reply-note, .settings, .row, .row .what, .what-button',
  // Control room.
  '.lane h3, .ticket, .ticket .top, .ticket .meta, .ticket .members, .prod, .prod li',
  // Plan.
  '.wave, .wave .top, .epic, .epic .top, .epics, .chart-head, .gantt-row .label, .legend',
  // Activity.
  '.ev, .ev .what, .incident',
  // The panels and the palette.
  '.panel-head, .tl, .tl-head, .tl-summary, .chat, .chat-log, .chat-msg, .chat-actions, .chat-form, .passkeys section, .palette li button',
  // Setup.
  '.setup-lede, .setup-status, .setup-step-head, .setup-question, .setup-question-head, .setup-detail, .setup-approval, .setup-apply-row, .setup-apply-status, .setup-result, .setup-refresh, .setup-lines, .setup-changes',
].join(', ');

/** The name of the check's installation with several projects, besides the fixture variants. */
const SEVERAL = 'projects';
/** The name of the setup page's check, besides the fixture variants. */
const SETUP = 'setup';
/** The name of the check of Apply on the tailnet setup page. */
const APPLY = 'apply';
/** The name of the check of the page's controls: theme, palette, timeline, tooltips. */
const CONTROLS = 'controls';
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

const scratchRoot = sharedScratchRoot();
mkdirSync(scratchRoot, { recursive: true });
const scratch = mkdtempSync(join(scratchRoot, 'dash-check-'));
const bundle = await bundleUi();
const started = Date.now();
let problems = 0;
const browser = await chromium.launch();
try {
  for (const name of [...VARIANTS, SEVERAL].filter(wanted))
    await variantPages(name);
  if (wanted('analytics')) await analyticsPages();
  if (wanted(SETUP)) await setupPages();
  if (wanted(APPLY) || wanted('wizard')) await applyPages();
  if (wanted('tasks')) await taskPages();
  if (wanted('live')) await live();
  if (wanted(CONTROLS)) await controls();
  if (wanted(SEVERAL)) await liveProjects();
} finally {
  await browser.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(
  problems
    ? `FAILED: ${problems} problems`
    : 'PASSED: no console errors, overflow, spills, clipped labels or covered content; live updates, reconnection and the controls work',
);
console.log(`Took ${Math.round((Date.now() - started) / 1000)}s`);

function report(line: string) {
  problems += 1;
  console.log(line);
}

/** Runs one named step of a check, reporting its first failing line. */
async function runStep(
  prefix: string,
  name: string,
  run: () => Promise<unknown>,
) {
  try {
    await run();
  } catch (error) {
    report(`${prefix} ${name}: ${(error as Error).message.split('\n')[0]}`);
  }
}

function storeAt(at: string, variant: Variant, singleWave = false) {
  writeFixture(at, false, variant);
  if (singleWave) {
    const path = join(at, 'state.json');
    const state = JSON.parse(readFileSync(path, 'utf8'));
    for (const [key, subject] of Object.entries(
      state.subjects as Record<string, Subject>,
    ))
      if (['task', 'wave', 'issue'].includes(subject.kind))
        delete state.subjects[key];
    for (const id of ['601', '602', '603']) {
      const title = 'Design option ' + id;
      state.subjects['issue:' + id] = {
        kind: 'issue',
        id,
        title,
        state: 'open',
        fields: {
          backlog: true,
          wave: 'launch',
          epic: 'layout',
          epic_title: id === '603' ? 'Page layout' : 'Design option 602',
        },
      };
    }
    writeFileSync(path, JSON.stringify(state));
  }
  return new Store({
    statePath: join(at, 'state.json'),
    logPath: join(at, 'events.jsonl'),
    timeZone: 'America/Los_Angeles',
    now: () => NOW,
  });
}

/**
 * A browser context at one size and theme. The theme is the owner's pick
 * (localStorage `theme`), set before the page loads, on a device of the
 * other scheme, so the pick is what draws the page.
 */
async function themed(width: number, height: number, theme: Theme) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    colorScheme: theme === 'dark' ? 'light' : 'dark',
  });
  await context.addInitScript((pick) => {
    localStorage.setItem('theme', pick);
  }, theme);
  return context;
}

/** Reports the page's console errors and uncaught exceptions under `where()`. */
function watch(
  page: Page,
  where: () => string,
  ignore?: (text: string, url: string) => boolean,
) {
  page.on('console', (message) => {
    if (
      message.type() === 'error' &&
      !ignore?.(message.text(), message.location().url)
    )
      report(`ERROR ${where()}: ${message.text()} (${message.location().url})`);
  });
  page.on('pageerror', (error) =>
    report(`PAGEERROR ${where()}: ${error.message}`),
  );
}

/** The tab of `route` in the tab bar. */
function tab(page: Page, route: Route) {
  return page.locator('nav.tabs a', { hasText: LABEL[route] });
}

/** Waits until `route` is the open view: its tab is current and it is drawn. */
async function opened(page: Page, route: Route, timeout = 5000) {
  await page.waitForFunction(
    ({ route, label }) => {
      const current = document.querySelector('nav.tabs a[aria-current="page"]');
      if (!current?.textContent?.includes(label)) return false;
      if (route === 'setup')
        return (
          document.getElementById('setup-view')?.dataset.state !== undefined &&
          document.getElementById('setup-view')?.dataset.state !== 'loading'
        );
      return Boolean(
        document.querySelector(`main .view-${route}, main .empty-view`),
      );
    },
    { route, label: LABEL[route] },
    { timeout },
  );
}

/** Opens `route` through its tab, as the owner does. */
async function openTab(page: Page, route: Route) {
  await tab(page, route).click();
  await opened(page, route);
}

/**
 * A full-page screenshot. Playwright paints position:fixed elements at the
 * viewport fold in full-page screenshots, stamping the phone tab bar across
 * mid-page content, so the bar is anchored to the page bottom during the
 * capture, and put back after it.
 */
async function fullShot(page: Page, file: string) {
  // No hover state from the last click is drawn into the page.
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    const tabs = document.querySelector<HTMLElement>('nav.tabs');
    const bar = document.querySelector<HTMLElement>('header.bar');
    if (tabs && bar && getComputedStyle(tabs).position === 'fixed') {
      scrollTo(0, 0);
      document.body.style.position = 'relative';
      // The sticky bar would be the anchored tab bar's containing block.
      bar.style.position = 'static';
      tabs.style.position = 'absolute';
    }
  });
  try {
    // The settled screen: animations run to their end.
    await page.screenshot({
      path: join(out, file),
      fullPage: true,
      animations: 'disabled',
    });
  } finally {
    await page.evaluate(() => {
      const tabs = document.querySelector<HTMLElement>('nav.tabs');
      const bar = document.querySelector<HTMLElement>('header.bar');
      if (tabs) tabs.style.position = '';
      if (bar) bar.style.position = '';
      document.body.style.position = '';
    });
  }
}

/** Every view of one fixture variant (or of the several-projects installation). */
async function variantPages(name: string) {
  const dir = join(scratch, name);
  // The installation with several projects: the page of the first, with the select.
  const several = name === SEVERAL;
  const store = storeAt(dir, several ? 'tonight' : (name as Variant));
  const dashboard = createDashboard({
    projects: several
      ? [
          { id: 'shop', store, chat: fixtureChat(), setup: setupPlans() },
          { id: 'blog', store: storeAt(join(dir, 'blog'), 'alpha', true) },
          {
            id: 'a-longer-project-name',
            store: storeAt(join(dir, 'long'), 'trouble'),
          },
        ]
      : [{ id: '', store, chat: fixtureChat(), setup: setupPlans() }],
    access: { localPort: 0 },
    publicDir: join(here, 'public'),
    bundle,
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
  try {
    for (const [width, height, size] of SIZES)
      for (const theme of THEMES) {
        const context = await themed(width, height, theme);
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
        let view = 'inbox';
        const where = (what = view) => `${name} ${what} ${size} ${theme}`;
        watch(page, where);
        await page.goto(
          `http://127.0.0.1:${local}/${several ? '?project=shop' : ''}#inbox`,
        );
        await page.evaluate(() => document.fonts.ready);
        const drawn = await page.evaluate(
          () => document.documentElement.dataset.theme,
        );
        if (drawn !== theme)
          report(
            `THEME ${where('bar')}: the page draws ${drawn}, not the saved ${theme}`,
          );
        // With alerts on, the bell shows once the page has asked for the key.
        await page
          .locator('button.alerts')
          .waitFor({ timeout: 5000 })
          .catch(() =>
            report(`NO BELL ${where('bar')}: the alerts button never showed`),
          );
        if (several && !(await page.locator('select.project-pick').count()))
          report(`NO SELECT ${where('bar')}: there is no project select`);
        for (const [route] of ROUTES) {
          view = route;
          try {
            if (route === 'inbox') await opened(page, route);
            else await openTab(page, route);
          } catch (error) {
            report(
              `NO VIEW ${where()}: ${(error as Error).message.split('\n')[0]}`,
            );
            continue;
          }
          if (route === 'setup') {
            // The plan is read on the page's first open; wait for the read.
            await page
              .locator(
                '#setup-view[data-state="ok"], #setup-view[data-state="error"]',
              )
              .waitFor({ timeout: 5000 })
              .catch(() => report(`NO PLAN ${where()}: the read never ended`));
            await page.evaluate(() => {
              for (const details of document.querySelectorAll('main details'))
                (details as HTMLDetailsElement).open = true;
            });
          }

          if (route === 'plan' && name === 'tonight') {
            const tasks = [
              {
                key: 'start',
                title: 'Read the goal',
                acceptance: ['Ready'],
                role: 'backend',
                size: 'S',
                depends: [],
              },
              {
                key: 'finish',
                title: 'Finish the work',
                acceptance: ['Verified'],
                role: 'backend',
                size: 'M',
                depends: ['start'],
              },
            ];
            let head = 'a'.repeat(40);
            const goal = { id: '41', title: 'Plan a change', state: 'open' };
            await page.route('**/api/goals*', (route) => {
              const detail = new URL(route.request().url()).searchParams.has(
                'goal',
              );
              return route.fulfill({
                json: detail
                  ? {
                      goal,
                      repo: 'example/repo',
                      roles: ['backend'],
                      checkedAt: new Date().toISOString(),
                      choices: [7],
                      pull: 7,
                      design: {
                        head,
                        problems: [],
                        check: { tasks, errors: [] },
                      },
                      ask: {
                        slug: 'goal-41-' + head.slice(0, 12),
                        state: null,
                      },
                      issues: [{ id: '52', key: 'start', state: 'open' }],
                    }
                  : { goals: [goal] },
              });
            });
            await page.locator('a[href="#plan/goals"]').first().click();
            await page.locator('.goal-row').focus();
            await page.keyboard.press('Enter');
            const nodes = page.locator('.goal-node > button:first-child');
            await nodes.nth(1).waitFor({ timeout: 4000 });
            for (const mode of ['List', 'Graph']) {
              await page
                .getByRole('button', { name: mode, exact: true })
                .click();
              await nodes.first().focus();
              await page.keyboard.press('Tab');
              if (
                !(await nodes
                  .nth(1)
                  .evaluate((el) => el === document.activeElement))
              )
                await nodes.nth(1).focus();
              await page.keyboard.press('Enter');
              const editor = page.locator('.goal-work aside');
              await editor
                .getByText('finish', { exact: true })
                .first()
                .waitFor({ timeout: 3000 });
              if (await editor.locator('.goal-return').isVisible()) {
                await editor.locator('.goal-return').focus();
                await page.keyboard.press('Escape');
                await editor
                  .locator('.goal-return')
                  .waitFor({ state: 'hidden', timeout: 3000 });
              }
              if (
                !(await nodes.first().innerText()).includes('#52') ||
                !(await nodes.nth(1).innerText()).includes('start') ||
                !(await nodes.nth(1).innerText()).includes('Pending')
              )
                report('Goal graph differs from list ' + where());
              for (const { kind, detail } of await layoutProblems(page, 'main'))
                report(kind + ' goals ' + where() + detail);
            }
            head = 'b'.repeat(40);
            await page
              .locator('.goals-page')
              .getByText('Refresh', { exact: true })
              .click();
            await page
              .locator('.goals-page code')
              .getByText(head)
              .waitFor({ timeout: 5000 });
            await page.locator('.goals-page button').first().click();
            await page
              .locator('a[href="#plan"]')
              .filter({ hasText: 'Waves' })
              .click();
            await page.unroute('**/api/goals*');
          }
          if (route === 'plan' && name === 'tonight') {
            const graph = page.locator('main .goal');
            if (
              (await graph.locator('.critical').count()) !== 3 ||
              (await graph.locator('.depends a').count()) !== 4
            )
              report('Missing critical path or links ' + where());
            const summary = graph.locator('summary');
            await summary.click();
            await graph.locator('.tl-summary').waitFor({ timeout: 5000 });
            for (const { kind, detail } of await layoutProblems(page, 'main'))
              report(kind + ' ' + where() + ': ' + detail);
            await summary.click();
            await graph.locator('.depends a').first().click();
            await page.waitForSelector('main .goal-task:target');
            await page.evaluate(() => {
              location.hash = 'plan';
              window.scrollTo(0, 0);
            });
          }
          await page.waitForTimeout(150);
          for (const { kind, detail } of await layoutProblems(page, 'main'))
            report(`${kind} ${where()}: ${detail}`);
          if (route === 'plan') {
            const aligned = await page.evaluate(() =>
              [...document.querySelectorAll('.epics ul')].every((list) => {
                const rows = new Map<number, number>();
                for (const epic of list.children) {
                  const top = epic.getBoundingClientRect().top;
                  const meter = epic
                    .querySelector('.meter')!
                    .getBoundingClientRect().top;
                  if (rows.has(top) && rows.get(top) !== meter) return false;
                  rows.set(top, meter);
                }
                return true;
              }),
            );
            if (!aligned) report(`MISALIGNED meters ${where()}`);
          }
          const covered = await tabsCover(page);
          if (covered) report(`COVERED ${where()}: ${covered}`);
          await fullShot(page, `${name}-${route}-${size}-${theme}.png`);
          if (route === 'control') {
            view = 'timeline';
            await panelShot(
              page,
              where,
              async () => {
                const open = page.locator('.ticket-open').first();
                if (!(await open.count())) return false;
                await open.click();
                await page.waitForFunction(
                  () => {
                    const body = document.querySelector(
                      'dialog.panel[open] .panel-body',
                    );
                    return Boolean(
                      body?.querySelector('.tl-summary') ||
                      (body?.querySelector('p.empty') &&
                        !body.textContent?.includes('Loading the timeline')),
                    );
                  },
                  null,
                  { timeout: 5000 },
                );
                return true;
              },
              `${name}-timeline-${size}-${theme}.png`,
            );
          }
        }
        view = 'chat';
        await panelShot(
          page,
          where,
          async () => {
            await page.click('button[aria-label="Lead chat"]');
            await page
              .locator('dialog.panel[open] .chat-log .chat-list')
              .waitFor({ timeout: 5000 });
            return true;
          },
          `${name}-chat-${size}-${theme}.png`,
        );
        view = 'palette';
        await panelShot(
          page,
          where,
          async () => {
            await page.keyboard.press('ControlOrMeta+k');
            await page
              .locator('dialog.modal[open] #palette-input')
              .waitFor({ timeout: 3000 });
            return true;
          },
          `${name}-palette-${size}-${theme}.png`,
        );
        if (several) {
          await openTab(page, 'inbox');
          await page.selectOption('select.project-pick', 'blog');
          await page.waitForURL('**/?project=blog');
          await opened(page, 'inbox');
          if (
            (await page.textContent('.brand .name')) !== 'blog' ||
            (await page.inputValue('select.project-pick')) !== 'blog'
          )
            report('WRONG PROJECT ' + where('bar'));
          await openTab(page, 'plan');
          if ((await page.locator('.view-plan .meter').count()) !== 1)
            report('REPEATED PROGRESS ' + where('plan'));
          const names = await page
            .locator('.epic .top span:first-child')
            .allTextContents();
          if (names.join() !== 'layout Page layout')
            report('WRONG EPIC ' + where('plan'));
          await openTab(page, 'activity');
          const spaced = await page.locator('.stream .what small').evaluateAll(
            (labels) =>
              labels.length > 0 &&
              labels.every((label) => {
                const previous = label.previousElementSibling!;
                const range = document.createRange();
                range.selectNodeContents(previous);
                const before = range.getBoundingClientRect();
                const source = label.getBoundingClientRect();
                return (
                  source.top >= before.bottom + 2 ||
                  source.left >= before.right + 4
                );
              }),
          );
          if (!spaced) report('JOINED SOURCE ' + where('activity'));
        }
        await context.close();
      }
  } finally {
    await dashboard.close();
  }
}

/**
 * Opens a panel or the palette with `open`, checks its layout, saves the
 * screen and closes it again with Escape.
 */
async function panelShot(
  page: Page,
  where: () => string,
  open: () => Promise<boolean>,
  file: string,
) {
  try {
    if (!(await open())) return;
  } catch (error) {
    report(`NO PANEL ${where()}: ${(error as Error).message.split('\n')[0]}`);
    return;
  }
  await page.waitForTimeout(150);
  const problems = await page.evaluate(() => {
    const panel = document.querySelector('dialog[open]')!;
    const issues: string[] = [];
    if (
      panel.querySelector('.chat') &&
      document.activeElement?.getAttribute('aria-label') === 'Close'
    )
      issues.push('Chat opened on Close');
    for (const empty of panel.querySelectorAll('.tl-section + .empty')) {
      if (getComputedStyle(empty).paddingLeft !== '0px')
        issues.push('Indented timeline message');
    }
    const output = panel.querySelector('.live-output');
    if (
      output &&
      getComputedStyle(output).overflowY === 'auto' &&
      output.scrollHeight > output.clientHeight
    )
      issues.push('Nested output scroll');
    for (const hint of panel.querySelectorAll('.palette small')) {
      const range = document.createRange();
      range.selectNodeContents(hint);
      if (new Set([...range.getClientRects()].map((rect) => rect.top)).size > 1)
        issues.push('Wrapped command hint');
    }
    return issues;
  });
  for (const problem of problems) report(`${problem} ${where()}`);
  for (const { kind, detail } of await layoutProblems(page, 'dialog[open]'))
    report(`${kind} ${where()}: ${detail}`);
  await page.screenshot({ path: join(out, file), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await page
    .locator('dialog[open]')
    .waitFor({ state: 'detached', timeout: 3000 })
    .catch(() => report(`STUCK ${where()}: Escape did not close it`));
}

/**
 * Where the tab bar is fixed to the bottom, whether it covers the end of the
 * page: scrolled to the bottom, the last content of main must end above the
 * top of the bar. Null when nothing is covered.
 */
async function tabsCover(page: Page) {
  return page.evaluate(() => {
    const tabs = document.querySelector<HTMLElement>('nav.tabs');
    if (
      !tabs ||
      getComputedStyle(tabs).position !== 'fixed' ||
      tabs.offsetWidth < innerWidth / 2
    )
      return null;
    const y = scrollY;
    scrollTo(0, document.documentElement.scrollHeight);
    const top = tabs.getBoundingClientRect().top;
    let last: { bottom: number; el: Element } | null = null;
    for (const el of document.querySelectorAll('main *')) {
      const r = el.getBoundingClientRect();
      // Content of a closed <details> has a box but is not drawn.
      if (!r.width || !r.height || !el.checkVisibility()) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.position === 'fixed') continue;
      if (!last || r.bottom > last.bottom) last = { bottom: r.bottom, el };
    }
    scrollTo(0, y);
    if (!last || last.bottom <= top + 0.5) return null;
    return `the tab bar (top ${Math.round(top)}) covers ${last.el.tagName.toLowerCase()}.${last.el.className} "${(last.el.textContent ?? '').trim().slice(0, 40)}" (bottom ${Math.round(last.bottom)})`;
  });
}

async function analyticsPages() {
  const store = storeAt(join(scratch, 'metrics'), 'tonight');
  const dashboard = createDashboard({
    projects: [
      { id: 'shop', store },
      { id: 'blog', store: storeAt(join(scratch, 'metrics-blog'), 'alpha') },
    ],
    access: { localPort: 0 },
    publicDir: join(here, 'public'),
    bundle,
  });
  const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
  try {
    for (const [width, height, size] of SIZES)
      for (const theme of THEMES) {
        const context = await themed(width, height, theme);
        const page = await context.newPage();
        let checksCalls = 0;
        watch(
          page,
          () => `analytics ${size} ${theme}`,
          (text, url) =>
            checksCalls === 2 &&
            text.includes('503') &&
            url.includes('/api/analytics/checks?'),
        );
        await page.addInitScript(() => {
          class Feed extends EventTarget {
            readyState = 1;
            constructor() {
              super();
              Object.assign(window, { feed: this });
            }
            close() {}
          }
          Object.assign(window, { EventSource: Feed });
        });
        await page.route('**/api/task?*', (route) =>
          route.fulfill({
            json: { n: 42, state: 'landed', issues: [], entries: [] },
            status: 200,
          }),
        );
        await page.route('**/api/analytics/checks?*', (route) => {
          checksCalls += 1;
          if (checksCalls === 1) {
            return route.fulfill({
              json: {
                checks: [
                  {
                    project: 'shop',
                    repo: 'example/shop',
                    kind: 'pr',
                    number: 42,
                    head: 'abcdef1234567890',
                    workflow: 'CI',
                    job: 'unit',
                    first: {
                      at: '2026-11-30T10:55:00.000Z',
                      job: 'unit',
                      workflow: 'CI',
                      run: 77,
                      id: 88,
                      result: 'FAILURE',
                      url: 'https://github.com/example/shop/actions/runs/77/job/88',
                    },
                    retry: {
                      at: '2026-11-30T11:00:00.000Z',
                      job: 'unit',
                      workflow: 'CI',
                      run: 78,
                      id: 89,
                      result: 'SUCCESS',
                      url: 'https://github.com/example/shop/actions/runs/78/job/89',
                    },
                  },
                ],
                total: 2,
                truncated: true,
              },
              status: 200,
            });
          }
          return route.fulfill({
            json: { error: 'The event log could not be read. Try again.' },
            status: 503,
          });
        });
        await page.goto(`http://127.0.0.1:${local}/?project=shop#analytics`);
        await opened(page, 'analytics');
        await page.evaluate(() => {
          const views = JSON.parse(
            document.getElementById('boot')!.textContent!,
          ).views;
          const at = new Date(views.now - 86400000).toISOString();
          const snapshot = {
            project: 'shop',
            repo: 'example/shop',
            asOf: at,
            unavailable: ['reviews'],
            reviewsFrom: null,
            costsFrom: null,
            checksFrom: at,
            landings: [
              {
                project: 'shop',
                repo: 'example/shop',
                kind: 'pr',
                number: 42,
                model: 'mixed',
                at,
                claim: null,
                leadMs: 60000,
                rounds: null,
                usd: 2,
              },
            ],
            checkBuckets: [
              { day: at.slice(0, 10), model: 'mixed', total: 2, retries: 1 },
            ],
          };
          const feed = Reflect.get(window, 'feed') as EventTarget;
          feed.dispatchEvent(
            new MessageEvent('views', {
              data: JSON.stringify({
                ...views,
                // A shared update can leave the selected reader's version unchanged.
                version: views.version,
                analyticsProjects: [
                  snapshot,
                  {
                    ...snapshot,
                    project: 'blog',
                    asOf: new Date(views.now).toISOString(),
                    unavailable: ['repository'],
                    landings: [],
                    checkBuckets: [],
                  },
                ],
              }),
            }),
          );
          feed.dispatchEvent(new Event('error'));
        });
        const root = page.locator('.view-analytics');
        await root.getByText(/Disconnected/).waitFor({ timeout: 4000 });
        await root.locator('select').first().selectOption('');
        await root.getByText('blog unavailable').waitFor({ timeout: 3000 });
        const row = root.locator('summary.measure-row').first();
        if (
          !(await row.innerText()).includes('$2.00') ||
          !(await row.innerText()).includes('Unavailable')
        )
          throw Error('missing model coverage');
        await row.press('Enter');
        const trigger = root.getByRole('button', { name: /View 1 landing/ });
        await trigger.press('Enter');
        await page
          .locator('dialog[open] .evidence')
          .getByText('example/shop · CI / unit · abcdef12')
          .waitFor({ timeout: 3000 });
        await page
          .locator('dialog[open] .evidence')
          .getByText('Showing 1 of 2 checks.')
          .waitFor({ timeout: 3000 });
        const timeline = page.locator('dialog[open] .evidence button').first();
        await timeline.waitFor({ timeout: 3000 });
        const request = page.waitForRequest(
          (r) => r.url().includes('/api/task?'),
          { timeout: 4000 },
        );
        await timeline.press('Enter');
        const url = new URL((await request).url());
        if (
          url.searchParams.get('project') !== 'shop' ||
          url.searchParams.get('subject') !== 'pr:42'
        )
          throw Error('wrong timeline');
        await page
          .locator('dialog[open] .tl-summary')
          .waitFor({ timeout: 3000 });
        await page.keyboard.press('Escape');
        await page
          .locator('dialog[open]')
          .waitFor({ state: 'hidden', timeout: 3000 });
        await page.waitForFunction(
          () => document.activeElement?.textContent?.includes('View 1 landing'),
          undefined,
          { timeout: 3000 },
        );
        await root.getByRole('button', { name: /Selected period/ }).click();
        await page
          .locator('dialog[open] .evidence')
          .getByText('Checks could not be loaded.')
          .waitFor({ timeout: 3000 });
        await page.keyboard.press('Escape');
        await page
          .locator('dialog[open]')
          .waitFor({ state: 'hidden', timeout: 3000 });
        await page.evaluate(() =>
          Reflect.get(window, 'feed').dispatchEvent(new Event('open')),
        );
        await root
          .getByText(/Disconnected/)
          .waitFor({ state: 'hidden', timeout: 3000 });
        await root.locator('select').first().selectOption('blog');
        await root
          .getByText('No landings in this period.')
          .waitFor({ timeout: 3000 });
        await context.close();
      }
  } finally {
    await dashboard.close();
  }
}

async function live() {
  const dir = join(scratch, 'live-check');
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
      bundle,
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
  page.on('pageerror', (error) => report(`PAGEERROR live: ${error.message}`));
  await page.clock.setFixedTime(NOW);
  const live = (name: string, run: () => Promise<unknown>) =>
    runStep('LIVE', name, run);
  try {
    await page.goto(`http://127.0.0.1:${port}/#log`);
    await live('the Log address opens Activity', () =>
      opened(page, 'activity', 3000),
    );
    await live('a new event rises into Activity', async () => {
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
        .locator('main .view-activity .ev.rise', {
          hasText: 'Live check event',
        })
        .waitFor({ timeout: 5000 });
    });
    await live('a tab switches the view', async () => {
      await openTab(page, 'inbox');
      if ((await tab(page, 'inbox').getAttribute('aria-current')) !== 'page')
        throw new Error('the Inbox tab is not marked current');
      if (!/#inbox$/.test(page.url()))
        throw new Error(`the address is ${page.url()}, not #inbox`);
      await openTab(page, 'plan');
      await page.goBack();
      await opened(page, 'inbox', 3000);
    });
    await live('a tab switch shows nothing as new', async () => {
      // Only what a new snapshot brings rises in; a view opened from its
      // tab shows what was already there.
      await openTab(page, 'control');
      const risen = await page.locator('main .rise').count();
      if (risen)
        throw new Error(`${risen} items of the Control room rise in as new`);
      await openTab(page, 'inbox');
    });
    await live('a new ask reaches the Inbox and the tab badge', async () => {
      await openTab(page, 'inbox');
      // Past any rise of the switch, so only the new ask rises below.
      await page.waitForTimeout(4200);
      const before = Number(
        (await page.locator('nav.tabs .count').textContent()) ?? '0',
      );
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
        .locator('main .ask.rise', { hasText: 'A new ask from the live check' })
        .waitFor({ timeout: 5000 });
      await page.waitForFunction(
        (count) =>
          document.querySelector('nav.tabs .count')?.textContent ===
          String(count),
        before + 1,
        { timeout: 3000 },
      );
    });
    await live('the page says so while the server is down', async () => {
      await dashboard.close();
      await page.waitForFunction(
        () =>
          document.querySelector('.bar .fresh .conn')?.textContent ===
            'Reconnecting' &&
          document.querySelector('.bar .fresh')?.classList.contains('down'),
        null,
        { timeout: 5000 },
      );
    });
    await live('and recovers by itself when it is back', async () => {
      ({ dashboard } = await serve(port));
      await page.waitForFunction(
        () =>
          document.querySelector('.bar .fresh .conn')?.textContent === 'Live' &&
          !document.querySelector('.bar .fresh')?.classList.contains('down'),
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
 * The page's controls on one project with chat and setup: the theme toggle,
 * the Cmd-K palette, a pull request's timeline panel, an ask's address and
 * the Plan chart's tooltips, on a desktop and a phone.
 */
async function controls() {
  const dir = join(scratch, CONTROLS);
  const dashboard = createDashboard({
    projects: [
      {
        id: '',
        store: storeAt(dir, 'tonight'),
        chat: fixtureChat(),
        setup: setupPlans(),
      },
    ],
    access: { localPort: 0 },
    publicDir: join(here, 'public'),
    bundle,
  });
  const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
  const base = `http://127.0.0.1:${local}`;
  const check = (name: string, run: () => Promise<unknown>) =>
    runStep('CONTROLS', name, run);
  try {
    for (const [width, height, size] of [SIZES[0], SIZES[2]]) {
      const context = await browser.newContext({
        viewport: { width, height },
        colorScheme: 'light',
      });
      const page = await context.newPage();
      page.on('pageerror', (error) =>
        report(`PAGEERROR ${CONTROLS} ${size}: ${error.message}`),
      );
      await page.clock.setFixedTime(NOW);
      const at = (name: string) => `${name} (${size})`;
      try {
        await page.goto(`${base}/#inbox`);
        await check(at('the theme toggle switches and keeps the theme'), () =>
          toggleTheme(page),
        );
        await check(at('Cmd-K opens the palette and goes to a view'), () =>
          paletteGoes(page),
        );
        await check(at('a ticket opens its timeline from /api/task'), () =>
          timelineOpens(page, base),
        );
        await check(at('an ask’s address scrolls to its card'), () =>
          askAddress(page, base),
        );
        await check(at('every Gantt bar shows its exact numbers'), () =>
          ganttTips(page, base),
        );
      } finally {
        await context.close();
      }
    }
  } finally {
    await dashboard.close();
  }
}

async function toggleTheme(page: Page) {
  const theme = () =>
    page.evaluate(() => document.documentElement.dataset.theme);
  if ((await theme()) !== 'light')
    throw new Error(`a light device draws ${await theme()} before any pick`);
  await page.click('button[aria-label="Use the dark theme"]');
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === 'dark',
    null,
    { timeout: 3000 },
  );
  if ((await page.evaluate(() => localStorage.getItem('theme'))) !== 'dark')
    throw new Error('the pick is not saved');
  await page.reload();
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === 'dark',
    null,
    { timeout: 3000 },
  );
  await page.click('button[aria-label="Use the light theme"]');
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === 'light',
    null,
    { timeout: 3000 },
  );
}

async function paletteGoes(page: Page) {
  const palette = page.locator('dialog.modal[open]');
  await page.keyboard.press('ControlOrMeta+k');
  await must('Cmd-K opens it', palette.waitFor({ timeout: 3000 }));
  if (
    !(await page.evaluate(() => document.activeElement?.id === 'palette-input'))
  )
    throw new Error('the palette input does not have the focus');
  await page.keyboard.type('plan');
  await page.keyboard.press('Enter');
  await must(
    'Enter closes it',
    palette.waitFor({ state: 'detached', timeout: 3000 }),
  );
  await must('Enter opens the Plan', opened(page, 'plan', 3000));
  if (!/#plan$/.test(page.url()))
    throw new Error(`the address is ${page.url()}, not #plan`);
  // The bar's button opens it too; arrows pick, and a pull request opens
  // its timeline.
  await page.click('.bar button[aria-label="Commands"]');
  await must('the button opens it', palette.waitFor({ timeout: 3000 }));
  await page.keyboard.type('timeline');
  const shown = await page.locator('#palette-list [role="option"]').count();
  if (shown < 2) throw new Error(`only ${shown} pull requests to pick`);
  await page.keyboard.press('ArrowDown');
  const picked = await page
    .locator('#palette-list [aria-selected="true"]')
    .textContent();
  const n = /#(\d+)/.exec(picked ?? '')?.[1];
  if (!n || picked === null)
    throw new Error(`ArrowDown picked "${picked}", not a pull request`);
  await page.keyboard.press('Enter');
  await must(
    `Enter opens the timeline of #${n}`,
    page
      .locator('dialog.panel[open] .panel-head h2', { hasText: `#${n}` })
      .waitFor({ timeout: 5000 }),
  );
  await page.keyboard.press('Escape');
  await must(
    'Escape closes the timeline',
    page.locator('dialog[open]').waitFor({ state: 'detached', timeout: 3000 }),
  );
  // Escape closes it without going anywhere.
  await page.keyboard.press('ControlOrMeta+k');
  await must('Cmd-K opens it again', palette.waitFor({ timeout: 3000 }));
  await page.keyboard.press('Escape');
  await must(
    'Escape closes it',
    palette.waitFor({ state: 'detached', timeout: 3000 }),
  );
  await must('Escape stays on the Plan', opened(page, 'plan', 3000));
}

/** Waits for `promise`, naming `what` failed when it does. */
async function must<T>(what: string, promise: Promise<T>) {
  try {
    return await promise;
  } catch (error) {
    throw new Error(`${what}: ${(error as Error).message.split('\n')[0]}`, {
      cause: error,
    });
  }
}

async function timelineOpens(page: Page, base: string) {
  await page.goto(`${base}/#control`);
  await opened(page, 'control');
  const open = page.locator('.ticket-open').first();
  const label = (await open.getAttribute('aria-label')) ?? '';
  const n = /#(\d+)/.exec(label)?.[1];
  if (!n) throw new Error(`the first ticket's button says "${label}"`);
  const [response] = await Promise.all([
    page.waitForResponse(
      (one) =>
        new URL(one.url()).pathname === '/api/task' &&
        new URL(one.url()).searchParams.get('subject') === `pr:${n}`,
      { timeout: 5000 },
    ),
    open.click(),
  ]);
  if (response.status() !== 200)
    throw new Error(`/api/task answered ${response.status()}`);
  const body = (await response.json()) as { n: number; title: string };
  const panel = page.locator('dialog.panel[open]');
  await panel
    .locator('.panel-head h2', { hasText: `#${n} ${body.title}` })
    .waitFor({ timeout: 3000 });
  await panel.locator('.timeline, .panel-body > p.empty').first().waitFor();
  if (!new RegExp(`#pr-${n}$`).test(page.url()))
    throw new Error(`the address is ${page.url()}, not #pr-${n}`);
  await panel.locator('button[aria-label="Close"]').click();
  await panel.waitFor({ state: 'detached', timeout: 3000 });
  if (!/#control$/.test(page.url()))
    throw new Error(`closing left the address at ${page.url()}`);
  // The timeline's own address, opened as a link, opens it over the
  // Control room.
  await page.goto('about:blank');
  await page.goto(`${base}/#pr-${n}`);
  await must(
    `the address #pr-${n} opens it`,
    panel
      .locator('.panel-head h2', { hasText: `#${n} ${body.title}` })
      .waitFor({ timeout: 5000 }),
  );
  await opened(page, 'control');
  // An address that changes to another timeline as the panel closes opens
  // that one: the close runs once, and leaves the new address alone.
  const other = await page.evaluate(async (n) => {
    const dialog = document.querySelector('dialog.panel[open]')!;
    const next = [...document.querySelectorAll('.ticket-open')]
      .map((one) => /#(\d+)/.exec(one.getAttribute('aria-label') ?? '')?.[1])
      .find((one) => one && one !== n);
    let closes = 0;
    dialog.addEventListener(
      'close',
      () => {
        closes += 1;
        if (closes === 1) location.hash = `#pr-${next}`;
      },
      { capture: true },
    );
    dialog
      .querySelector<HTMLButtonElement>('button[aria-label="Close"]')!
      .click();
    await new Promise((done) => setTimeout(done, 500));
    return next;
  }, n);
  await must(
    `the address #pr-${other}, set as #${n} closed, opens its timeline`,
    panel
      .locator('.panel-head h2', { hasText: `#${other} ` })
      .waitFor({ timeout: 5000 }),
  );
  if (!new RegExp(`#pr-${other}$`).test(page.url()))
    throw new Error(`the address is ${page.url()}, not #pr-${other}`);
}

async function askAddress(page: Page, base: string) {
  await page.goto(`${base}/#inbox`);
  await opened(page, 'inbox');
  const ids = await page
    .locator('main article.ask')
    .evaluateAll((cards) => cards.map((card) => card.id));
  const id = ids.at(-1);
  if (!id) throw new Error('the Inbox has no asks');
  await page.goto(`${base}/#${id}`);
  await opened(page, 'inbox');
  await page.waitForTimeout(200);
  const place = await page.evaluate((id) => {
    const card = document.getElementById(id)!.getBoundingClientRect();
    const bar = document.querySelector('header.bar')!.getBoundingClientRect();
    const end = document.documentElement.scrollHeight - innerHeight;
    return {
      top: card.top,
      bar: bar.bottom,
      // A card near the end of the page sits lower: the page cannot scroll on.
      bottom: scrollY >= end - 1,
    };
  }, id);
  if (
    place.top < place.bar - 1 ||
    (place.top > place.bar + 24 && !place.bottom)
  )
    throw new Error(
      `#${id} sits at ${Math.round(place.top)}px, the bar ends at ${Math.round(place.bar)}px`,
    );
}

async function ganttTips(page: Page, base: string) {
  await page.goto(`${base}/#plan`);
  await opened(page, 'plan');
  const rows = page.locator('.gantt .gantt-row:has(.tip)');
  const count = await rows.count();
  if (!count) throw new Error('the Plan chart has no bars');
  for (let i = 0; i < count; i += 1) {
    const row = rows.nth(i);
    const bar = row.locator('.tip');
    const [done, total] = (
      (await row.locator('.label small').textContent()) ?? ''
    )
      .split('/')
      .map(Number) as [number, number];
    const share = total ? Math.round((Math.min(done, total) / total) * 100) : 0;
    const want = `${done} of ${total} done (${share}%)`;
    const title = (await row.locator('.label b').textContent())!.split(
      ' · ',
    )[0]!;
    for (const how of ['hover', 'focus'] as const) {
      await page.mouse.move(0, 0);
      await page.evaluate(() =>
        (document.activeElement as HTMLElement)?.blur(),
      );
      if (how === 'hover') await bar.hover();
      else await bar.focus();
      const box = bar.locator('.tip-box');
      await box.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {
        throw new Error(`${title}: no tooltip on ${how}`);
      });
      const text = (await box.innerText()).replace(/\s+/g, ' ');
      if (!text.includes(want) || !text.includes(title))
        throw new Error(`${title} on ${how}: "${text}" does not say "${want}"`);
      const edge = await box.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, width: innerWidth };
      });
      if (edge.left < 0 || edge.right > edge.width || edge.top < 0)
        throw new Error(
          `${title} on ${how}: the tooltip runs off the screen (${Math.round(edge.left)} to ${Math.round(edge.right)} of ${edge.width}, top ${Math.round(edge.top)})`,
        );
    }
  }
  await page.mouse.move(0, 0);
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
    bundle,
    displayFont: projectDisplayFont(PRODUCT_DIR),
  });
  const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
  try {
    for (const [width, height, size] of SIZES)
      for (const theme of THEMES) {
        const context = await themed(width, height, theme);
        const page = await context.newPage();
        await page.clock.setFixedTime(NOW);
        let state = 'plan';
        const where = () => `${SETUP} ${state} ${size} ${theme}`;
        watch(page, where);
        for (const project of ['plan', 'failed', 'reading']) {
          state = project;
          await page.goto(`http://127.0.0.1:${local}/setup?project=${project}`);
          await page.evaluate(() => document.fonts.ready);
          await page
            .locator('#setup-view:not([data-state="loading"])')
            .waitFor({ timeout: 5000 })
            .catch(() => report(`NO PLAN ${where()}: the page never loaded`));
          await page.evaluate(() => {
            for (const details of document.querySelectorAll('details'))
              details.open = true;
          });
          for (const { kind, detail } of await layoutProblems(page, 'main'))
            report(`${kind} ${where()}: ${detail}`);
          const covered = await tabsCover(page);
          if (covered) report(`COVERED ${where()}: ${covered}`);
          await fullShot(page, `${SETUP}-${project}-${size}-${theme}.png`);
        }
        await context.close();
      }
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    page.on('pageerror', (error) =>
      report(`PAGEERROR ${SETUP}: ${error.message}`),
    );
    await page.clock.setFixedTime(NOW);
    const check = async (name: string, run: () => Promise<unknown>) => {
      await runStep('SETUP', name, run);
      // A step's stand-in answers never outlive it.
      await page.unrouteAll();
    };
    const refresh = page.locator('main button.setup-refresh');
    try {
      await page.goto(`http://127.0.0.1:${local}/setup?project=failed`);
      await check('Refresh reads the plan again', async () => {
        await refresh.click();
        await page.waitForFunction(
          () =>
            document.getElementById('setup-view')?.dataset.state === 'error' &&
            !document.querySelector<HTMLButtonElement>('main .setup-refresh')!
              .disabled,
          null,
          { timeout: 5000 },
        );
      });
      await check('a refused refresh says why', async () => {
        await page.route('**/api/setup/refresh*', (route) =>
          route.fulfill({
            status: 403,
            contentType: 'application/json',
            body: JSON.stringify({
              error: 'Only the dashboard’s own page can do this.',
            }),
          }),
        );
        await refresh.click();
        await page
          .locator('.setup-refused', {
            hasText:
              'The plan was not read: Only the dashboard’s own page can do this.',
          })
          .waitFor({ timeout: 3000 });
      });
      await check(
        'a refresh that cannot reach the dashboard says so',
        async () => {
          await page.route('**/api/setup/refresh*', (route) => route.abort());
          await refresh.click();
          await page
            .locator('.setup-refused', {
              hasText: 'Could not reach the dashboard',
            })
            .waitFor({ timeout: 3000 });
          if (await refresh.isDisabled())
            throw new Error('Refresh stayed disabled');
        },
      );
      await check(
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
      await check('the Setup tab opens the setup page and back', async () => {
        await page.goto(`http://127.0.0.1:${local}/?project=plan#inbox`);
        await openTab(page, 'setup');
        await page.waitForURL(/\/setup\?project=plan$/, { timeout: 3000 });
        await page.locator('.setup-step').first().waitFor({ timeout: 3000 });
        await openTab(page, 'control');
        await page.waitForURL(/\/\?project=plan#control$/, { timeout: 3000 });
      });
      await check('the project select keeps the setup page', async () => {
        await page.goto(`http://127.0.0.1:${local}/setup?project=plan`);
        await page.selectOption('select.project-pick', 'failed');
        await page.waitForURL(/\/setup\?project=failed$/, { timeout: 3000 });
        await page
          .locator('#setup-view[data-state="error"]')
          .waitFor({ timeout: 5000 });
      });
    } finally {
      await context.close();
    }
  } finally {
    await dashboard.close();
  }
}

/**
 * Plays `tailscale serve` for the tailnet origin: an HTTP proxy that the
 * browser asks to CONNECT to the origin, which ends TLS itself (with a
 * throwaway certificate) and hands each request to the tailnet listener
 * `port()` names, with the headers Tailscale adds. It streams the answers,
 * so the page's live stream works through it as it does on the tailnet.
 */
async function tailnetProxy(dir: string, port: () => number) {
  mkdirSync(dir, { recursive: true });
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-nodes',
      '-subj',
      `/CN=${APPLY_HOST}`,
      '-addext',
      `subjectAltName=DNS:${APPLY_HOST}`,
    ],
    { stdio: 'pipe' },
  );
  const tls = createHttpsServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (req, res) => {
      const upstream = httpRequest(
        {
          host: '127.0.0.1',
          port: port(),
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            host: APPLY_HOST,
            'tailscale-user-login': APPLY_OWNER,
          },
        },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      upstream.on('error', () => res.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    },
  );
  const sockets = new Set<Socket>();
  const proxy = createHttpServer();
  proxy.on('connect', (_req, socket: Socket, head: Buffer) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    tls.emit('connection', socket);
  });
  await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
  return {
    server: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`,
    close: () => {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      tls.close();
    },
  };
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
  // A one-step scratch plan. Return the typed answers through the actual
  // preview parser and use the same owner passkey as the Apply checks.
  const wizardPlan = structuredClone(SETUP_PLAN);
  const labels = wizardPlan.steps.find((s) => s.id === step)!;
  // Verify with the task runner still dry. Setup forgets this answer and
  // asks again immediately after a successful answer-only Apply.
  labels.id = 'verify';
  labels.title = 'Verify setup';
  labels.changes = [];
  labels.previews = [];
  labels.approval = null;
  wizardPlan.steps = [labels];
  labels.questions[0]!.open = true;
  labels.questions[0]!.listChoices = ['type:task', 'blocked'];
  labels.questions.push(
    { id: 'host', kind: 'text', prompt: 'Host name', open: true },
    {
      id: 'taskRunner',
      kind: 'boolean',
      prompt: 'Enable jobs?',
      open: true,
      remember: false,
      suggestion: false,
    },
    { id: 'token', kind: 'text', prompt: 'Token', open: true, secret: true },
    {
      id: 'provider',
      kind: 'choice',
      prompt: 'Provider',
      open: true,
      options: [
        { value: 'local', label: 'Local CLI' },
        { value: 'custom', label: 'Custom' },
      ],
    },
  );
  // A settled field shared by both provider presets follows the routing
  // choice, before the custom-only name. The owner can edit both in one run.
  labels.questions.push({
    id: 'region',
    kind: 'text',
    prompt: 'Region',
    open: false,
  });
  const savedName = {
    id: 'provider.name',
    kind: 'text',
    prompt: 'Custom name',
    open: false,
  } as const;
  let terminalComplete = false;
  let wizardVerified = false;
  let nextFailure: ApplyRunResult | undefined;
  const project = (id: string, result: ApplyRunResult | 'held' | 'slow') => {
    // Each retry must have its own started timestamp, even on the same digest.
    let applyTime = NOW;
    const setup = id.startsWith('wizard')
      ? new SetupPlans({
          repo: 'example/shop',
          now: () => NOW,
          run: async () => ({
            code: 0,
            stdout: JSON.stringify({
              ...wizardPlan,
              answers: {
                ...wizardPlan.answers,
                provider: 'custom',
                region: 'saved-region',
                [savedName.id]: 'stored-name',
              },
              steps: [
                {
                  ...labels,
                  questions: labels.questions
                    .concat(savedName)
                    .filter((q) => !terminalComplete || !q.secret)
                    .map((q) => ({
                      ...q,
                      open:
                        q.open &&
                        q.id !== 'provider' &&
                        (!wizardVerified || q.remember === false),
                    })),
                  changes: null,
                  previews: null,
                  digest: null,
                },
              ],
            }),
            stderr: '',
          }),
        })
      : setupPlans();
    const apply = new SetupApply({
      preview: async (draft) => {
        const answers = draft?.answers;
        // Detect with the saved region when a provider edit omitted it.
        // The custom route can need another question before it settles.
        const custom = answers?.provider === 'custom';
        const needsName = custom && answers.region !== 'second-region';
        if (
          Object.hasOwn(answers ?? {}, 'provider.name') ||
          answers?.host !== 'runner' ||
          answers.taskRunner !== false ||
          (!custom && answers.provider !== 'local') ||
          JSON.stringify(answers['github.labels']) !== '[]' ||
          Object.hasOwn(answers, 'token')
        )
          return {
            code: 2,
            stdout: '',
            stderr: 'setup: question host (github-settings): invalid',
          };
        const settled = labels.questions
          .filter((q) => !q.secret)
          .map((q) => ({ ...q, open: false }));
        return {
          code: 0,
          stdout: JSON.stringify({
            ...wizardPlan,
            answers: { region: 'saved-region', ...answers },
            steps: [
              {
                ...labels,
                questions: needsName
                  ? [
                      ...settled,
                      { ...savedName, open: true, suggestion: 'custom-name' },
                    ]
                  : settled,
                ...(needsName
                  ? { changes: null, previews: null, digest: null }
                  : {}),
              },
            ],
          }),
          stderr: '',
        };
      },
      origin: ORIGIN,
      repository: 'example/shop',
      plan: () => {
        const last = setup.status().last;
        return last?.ok ? last.plan : null;
      },
      run: () => {
        if (id.startsWith('wizard') && nextFailure) {
          const failure = nextFailure;
          nextFailure = undefined;
          return Promise.resolve(failure);
        }
        return result === 'held'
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
            : Promise.resolve(result);
      },
      ended: (outcome) => {
        if (id.startsWith('wizard')) {
          applyTime += 1000;
          wizardVerified = outcome.outcome === 'applied';
        }
        void setup.refresh();
      },
      loadKeys: () => ({ keys: [key.ownerKey], fetched: true }),
      logRefusal: () => {},
      now: () => applyTime,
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
  const wizards = SIZES.flatMap(([, , size]) =>
    THEMES.map((theme) => project('wizard-' + size + '-' + theme, 'slow')),
  );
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
  for (const { id, setup, apply, store } of [...shots, changed, ...wizards]) {
    const dashboard = createDashboard({
      projects: [{ id: '', store, setup, setupApply: apply }],
      access: {
        localPort: 0,
        ownerLogin: APPLY_OWNER,
        tailnetHost: APPLY_HOST,
      },
      tailnetOrigin: ORIGIN,
      publicDir: join(here, 'public'),
      bundle,
      displayFont: projectDisplayFont(PRODUCT_DIR),
    });
    dashboards.set(id, {
      dashboard,
      ...(await dashboard.listen({ local: 0, tailnet: 0 })),
    });
  }
  /** The dashboard the tailnet origin reaches now. */
  let serving = 'ready';
  const proxy = await tailnetProxy(
    join(dir, 'tls'),
    () => dashboards.get(serving)!.tailnet,
  );
  const open = (page: Page, id: string) => {
    serving = id;
    return page.goto(`${ORIGIN}/setup`);
  };
  /** A context whose browser reaches the tailnet origin through the proxy. */
  const tailnet = (options: Parameters<typeof browser.newContext>[0] = {}) =>
    browser.newContext({
      ...options,
      // Playwright sends loopback through a proxy too; the local
      // listener is reached directly, as on the Mac.
      proxy: { server: proxy.server, bypass: '127.0.0.1' },
      ignoreHTTPSErrors: true,
    });
  try {
    for (const [width, height, size] of SIZES)
      for (const theme of THEMES) {
        const context = await tailnet({
          viewport: { width, height },
          deviceScaleFactor: 2,
          colorScheme: theme === 'dark' ? 'light' : 'dark',
        });
        await context.addInitScript((pick) => {
          localStorage.setItem('theme', pick);
        }, theme);
        const page = await context.newPage();
        await page.clock.setFixedTime(NOW);
        let state = 'ready';
        const where = () => `${APPLY} ${state} ${size} ${theme}`;
        watch(page, where);
        if (wanted(APPLY))
          for (const id of [...shots.map((one) => one.id), 'local']) {
            state = id;
            if (id === 'local')
              await page.goto(
                `http://127.0.0.1:${dashboards.get('failed')!.local}/setup`,
              );
            else await open(page, id);
            await page.evaluate(() => document.fonts.ready);
            await page
              .locator('#setup-view:not([data-state="loading"])')
              .waitFor({ timeout: 5000 })
              .catch(() => report(`NO PLAN ${where()}: the page never loaded`));
            for (const { kind, detail } of await layoutProblems(page, 'main'))
              report(`${kind} ${where()}: ${detail}`);
            const covered = await tabsCover(page);
            if (covered) report(`COVERED ${where()}: ${covered}`);
            await fullShot(page, `${APPLY}-${id}-${size}-${theme}.png`);
          }
        await runStep('WIZARD', size + ' ' + theme, async () => {
          await standInPasskey(context, (challenge) =>
            makeAssertion(key, challenge),
          );
          terminalComplete = false;
          wizardVerified = false;
          nextFailure = undefined;
          const wizard = wizards.find(
            (w) => w.id === 'wizard-' + size + '-' + theme,
          )!;
          await wizard.setup.refresh();
          await open(page, wizard.id);
          const click = (name: string) =>
            page
              .getByRole('button', { name, exact: true })
              .click({ timeout: 5000 })
              .catch(() => {
                throw new Error('Could not press ' + name);
              });
          await page
            .locator('#setup-view[data-state="ok"]')
            .waitFor({ timeout: 4000 });
          await click('Start setup');
          await page
            .getByRole('button', { name: 'Next', exact: true })
            .press('Enter');
          const card = page.locator('.wizard');
          await card
            .locator('code')
            .filter({ hasText: '--only' })
            .waitFor({ timeout: 3000 })
            .catch(() => {
              throw new Error('Missing terminal prompt');
            });
          if ((await card.locator('input').count()) !== 5)
            throw new Error('Secret in browser');
          const host = card.getByLabel('Host name');
          const region = card.getByLabel('Region', { exact: true });
          const customName = card.getByLabel('Custom name');
          if ((await customName.inputValue()) !== 'stored-name')
            throw new Error('Missing stored provider answer');
          await click('Select none');
          await host.fill('runner');
          await card.getByLabel('Enable jobs?').selectOption('false');
          await customName.fill('edited-name');
          await card.getByLabel('Provider').selectOption('local');
          await customName.waitFor({ state: 'detached', timeout: 3000 });
          for (const problem of await layoutProblems(page, '.wizard'))
            report('WIZARD fields ' + size + ' ' + problem.detail);
          await fullShot(page, 'wizard-' + size + '-' + theme + '.png');
          await click('Back');
          await click('Next');
          terminalComplete = true;
          await click('Refresh step');
          await card
            .locator('code')
            .filter({ hasText: '--only' })
            .waitFor({ state: 'detached', timeout: 5000 });
          await page.waitForFunction(
            () =>
              document
                .querySelector('#setup-view')
                ?.getAttribute('data-state') === 'ok',
          );
          // A disconnected preview can be retried with the same edits.
          await page.evaluate(() => {
            const live = window.fetch;
            window.fetch = (input, init) => {
              if (String(input).includes('/api/setup/preview')) {
                window.fetch = live;
                return Promise.reject(new TypeError('Offline'));
              }
              return live(input, init);
            };
          });
          await click('Preview');
          await card
            .getByRole('alert')
            .filter({ hasText: /Connect|unavailable|offline/i })
            .waitFor({ timeout: 5000 });
          // Detection refuses local drafts with the saved or edited custom name.
          await click('Preview');
          await card.locator('button.setup-apply').waitFor({ timeout: 5000 });
          await click('Back');
          // A ready detection can settle an untouched saved field. Editing it
          // still requires a fresh offer for both edits before the first Apply.
          await region.waitFor({ timeout: 3000 }).catch(() => {
            throw new Error('Back hid the second saved field');
          });
          if ((await region.inputValue()) !== 'saved-region')
            throw new Error('Second saved answer lost');
          await region.fill('');
          await page.keyboard.type('first-region');
          if (
            !(await region.evaluate(
              (input) => input === document.activeElement,
            ))
          )
            throw new Error('Editing a saved field moved focus');
          const pairRequest = page.waitForRequest(
            (r) => r.url().includes('/api/setup/preview'),
            { timeout: 5000 },
          );
          await click('Preview');
          const pair = (await pairRequest).postDataJSON().answers;
          if (
            pair.provider !== 'local' ||
            pair.region !== 'first-region' ||
            Object.hasOwn(pair, 'provider.name')
          )
            throw new Error('Saved choices did not preview together');
          await card.locator('button.setup-apply').waitFor({ timeout: 5000 });
          await card.locator('h2').press('Escape');
          if ((await region.inputValue()) !== 'first-region')
            throw new Error('Escape lost the second edit');
          await card.getByLabel('Provider').selectOption('custom');
          // Hold detection at the request boundary until the form is locked.
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          await page.route(
            '**/api/setup/preview*',
            async (route) => {
              await gate;
              await route.continue();
            },
            { times: 1 },
          );
          try {
            await click('Preview');
            await card
              .locator('fieldset:disabled')
              .first()
              .waitFor({ timeout: 3000 });
            if (
              !(await card.getByLabel('Provider').isDisabled()) ||
              !(await card
                .getByRole('button', { name: 'Select none' })
                .isDisabled())
            )
              throw new Error('Editing during detection');
          } finally {
            release();
          }
          await customName.waitFor({ timeout: 5000 });
          await customName.fill('old-branch');
          await region.fill('');
          await page.keyboard.type('second-region');
          if (
            (await region.inputValue()) !== 'second-region' ||
            (await customName.count())
          )
            throw new Error(
              'Editing a partial detection lost the edited field or kept the following field',
            );
          await click('Preview');
          await card.locator('button.setup-apply').waitFor({ timeout: 5000 });
          await click('Back');
          await card.getByLabel('Provider').selectOption('local');
          if (await card.getByLabel('Custom name').count())
            throw new Error('Editing the provider left its hidden question');
          await click('Preview');
          await card.locator('button.setup-apply').waitFor({ timeout: 5000 });
          await card.locator('h2').press('Escape');
          if ((await host.inputValue()) !== 'runner')
            throw new Error('Back lost draft');
          await click('Preview');
          await card.locator('button.setup-apply').waitFor({ timeout: 5000 });
          for (const problem of await layoutProblems(page, '.wizard'))
            report('WIZARD ' + size + ' ' + problem.detail);
          const apply = card.locator('button.setup-apply');
          await apply.waitFor({ timeout: 4000 });
          if (theme === 'light') {
            await page.evaluate(() => {
              const credentials = navigator.credentials;
              const get = credentials.get;
              Object.defineProperty(credentials, 'get', {
                configurable: true,
                value: async () => {
                  Object.defineProperty(credentials, 'get', {
                    configurable: true,
                    value: get,
                  });
                  throw new DOMException('Cancelled', 'NotAllowedError');
                },
              });
            });
            await apply.click();
            await card
              .locator('.setup-apply-status')
              .waitFor({ timeout: 4000 });
            await click('Back');
            await click('Preview');
            await apply.waitFor();
            if (await card.locator('.setup-apply-status').count())
              throw new Error('Cancellation leaked into new preview');
            // A refused challenge may require a reload without starting a run.
            await page.evaluate(() => {
              const live = window.fetch;
              window.fetch = async (input, init) => {
                if (String(input).includes('/api/setup/apply/challenge')) {
                  window.fetch = live;
                  return new Response(
                    JSON.stringify({
                      reload: true,
                      error: 'Detection changed',
                    }),
                    {
                      status: 409,
                      headers: { 'Content-Type': 'application/json' },
                    },
                  );
                }
                return live(input, init);
              };
            });
            await apply.click();
            await card.locator('.setup-reload').waitFor({ timeout: 4000 });
            await click('Back');
            await click('Preview');
            await apply.waitFor();
            if (
              (await card.locator('.setup-apply-status').count()) ||
              (await card.getByRole('button', { name: 'Review again' }).count())
            )
              throw new Error('A stale challenge survived a fresh preview');
            nextFailure = {
              code: 3,
              stdout: '',
              stderr: 'setup: step changed',
            };
            await apply.click();
            await card
              .locator('[data-outcome="stale"]')
              .waitFor({ timeout: 7000 });
            await click('Preview');
            nextFailure = {
              code: 1,
              stdout: '',
              stderr: 'setup: verification failed',
            };
            await apply.click();
            await card
              .locator('[data-outcome="failed"]')
              .waitFor({ timeout: 7000 });
            await click('Preview');
          }
          // Lose only the response, after dispatch through the signed listener.
          await page.evaluate(() => {
            const live = window.fetch;
            window.fetch = async (input, init) => {
              const response = await live(input, init);
              if (
                new URL(response.url).pathname === '/api/setup/apply' &&
                response.status === 202
              ) {
                window.fetch = live;
                document.body.dataset.droppedApply = 'yes';
                throw new TypeError('Response lost after submission');
              }
              return response;
            };
          });
          await apply.click({ timeout: 5000 });
          await page
            .locator('body[data-dropped-apply=yes]')
            .waitFor({ timeout: 4000 });
          await card
            .locator('[data-outcome="applied"]')
            .waitFor({ timeout: 7000 })
            .catch(() => {
              throw new Error('Apply did not verify');
            });
          if (await card.locator('.setup-apply-status').count())
            throw new Error('Submission was reported as refused');
          // The read after verification has no recorded host. A retained
          // draft would still display the typed host from the failed attempts.
          await page.waitForFunction(
            () =>
              document.querySelector<HTMLInputElement>(
                '.wizard input[type=text]',
              )?.value === '',
            null,
            { timeout: 3000 },
          );
          if ((await card.getByLabel('Enable jobs?').inputValue()) !== 'false')
            throw new Error('Run-only yes carried forward');
          await card
            .getByRole('button', { name: 'Finish', exact: true })
            .click({ timeout: 8000 });
          await card.getByRole('link').waitFor({ timeout: 3000 });
          await card
            .getByText('1 of 1 steps verified', { exact: true })
            .waitFor({ timeout: 3000 });
          if (!(await page.locator('.wizard-project').count()))
            throw new Error('Missing project link');
        });
        await context.close();
      }

    if (!wanted(APPLY)) return;
    const context = await tailnet({ viewport: { width: 1440, height: 900 } });
    await standInPasskey(context, (challenge) => makeAssertion(key, challenge));
    const page = await context.newPage();
    page.on('pageerror', (error) =>
      report(`PAGEERROR ${APPLY}: ${error.message}`),
    );
    const check = (name: string, run: () => Promise<unknown>) =>
      runStep('APPLY', name, run);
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
      await page.locator('button.setup-apply').waitFor({ timeout: 5000 });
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
        animations: 'disabled',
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
    proxy.close();
    for (const { dashboard } of dashboards.values()) await dashboard.close();
  }
}

/** The authenticator in the page: Node signs each challenge with `sign`. */
async function standInPasskey(
  context: BrowserContext,
  sign: (challenge: string) => unknown,
) {
  await context.exposeFunction('signForCheck', sign);
  await context.addInitScript(() => {
    const bytes = (text: string) =>
      Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
        c.charCodeAt(0),
      ).buffer;
    const text = (view: Uint8Array) =>
      btoa(String.fromCharCode(...view))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    Object.defineProperty(navigator, 'credentials', {
      value: {
        get: async (options: CredentialRequestOptions) => {
          const challenge = options.publicKey!.challenge;
          const view =
            challenge instanceof ArrayBuffer
              ? new Uint8Array(challenge)
              : new Uint8Array(
                  challenge.buffer,
                  challenge.byteOffset,
                  challenge.byteLength,
                );
          const signed = await (
            window as unknown as {
              signForCheck: (challenge: string) => Promise<{
                credential_id: string;
                authenticator_data: string;
                client_data_json: string;
                signature: string;
              }>;
            }
          ).signForCheck(text(view));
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
}

/** The project select of an installation with several projects follows the other projects live. */
async function liveProjects() {
  const dir = join(scratch, 'live-projects');
  const dashboard = createDashboard({
    projects: [
      { id: 'shop', store: storeAt(join(dir, 'shop'), 'tonight') },
      { id: 'blog', store: storeAt(join(dir, 'blog'), 'alpha') },
    ],
    access: { localPort: 0 },
    publicDir: join(here, 'public'),
    bundle,
    pollMs: 100,
  });
  const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.on('pageerror', (error) =>
    report(`PAGEERROR ${SEVERAL}: ${error.message}`),
  );
  await page.clock.setFixedTime(NOW);
  const check = (name: string, run: () => Promise<unknown>) =>
    runStep('LIVE', name, run);
  const blog = page.locator('select.project-pick option[value="blog"]');
  try {
    await page.goto(`http://127.0.0.1:${local}/#control`);
    await check('the select names every project', async () => {
      const values = await page
        .locator('select.project-pick option')
        .evaluateAll((options) =>
          options.map((one) => (one as HTMLOptionElement).value),
        );
      if (values.join() !== 'shop,blog')
        throw new Error(`the select offers ${values.join()}`);
      if ((await page.inputValue('select.project-pick')) !== 'shop')
        throw new Error('the select does not show the open project');
    });
    await check(
      'a change in the other project reaches the select',
      async () => {
        if (/waiting/.test((await blog.textContent()) ?? ''))
          throw new Error('the alpha project already shows a count');
        writeFixture(join(dir, 'blog'), false, 'tonight');
        await page.waitForFunction(
          () =>
            /\(\d+ waiting\)/.test(
              document.querySelector('select.project-pick option[value="blog"]')
                ?.textContent ?? '',
            ),
          null,
          { timeout: 5000 },
        );
      },
    );
    await check('the select opens the other project', async () => {
      await page.selectOption('select.project-pick', 'blog');
      await page.waitForURL(/\/\?project=blog$/, { timeout: 3000 });
      await opened(page, 'inbox', 3000);
      if ((await page.inputValue('select.project-pick')) !== 'blog')
        throw new Error('the select does not show the open project');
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
      const visible = document.querySelector(scope);
      if (!visible) return [`nothing matches ${scope}`];
      const boxes = [
        ...visible.querySelectorAll<HTMLElement>(selector),
        ...document.querySelectorAll<HTMLElement>('header.bar, header.bar *'),
      ];
      /** Whether `el` is laid out on its own, out of `box`: fixed, or in a fixed element. */
      const detached = (el: Element, box: Element) => {
        for (
          let at: Element | null = el;
          at && at !== box;
          at = at.parentElement
        )
          if (getComputedStyle(at).position === 'fixed') return true;
        return false;
      };
      for (const box of new Set(boxes)) {
        if (!box.matches(selector)) continue;
        const b = box.getBoundingClientRect();
        if (!b.width || !box.checkVisibility()) continue;
        const style = getComputedStyle(box);
        const clips = /hidden|clip|auto|scroll/.test(style.overflowX);
        if (
          clips &&
          style.textOverflow !== 'ellipsis' &&
          box.scrollWidth > box.clientWidth + 1
        )
          found.push(
            `clipped ${box.tagName.toLowerCase()}.${box.className}: "${box.textContent!.trim().slice(0, 40)}" (${box.scrollWidth} > ${box.clientWidth})`,
          );
        if (clips) continue;
        for (const el of box.querySelectorAll<HTMLElement>('*')) {
          const r = el.getBoundingClientRect();
          if (!r.width || !el.checkVisibility()) continue;
          const own = getComputedStyle(el);
          if (own.textOverflow === 'ellipsis' || detached(el, box)) continue;
          // Status marks sit on edges by design, the highlighter's swash
          // hangs past the text as the mockups', and screen-reader text is
          // a 1px box by design.
          if (el.matches('.mark, .mark *, .hl, .sr-only')) continue;
          if (r.right > b.right + 1 || r.left < b.left - 1) {
            found.push(
              `spills ${box.tagName.toLowerCase()}.${box.className} > ${el.tagName.toLowerCase()}.${el.className}: "${el.textContent!.trim().slice(0, 40)}" by ${Math.round(Math.max(r.right - b.right, b.left - r.left))}px`,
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
        if (
          /hidden|clip/.test(style.overflowX) ||
          !el.clientWidth ||
          !el.checkVisibility()
        )
          continue;
        if (el.scrollWidth > el.clientWidth + 1)
          found.push(
            `overruns ${el.tagName.toLowerCase()}.${el.className}: "${el.textContent!.trim().slice(0, 40)}" (${el.scrollWidth} > ${el.clientWidth})`,
          );
      }
      // A select draws its chosen option's text itself, and cuts it off
      // without an ellipsis when the box is too narrow for it: a copy that
      // holds only that option, at its natural width, says what it needs.
      for (const select of [
        ...visible.querySelectorAll<HTMLSelectElement>('select'),
        ...document.querySelectorAll<HTMLSelectElement>('header.bar select'),
      ]) {
        if (!select.clientWidth || !select.checkVisibility()) continue;
        const label = select.selectedOptions[0]?.textContent ?? '';
        const copy = select.cloneNode(false) as HTMLSelectElement;
        copy.append(new Option(label));
        copy.style.cssText =
          'position:absolute;visibility:hidden;width:auto;min-width:0;max-width:none;flex:none';
        select.parentElement!.append(copy);
        const needs = copy.getBoundingClientRect().width;
        copy.remove();
        const has = select.getBoundingClientRect().width;
        if (needs > has + 1)
          found.push(
            `clipped select.${select.className}: "${label.slice(0, 40)}" (${Math.round(needs)} > ${Math.round(has)})`,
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

/** Two repositories deliberately use the same issue and PR numbers. */
async function taskPages() {
  for (const [width, height, size] of SIZES)
    for (const theme of THEMES) {
      const dir = join(scratch, 'tasks-' + size + theme);
      function project(id: string) {
        const at = join(dir, id);
        const store = storeAt(at, 'tonight');
        store.options.repository = id + '/repo';
        return { id, store, chat: fixtureChat(), setup: setupPlans() };
      }
      function update(id: string, blocked: boolean) {
        const path = join(dir, id, 'state.json');
        const state = JSON.parse(readFileSync(path, 'utf8'));
        state.subjects['issue:87654'] = {
          kind: 'issue',
          id: '87654',
          title: id + ' guide',
          state: 'open',
          since: new Date(NOW).toISOString(),
          fields: { backlog: true, blocked_label: blocked },
        };
        const session = CHAT_VIEW.session!.id;
        state.subjects['agent:lead'] = {
          kind: 'agent',
          id: 'lead',
          state: 'working',
          fields: { session_details: [{ id: session, status: 'working' }] },
        };
        if (blocked)
          Object.assign(state.subjects['issue:87654'].fields, {
            claimed_by: 'lead:' + session,
            claim_until: new Date(NOW + 60000).toISOString(),
          });
        state.subjects['issue:87655'] = {
          kind: 'issue',
          id: '87655',
          title: 'Delivery example',
          state: 'open',
          fields: { backlog: true },
        };
        state.subjects['pr:87656'] = {
          kind: 'pr',
          id: '87656',
          state: 'open',
          fields: { refs: ['issue:87655'], draft: true },
        };
        writeFileSync(path, JSON.stringify(state));
      }
      const projects = [project('shop'), project('blog')];
      for (const project of projects) {
        update(project.id, true);
        const event = {
          v: 1,
          op: 'set',
          subject: 'pr:87656',
          state: 'open',
          ts: new Date(NOW).toISOString(),
          title: project.id + ' delivery',
          fields: { refs: ['issue:87655'] },
        };
        appendFileSync(
          join(dir, project.id, 'events.jsonl'),
          JSON.stringify(event) + '\n',
        );
      }
      const serve = () =>
        createDashboard({
          projects,
          access: { localPort: 0 },
          publicDir: join(here, 'public'),
          bundle,
          pollMs: 100,
        });
      let dashboard = serve();
      const { local } = await dashboard.listen({ local: 0, tailnet: 0 });
      const context = await themed(width, height, theme);
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(4500);
        watch(page, () => 'tasks ' + size + ' ' + theme);
        await page.clock.setFixedTime(NOW);
        await runStep('TASKS', size + ' ' + theme, async () => {
          await page.goto(
            'http://127.0.0.1:' + local + '/?project=shop#control',
          );
          await page.route('**/api/goals*', (route) =>
            route.fulfill({ json: { goals: [] } }),
          );
          const conversation = {
            ...CHAT_VIEW,
            events: [
              ...CHAT_VIEW.events,
              { kind: 'text', text: 'Issue #12, PR #13, run 14. #15' },
            ],
          };
          await context.route('https://github.com/shop/repo/**', (route) =>
            route.fulfill({ body: 'Destination', contentType: 'text/plain' }),
          );
          let offline = false;
          await page.route('**/api/chat?*', (route) =>
            offline
              ? route.fulfill({ body: '{', contentType: 'application/json' })
              : route.fulfill({ json: conversation }),
          );
          // Keep the invoking view mounted, including Setup. Explicit links
          // open separately so the keyboard target and list position survive.
          for (const hash of [
            '#control',
            '#tasks',
            '#inbox',
            '#plan',
            '#activity',
            '#agents',
            '#plan/goals',
            '/setup',
          ]) {
            await page.goto('http://127.0.0.1:' + local + '/?project=blog');
            await page.goto(
              'http://127.0.0.1:' +
                local +
                (hash === '/setup'
                  ? '/setup?project=shop'
                  : '/?project=shop' + hash),
            );
            const trigger = page.getByRole('button', {
              name: 'Lead chat',
              exact: true,
            });
            await trigger.waitFor();
            await trigger.focus();
            await page.keyboard.press('Enter');
            const panel = page.locator('.chat-panel[open]');
            await panel.locator('.chat-list').waitFor();
            if (
              (await panel.evaluate((el) => el.matches(':modal'))) !==
              width < 1200
            )
              throw new Error('Wrong chat layout');
            for (const destination of [
              'https://github.com/shop/repo/issues/12',
              'https://github.com/shop/repo/pull/13',
              'https://github.com/shop/repo/actions/runs/14',
            ]) {
              const link = panel.locator('a[href="' + destination + '"]');
              await link.focus();
              if ((await link.getAttribute('target')) !== '_blank')
                throw new Error('Lost the current view');
              if (hash === '#tasks') {
                const opened = page.waitForEvent('popup');
                await page.keyboard.press('Enter');
                const popup = await opened;
                await popup.waitForLoadState();
                if (popup.url() !== destination)
                  throw new Error('Wrong repository target');
                await popup.close();
                await page.bringToFront();
              }
            }
            if (hash === '#tasks') {
              const log = panel.locator('.chat-log');
              await log.evaluate((el) => {
                el.scrollTop = 0;
              });
              offline = true;
              await panel
                .locator('.chat-meta', { hasText: /Disconnected/ })
                .waitFor({ timeout: 6500 });
              if (!(await log.locator('.chat-list').count()))
                throw new Error('Lost cached chat');
              conversation.version = 'new reply';
              conversation.events.push({ kind: 'text', text: 'Latest reply' });
              offline = false;
              await panel
                .getByText('Latest reply', { exact: true })
                .waitFor({ timeout: 6500 });
              if (await log.evaluate((el) => el.scrollTop > 40))
                throw new Error('Lost reading position');
              await panel
                .getByRole('button', { name: /Jump to latest/ })
                .click();
              if (
                await log.evaluate(
                  (el) => el.scrollHeight - el.scrollTop - el.clientHeight > 2,
                )
              )
                throw new Error('Missed latest reply');
            }
            await page.keyboard.press('Escape');
            await panel.waitFor({ state: 'hidden' }).catch(() => {
              throw new Error('Escape failed on ' + hash);
            });
            await page.waitForFunction(
              () =>
                document.activeElement?.getAttribute('aria-label') ===
                'Lead chat',
            );
          }
          await page.goto(
            'http://127.0.0.1:' + local + '/?project=shop#control',
          );
          await page.locator('.room-links a[href="#tasks"]').click();
          if (await page.locator('[id="issue-blog/87654"]').count())
            throw new Error('Expected the selected project only');
          const scope = page.getByLabel('Task scope');
          await scope.selectOption('all');
          const card = page.locator('[id="issue-blog/87654"]');
          const lane = page.getByLabel('Lane', { exact: true });
          if (width <= 1100 && (await lane.inputValue()) !== 'Stuck')
            throw new Error('Expected Stuck first');
          if (
            (await page.locator('.task-lane:visible').count()) !==
            (width <= 1100 ? 1 : 6)
          )
            throw new Error('Wrong lane count');
          if (
            await page.evaluate(
              () => document.documentElement.scrollWidth > innerWidth,
            )
          )
            throw new Error('Board overflows viewport');
          await card.focus();
          await page.screenshot({
            path: join(out, 'tasks-' + size + '-' + theme + '.png'),
          });
          const request = page.waitForRequest((r) =>
            r.url().includes('/api/issue?'),
          );
          await page.keyboard.press('Enter');
          const url = new URL((await request).url());
          if (
            url.searchParams.get('project') !== 'blog' ||
            url.searchParams.get('subject') !== 'issue:87654'
          )
            throw new Error('Wrong issue');
          await page.locator('.issue-panel .timeline').waitFor();
          await page.locator('.issue-panel summary').click();
          const output = page.locator('.issue-panel .live-output');
          await output.locator('.chat-list').waitFor();
          let reads = 0;
          await page.route('**/api/chat?*', (route) => {
            const params = new URL(route.request().url()).searchParams;
            if (
              params.get('project') !== 'blog' ||
              params.get('session') !== CHAT_VIEW.session!.id
            )
              throw new Error('Output lost its binding');
            reads++;
            return route.fulfill({
              json: {
                ...conversation,
                version: 'changed',
                session: { ...conversation.session, id: 'replacement' },
                events: [{ kind: 'text', text: 'Unrelated session' }],
              },
            });
          });
          await output.getByText(/unavailable/i).waitFor({ timeout: 6500 });
          await page.waitForTimeout(3300);
          if (
            reads !== 1 ||
            (await output.innerText()).includes('Unrelated session')
          )
            throw new Error('Followed a replacement session');
          await page.locator('.issue-panel summary').click();
          if (
            (await page
              .locator('.issue-panel .button')
              .getAttribute('href')) !== '/?project=blog#chat/issue-87654'
          )
            throw new Error('Wrong chat project');
          if (await page.locator('.issue-panel a[href*="#pr-"]').count())
            throw new Error('Unexpected PR');
          await page.screenshot({
            path: join(out, 'issue-' + size + '-' + theme + '.png'),
          });
          // Keep the visible issue and its keyboard target while the stream
          // reconnects, even when only the other project's snapshot changed.
          await dashboard.close();
          await page.locator('.task-age', { hasText: /blog.*Stale/ }).waitFor();
          if (!(await card.count()))
            throw new Error('Dropped the last known card');
          update('blog', false);
          dashboard = serve();
          await dashboard.listen({ local, tailnet: 0 });
          await page
            .locator('.task-age', { hasText: /blog.*Stale/ })
            .waitFor({ state: 'hidden', timeout: 15000 });
          await page
            .locator('.issue-panel')
            .getByText(/Planning/)
            .waitFor()
            .catch(() => {
              throw new Error('blocker did not clear');
            });
          await page.keyboard.press('Escape');
          await page
            .locator('[id="issue-blog/87654"]:focus')
            .waitFor()
            .catch(() => {
              throw new Error('focus lost ' + page.url().split('#')[1]);
            });
          if ((await scope.inputValue()) !== 'all')
            throw new Error('Lost scope');
          update('blog', true);
          await page
            .locator('.task-lane:first-child a:focus')
            .waitFor()
            .catch(() => {
              throw new Error('Moved focus lost');
            });
          if (width <= 1100) await lane.selectOption('Working');
          await page.locator('[id="issue-blog/87655"]').click();
          const link = page.locator('.issue-links a[href*="#pr-87656"]');
          await link.waitFor().catch(() => {
            throw new Error('Missing Delivery link');
          });
          if ((await link.getAttribute('href')) !== '/?project=blog#pr-87656')
            throw new Error('Wrong Delivery target');
          await link.click();
          await page.locator('dialog[open] .timeline').waitFor();
          await page
            .locator('dialog[open] h2', { hasText: 'blog delivery' })
            .waitFor();
          await page.goBack();
          await page
            .locator('.issue-panel[open]')
            .waitFor()
            .catch(() => {
              throw new Error('Panel missing after Back');
            });
          await page.getByRole('button', { name: 'Back', exact: true }).click();
          await page
            .locator('[id="issue-blog/87655"]:focus')
            .waitFor()
            .catch(async () => {
              throw new Error(
                'After Delivery ' +
                  (await page.evaluate(() =>
                    JSON.stringify([
                      location.hash,
                      history.state,
                      document.activeElement?.tagName,
                      document.activeElement?.id,
                      document.querySelector<HTMLSelectElement>(
                        '.task-selector',
                      )?.value,
                      document.querySelector<HTMLSelectElement>(
                        '.task-filters select',
                      )?.value,
                    ]),
                  )),
              );
            });
          if ((await scope.inputValue()) !== 'all')
            throw new Error('Lost project filter after Delivery');
        });
      } finally {
        await context.close();
        await dashboard.close();
      }
    }
}
