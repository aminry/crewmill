/**
 * What every view shows, from the view data the server builds (`buildViews`)
 * through the app's components, for the fixture snapshots.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ComponentChildren } from 'preact';
import { renderToString } from 'preact-render-to-string';
import { describe, expect, test } from 'vitest';
import { planShape } from '../../goal/goal.ts';
import type { GoalGraph } from '../../goal/graph.ts';
import { ownerInbox } from '../../inbox.ts';
import { buildModel } from '../src/model.ts';
import type { Clock } from '../src/format.ts';
import { renderShell } from '../src/shell.ts';
import type { FactoryState, LoggedEvent } from '../src/types.ts';
import {
  buildViews,
  logLine,
  type Snapshot,
  type TruthReport,
  type ViewOptions,
} from '../src/views.ts';
import { ActivityView, repeats } from '../ui/activity.tsx';
import { ControlView, LandedMembers, trainLabel } from '../ui/control.tsx';
import type { LogLine, ViewData } from '../ui/data.ts';
import { Briefing, InboxView } from '../ui/inbox.tsx';
import { ClockContext } from '../ui/parts.tsx';
import { Gantt, PlanView } from '../ui/plan.tsx';
import { NOW, events, tonight } from './fixtures/tonight.ts';
import { variant } from './fixtures/variants.ts';
import { withFollowUps } from './fixtures/follow-ups.ts';

const clock: Clock = { now: NOW, timeZone: 'America/Los_Angeles' };
const logged = (list = events): LoggedEvent[] =>
  list.map((event, i) => ({ at: i * 100, next: i * 100 + 100, event }));
const open = () => {};

const render = (node: ComponentChildren, at: Clock = clock) =>
  renderToString(
    <ClockContext.Provider value={at}>{node}</ClockContext.Provider>,
  );

/** How Preact escapes text and attribute values: `&`, `<` and `"`. */
const escText = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

function viewData(
  snapshot: Snapshot,
  options: {
    truth?: TruthReport;
    view?: ViewOptions;
    interactive?: boolean;
    clock?: Clock;
    log?: LoggedEvent[];
  } = {},
): ViewData {
  const at = options.clock ?? clock;
  return {
    ...buildViews(
      snapshot,
      snapshot.status === 'ok' ? buildModel(snapshot.state, at.now) : null,
      options.log ?? logged(),
      at,
      options.truth,
      options.view,
    ),
    version: 1,
    interactive: options.interactive ?? false,
  };
}

/** Every view's markup for one state. */
function views(
  state: FactoryState,
  options: Parameters<typeof viewData>[1] = {},
) {
  const data = viewData({ status: 'ok', state }, options);
  const at = options.clock ?? clock;
  return {
    data,
    inbox: render(<InboxView views={data} />, at),
    control: render(<ControlView views={data} open={open} />, at),
    plan: render(<PlanView views={data} />, at),
    activity: render(<ActivityView views={data} open={open} />, at),
  };
}
const VIEWS = ['inbox', 'control', 'plan', 'activity'] as const;
const all = (out: ReturnType<typeof views>) =>
  VIEWS.map((view) => out[view]).join('');

/** From the first `start` to the first `end` after it. */
function between(html: string, start: string, end: string) {
  const at = html.indexOf(start);
  expect(at, start).toBeGreaterThan(-1);
  return html.slice(at, html.indexOf(end, at));
}
const askCard = (html: string, key: string) =>
  between(html, `data-key="${key}"`, '</article>');
/** A ticket on the line, by its subject. */
function ticket(html: string, key: string) {
  const at = html.search(
    new RegExp(`<li class="ticket[^"]*" data-key="${key}"`),
  );
  expect(at, key).toBeGreaterThan(-1);
  return html.slice(at, html.indexOf('</li>', at));
}
/** The In production card. */
const prodCard = (control: string) =>
  between(control, '<div class="sheet prod">', '</section>');
const briefingText = (state: FactoryState, needs?: number) => {
  const model = buildModel(state, NOW);
  return render(<Briefing model={model} needs={needs ?? model.asks.length} />);
};

test('marks overdue owner asks in the Inbox', () => {
  const { state } = tonight();
  state.subjects!['ask:outlook-sign-in']!.since = new Date(
    NOW - 25 * 60 * 60_000,
  ).toISOString();
  const card = askCard(views(state).inbox, 'ask:outlook-sign-in');
  expect(card).toMatch(
    /<header class="card-meta">[^]*?<strong class="pen">Overdue<\/strong>[^]*?<\/header>/,
  );
});

test('omits deploy views for a project without staging or production', () => {
  const { state } = tonight();
  state.deploymentSettings = {
    productionHealth: false,
    stagingHealth: false,
    productionSmoke: false,
    stagingWorkflow: false,
  };
  for (const n of [220, 221, 222]) {
    state.subjects!['train:' + n] = {
      ...state.subjects!['train:231']!,
      id: String(n),
    };
  }
  delete state.production;
  delete state.main?.unreleased;
  expect(buildModel(state, NOW).landed.length).toBeGreaterThan(5);
  const html = views(state, {
    truth: { at: new Date(NOW).toISOString(), findings: [] },
  });
  expect(html.inbox).toContain('Checked against GitHub <time');
  expect(html.control).not.toContain('not in production');
  expect(html.control).not.toContain('id="prod"');
  expect(html.inbox).not.toContain('Production runs');
  expect(html.control).not.toMatch(/class="lane (production|staging)\b/);
  expect(html.control).toContain('class="lane main"');
  expect(html.control).toContain('--lanes:5');
});

test('renders deploy details with only a production health endpoint', () => {
  const { state } = tonight();
  state.deploymentSettings = {
    productionHealth: true,
    stagingHealth: false,
    productionSmoke: false,
    stagingWorkflow: false,
  };
  const fields = state.subjects!['deploy:4j']!.fields!;
  delete fields.smoke;
  expect(views(state).control).toContain('<div class="muted">train 228</div>');
  delete fields.trains;
  expect(views(state).control).not.toContain('<div class="muted"></div>');
});

describe('the briefing', () => {
  test('says what needs the owner, what lands next and what runs', () => {
    const text = briefingText(tonight().state).replace(/<[^>]+>/g, '');
    expect(text).toBe(
      '3 things need you. Train 232 lands about 3:10 AM. Production runs 209388c6, 13/13 smoke.',
    );
  });

  test('marks a red train and a failed smoke with the red pen', () => {
    const html = briefingText(variant('trouble')!.state);
    expect(html).toMatch(/<span class="pen">Train 232 is red\.\s*<\/span>/);
    expect(html).toContain('<span class="pen">smoke 12/13</span>');
  });

  test('a red train names its failed jobs until the RM sets a class', () => {
    const fixture = variant('trouble')!;
    const red = (fields: Record<string, unknown>) => {
      const state = structuredClone(fixture.state);
      state.subjects!['train:232']!.fields = {
        ...state.subjects!['train:232']!.fields,
        ...fields,
      };
      return views(state).control;
    };
    const classless = { failure_class: undefined };
    const named = red({ ...classless, failed_jobs: 'Unit_tests,Browser_(x)' });
    // The train's ticket on the line, and its row under Landing next.
    expect(named).toContain(
      '<p class="reason">Failed: Unit tests, Browser (x)</p>',
    );
    expect(named).toContain(
      'Failed: Unit tests, Browser (x) · fix #1390</span>',
    );
    expect(red(classless)).toContain('<p class="reason">Failed</p>');
    // A class the RM set wins.
    expect(
      red({ failed_jobs: 'Unit_tests', failure_class: 'Class 18' }),
    ).toContain('<p class="reason">Class 18</p>');
  });

  test('on an alpha night, says nothing needs the owner', () => {
    const text = briefingText(variant('alpha')!.state).replace(/<[^>]+>/g, '');
    expect(text).toBe(
      'Nothing needs you. No train is running. Production runs 209388c6, 13/13 smoke.',
    );
  });
});

describe('Needs you, read-only on this Mac', () => {
  test('offers no control to answer with', () => {
    const out = views(tonight().state);
    // No form or field anywhere: nothing answers an ask on this listener.
    for (const view of VIEWS)
      expect(out[view], view).not.toMatch(
        /<form|<input|<select|<textarea|method=/i,
      );
    // The Inbox has no button at all.
    expect(out.inbox).not.toMatch(/<button/i);
    // The other views' buttons only open a pull request's timeline.
    for (const view of ['control', 'plan', 'activity'] as const)
      for (const [, cls] of out[view].matchAll(
        /<button\b[^>]*\bclass="([^"]*)"/g,
      ))
        expect(
          ['ticket-open', 'what-button', 'member', 'link'],
          view,
        ).toContain(cls);
    expect(all(out).match(/<button\b/g)?.length).toBe(
      all(out).match(
        /<button\b[^>]*\bclass="(ticket-open|what-button|member|link)"/g,
      )?.length,
    );
  });

  test('shows a gated ask with the way to answer it and no options', () => {
    const card = askCard(views(tonight().state).inbox, 'ask:staging-reset');
    expect(card).toContain('Standing-approval exception.');
    expect(card).toContain('Give your approval in the desk session');
    expect(card).not.toContain('class="options');
  });

  test('lists a routine ask’s options, marks the recommended one, and says how to answer', () => {
    const html = views(tonight().state).inbox;
    expect(html).toContain('Waiting on you');
    const card = askCard(html, 'ask:dashboard-push');
    expect(card).toContain('No summary recorded.');
    expect(card).toContain(
      escText(
        tonight().state.subjects!['ask:dashboard-push']!.fields!
          .question as string,
      ),
    );
    expect(card).toContain(
      '<li class="option recommended"><div class="option-body"><span class="option-head"><span class="option-label">Turn them on</span><span class="rec">Recommended</span></span></div></li><li class="option"><div class="option-body"><span class="option-head"><span class="option-label">Not now</span></span></div></li>',
    );
    expect(card).toContain(
      'Answer on the tailnet URL with your passkey or in the desk session.',
    );
  });

  test('renders summary, Markdown comment body, recommended-option reason, GitHub links and Seattle time in order', () => {
    const { state } = tonight();
    state.repository = 'acme/shop';
    state.subjects!['ask:packages-cut'] = {
      kind: 'ask',
      id: 'packages-cut',
      title: 'Cut shared packages before release?',
      state: 'open',
      since: '2026-12-01T10:50:00Z',
      role: 'lead',
      links: [
        'issue:3621',
        'pr:3640',
        'url:https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
      ],
      fields: {
        for: 'owner',
        question: 'Cut shared packages before release?',
        summary:
          'We need to decide whether to split the shared packages before the release cut. Waiting keeps the cut smaller, while splitting now unblocks two follow-up PRs.',
        options: [
          { id: '1', label: 'Split now' },
          { id: '2', label: 'Wait until after release' },
        ],
        recommend: '1',
        recommend_why: 'Unblocks both pending PRs with low migration risk.',
        answer_kind: 'choice',
        context:
          'url:https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
      },
    };
    state.asks_open!.push('ask:packages-cut');
    state.ask_bodies = {
      'ask:packages-cut': {
        comment_id: '7869187002',
        body: [
          '## Trade-offs',
          '',
          'See [issue #3621](https://github.com/acme/shop/issues/3621) and [blocked link](https://evil.example/x).',
          '',
          '<script>alert(1)</script>',
          '',
          '- **Split now**: unblocks PR #3640',
          '- **Wait**: delays two builders',
        ].join('\n'),
        url: 'https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
        issue: '3621',
        repo: 'acme/shop',
        fetched_at: '2026-12-01T10:54:00Z',
      },
    };

    // Even when rendered with a UTC clock, the ask card shows Seattle time (PST/PDT).
    const utcClock: Clock = { now: NOW, timeZone: 'UTC' };
    const card = askCard(
      views(state, { clock: utcClock }).inbox,
      'ask:packages-cut',
    );
    expect(card).not.toContain('No summary recorded.');
    expect(card).toContain('split the shared packages before the release cut');
    // The body goes through the server's safe Markdown renderer.
    expect(card).toContain('<h4>Trade-offs</h4>');
    expect(card).toContain(
      '<a href="https://github.com/acme/shop/issues/3621" target="_blank" rel="noopener noreferrer">issue #3621</a>',
    );
    expect(card).not.toContain('https://evil.example/x');
    expect(card).not.toContain('<script>alert(1)</script>');
    expect(card).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(card).toContain(
      '<span class="option-why">Unblocks both pending PRs with low migration risk.</span>',
    );
    const link = (label: string, url: string) =>
      new RegExp(
        `<a href="${url.replace(/[.?#]/g, '\\$&')}" target="_blank" rel="noopener noreferrer">${label}<svg`,
      );
    const links = between(card, '<footer class="links"', '</footer>');
    expect(links).toMatch(
      link('Issue #3621', 'https://github.com/acme/shop/issues/3621'),
    );
    expect(links).toMatch(
      link(
        'Comment',
        'https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
      ),
    );
    expect(links).toMatch(
      link('PR #3640', 'https://github.com/acme/shop/pull/3640'),
    );
    expect(card).toContain('Asked by lead');
    expect(card).toContain('Dec 1, 2:50 AM PST');

    // Who asked and when heads the card; then summary -> body -> options -> links.
    const idxWho = card.indexOf('class="card-meta"');
    const idxTitle = card.indexOf('<h3>');
    const idxSummary = card.indexOf('class="ask-summary"');
    const idxBody = card.indexOf('class="ask-body"');
    const idxOptions = card.indexOf('class="options"');
    const idxLinks = card.indexOf('class="links"');
    expect(idxWho).toBeGreaterThan(0);
    expect(idxTitle).toBeGreaterThan(idxWho);
    expect(idxSummary).toBeGreaterThan(idxTitle);
    expect(idxBody).toBeGreaterThan(idxSummary);
    expect(idxOptions).toBeGreaterThan(idxBody);
    expect(idxLinks).toBeGreaterThan(idxOptions);

    // The passkey view also renders the recommended option with its one-line reason.
    const tailnetCard = askCard(
      views(state, { clock: utcClock, interactive: true }).inbox,
      'ask:packages-cut',
    );
    expect(tailnetCard).toContain(
      '<span class="option-why">Unblocks both pending PRs with low migration risk.</span>',
    );

    // A summer timestamp renders in Seattle daylight time (PDT).
    state.subjects!['ask:packages-cut']!.since = '2026-07-01T16:30:00Z';
    const summer = views(state, {
      clock: { now: Date.parse('2026-07-01T17:00:00Z'), timeZone: 'UTC' },
    });
    expect(summer.inbox).toContain('Jul 1, 9:30 AM PDT');
  });

  test('renders a card without a linked comment body or summary cleanly', () => {
    const { state } = tonight();
    state.subjects!['ask:bare-legacy'] = {
      kind: 'ask',
      id: 'bare-legacy',
      title: 'Legacy ask with no summary or comment',
      state: 'open',
      since: '2026-12-01T10:50:00Z',
      role: 'platform',
      fields: {
        for: 'owner',
        question: 'Legacy ask with no summary or comment',
        options: [
          { id: '1', label: 'Proceed' },
          { id: '2', label: 'Hold' },
        ],
        answer_kind: 'choice',
      },
    };
    state.asks_open!.push('ask:bare-legacy');
    const card = askCard(views(state).inbox, 'ask:bare-legacy');
    expect(card).toContain(
      '<p class="ask-summary no-summary">No summary recorded.</p>',
    );
    expect(card).not.toContain('class="ask-body"');
    expect(card).not.toContain('class="links"');
    expect(card).toContain('Asked by platform');
    expect(card).toContain('Dec 1, 2:50 AM PST');
  });

  test('marks a desk-recorded owner answer as relayed and unverified', () => {
    const { state } = tonight();
    const ask = state.subjects!['ask:dashboard-push']!;
    ask.state = 'resolved';
    ask.fields!.answer = '2';
    ask.fields!.answered_at = new Date(clock.now - 60_000).toISOString();
    ask.fields!.answered_by = 'lead:12345678';
    expect(views(state).inbox).toContain('Relayed by the desk (unverified)');
    ask.fields!.answered_by = 'owner:iphone';
    ask.fields!.answered_via = 'passkey';
    expect(views(state).inbox).not.toContain(
      'Relayed by the desk (unverified)',
    );
  });

  test('never shows an ask meant for the lead', () => {
    expect(views(tonight().state).inbox).not.toContain(
      'Which train goes first?',
    );
  });
});

test('escapes every string from the state', () => {
  const { state } = tonight();
  const bad = '<img src=x onerror=alert(1)>';
  state.subjects!['pr:1381']!.title = bad;
  state.subjects!['ask:outlook-sign-in']!.fields!.question =
    '"><script>x</script>';
  const out = views(state);
  const html = all(out);
  expect(html).not.toContain('<img src=x');
  expect(html).not.toContain('<script>x');
  expect(html).toContain(escText(bad));
  // The page's boot block carries the same data as JSON, which no string in
  // it can close or break out of.
  const page = renderShell(
    {
      config: {
        name: 'Factory',
        product: 'Shop',
        setup: false,
        passkeys: false,
        listener: 'local',
      },
      views: out.data,
    },
    'v',
  );
  expect(page).not.toContain('<img src=x');
  expect(page).not.toContain('<script>x');
});

/** The hashes the page answers to (`parseLocation` in `ui/app.tsx`). */
const SECTION_LINKS = [
  'inbox',
  'control',
  'plan',
  'activity',
  'chat',
  'brief',
  'landing',
  'log',
];

test('gives no element an id that a section link would jump to', () => {
  for (const interactive of [false, true]) {
    const out = views(tonight().state, { interactive });
    const ids = [...all(out).matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!);
    for (const id of SECTION_LINKS) expect(ids, id).not.toContain(id);
    // `#pr-N` opens a timeline, not an element.
    expect(ids.filter((id) => /^pr-\d+$/.test(id))).toEqual([]);
    // `#ask-<slug>` lands on that ask's card.
    for (const ask of out.data.asks)
      expect(out.inbox).toMatch(
        new RegExp(
          `<article class="card ask" id="ask-${ask.slug}" data-key="${ask.key}"`,
        ),
      );
  }
});

describe('the Operating settings card (issue 276)', () => {
  test('wraps its content in the padded settings sheet', () => {
    const html = views(variant('trouble')!.state).inbox;
    const card = between(html, 'id="operating-settings"', '</section>');
    expect(card).toMatch(
      /<div class="sheet settings"><p>Hold builder starts to two sessions [^<]*until main is green again <span class="muted">· lead:lead<\/span><\/p><details><summary>Settings after change<\/summary><pre>\{\n {2}&quot;maxBuilderSessions&quot;: 2,[^<]*<\/pre><\/details><\/div>/,
    );
  });

  test('escapes the reason, the operator and the settings', () => {
    const { state } = variant('trouble')!;
    const fields = state.subjects!['ref:operating-settings']!.fields!;
    fields.reason = '<b>why</b>';
    fields.operator = 'lead:<i>';
    fields.new = { note: '</pre>' };
    const html = views(state).inbox;
    expect(html).toContain(
      '<p>&lt;b>why&lt;/b> <span class="muted">· lead:&lt;i></span></p>',
    );
    expect(html).toContain('&quot;note&quot;: &quot;&lt;/pre>&quot;');
    expect(html).not.toContain('<b>why</b>');
    expect(html).not.toContain('<i>');
  });

  test('style.css insets and sizes it like the other side cards', () => {
    const css = readFileSync(
      join(import.meta.dirname, '../ui/style.css'),
      'utf8',
    );
    // Every declaration of the top-level rules whose selector list names it.
    const rule = (selector: string) =>
      [...css.matchAll(/(?:^|\n)([^@{}\n][^{}]*?)\s*\{([^}]*)\}/g)]
        .filter(([, list]) =>
          list!.split(',').some((one) => one.trim() === selector),
        )
        .map(([, , body]) => body)
        .join('');
    // The same inset and body size as the Plan's sheets.
    expect(rule('.waves')).toMatch(/padding:\s*16px 20px;/);
    expect(rule('.settings')).toMatch(/padding:\s*16px 20px;/);
    expect(rule('.settings')).not.toMatch(/font-size/);
    expect(rule('.waves')).not.toMatch(/font-size/);
    expect(rule('.settings summary')).toMatch(/color:\s*var\(--muted\);/);
    expect(rule('.settings pre')).toMatch(/white-space:\s*pre-wrap;/);
    // On a phone it narrows with the other side cards.
    expect(css).toMatch(
      /@media \(max-width: 700px\) \{[\s\S]*?\.epics,\s*\.settings,[^{]*\{\s*padding-left:\s*14px;\s*padding-right:\s*14px;/,
    );
  });
});

test('every view renders for every variant', () => {
  for (const name of ['tonight', 'alpha', 'trouble'] as const) {
    const out = views(variant(name)!.state);
    for (const view of VIEWS)
      expect(out[view].length, view).toBeGreaterThan(100);
  }
});

test('says so when there is no data yet, or it cannot be read', () => {
  // The shell (`ui/app.tsx`) shows "No data yet." or the message for these,
  // in place of the views.
  const empty = viewData({ status: 'empty' });
  expect(empty.status).toBe('empty');
  expect(empty.model).toBeNull();
  expect(empty.needs).toBe(0);
  const broken = viewData({
    status: 'error',
    message: 'state.json isn’t valid JSON',
  });
  expect(broken.status).toBe('error');
  expect(broken.message).toBe('state.json isn’t valid JSON');
  expect(broken.needs).toBe(0);
});

describe('the Activity log', () => {
  /** The Activity view with these lines alone. */
  const activity = (lines: LogLine[]) =>
    render(
      <ActivityView
        views={{ ...views(tonight().state).data, log: lines }}
        open={open}
      />,
    );

  test('leaves collector heartbeats out', () => {
    const heartbeat = logged().find((item) => item.event.op === 'collect')!;
    expect(logLine(heartbeat, tonight().state)).toBeNull();
    expect(
      views(tonight().state).data.log.map((line) => line.key),
    ).not.toContain(`ev:${heartbeat.at}`);
  });

  test('shows a withdrawn ask as withdrawn, with its reason, and not as an answer', () => {
    const { state } = tonight();
    const withdrawn = logged([
      {
        v: 1,
        ts: '2026-12-01T10:56:00Z',
        by: 'lead:db9944b3',
        op: 'withdraw',
        subject: 'ask:outlook-sign-in',
        fields: { reason: 'the owner decided against it <b>' },
      },
    ])[0]!;
    const html = activity([logLine(withdrawn, state)!]);
    expect(html).toContain('Withdrawn: Check the new sign-in email in Outlook');
    expect(html).toContain('<p>the owner decided against it &lt;b></p>');
    expect(html).toContain('<small>lead</small>');
    expect(html).not.toContain('Answered');
  });

  test('highlights a new ask for the owner', () => {
    const { state } = tonight();
    const ask = logged().find(
      (item) => item.event.subject === 'ask:dashboard-push',
    )!;
    expect(activity([logLine(ask, state)!])).toContain(
      'New ask for you: <span class="hl">Turn on phone alerts for new asks?</span>',
    );
  });

  test('writes a blocked PR’s state in the red pen, with its note and author', () => {
    const blocked = logged().find((item) => item.event.subject === 'pr:1397')!;
    const html = activity([logLine(blocked, tonight().state)!]);
    expect(html).toContain('<span class="state pen">blocked</span>');
    expect(html).toContain('<p>Repeats wait for the remote queue</p>');
    expect(html).toContain('<small>design</small>');
  });

  test('lists events newest first', () => {
    const html = views(tonight().state).activity;
    expect(html.indexOf('CI shard 3 of 4 passed')).toBeGreaterThan(-1);
    expect(html.indexOf('CI shard 3 of 4 passed')).toBeLessThan(
      html.indexOf('UI batch 6'),
    );
  });
});

const gantt = (state: FactoryState) =>
  render(<Gantt waves={buildModel(state, NOW).waves} />);

test('the Gantt draws a row per wave, its target and the now line', () => {
  const html = gantt(tonight().state);
  expect(html.match(/<li class="gantt-row /g)).toHaveLength(3);
  expect(html.match(/class="target"/g)).toHaveLength(3);
  expect(html.match(/class="now"/g)).toHaveLength(3);
  expect(html).toContain(
    'aria-label="Wave 2a · Core and accounts: 97 of 109 tasks done, target Dec 3"',
  );
  // Every position stays on the chart.
  const lefts = [...html.matchAll(/left:(-?[\d.]+)%/g)].map(([, value]) =>
    Number(value),
  );
  expect(lefts.length).toBeGreaterThan(0);
  for (const value of lefts) expect(value).toBeGreaterThanOrEqual(0);
  for (const value of lefts) expect(value).toBeLessThanOrEqual(100);
});

test('the Plan splits each wave and epic into plan and follow-ups', () => {
  const html = views(withFollowUps()).plan;
  // The wave summaries (the earlier Brief's) and the By epic cards.
  const summaries = between(html, '<div class="wave-cards">', 'id="timeline"');
  const epics = between(html, 'id="epics"', '</section>');
  for (const part of [summaries, epics]) {
    expect(part).toContain('plan 97/109 · follow-ups 3 open, 2 done');
    expect(part).toContain('follow-ups 2 open, 1 done');
    expect(part).toContain('CI v2');
  }
  expect(html).toContain('plan 30/36 · follow-ups 2 open, 1 done');
  expect(html).toContain('<b>INF</b> CI v2 - faster, cheaper CI');
  expect(html).toContain('>99/114<');
  // Closed-only follow-ups explain why Other 1/1 has zero open (#2536).
  const epic = (id: string) =>
    html
      .split('<li class="epic">')
      .find((part) => part.includes(`<b>${id}</b>`))!
      .split('</li>')[0]!;
  expect(epic('Other')).toContain(
    '<p class="counts">follow-ups 0 open, 1 done</p>',
  );
  // Open-only follow-ups omit ", 0 done".
  expect(epic('OPS')).toContain(
    '<p class="counts">plan 4/6 · follow-ups 1 open</p>',
  );
  // A wave and an epic with no follow-up say nothing about them.
  expect(epic('E1')).not.toContain('class="counts"');
});

test('a single-epic card says its follow-up count once, and an unstarted label-only wave reads Not started', () => {
  const state = withFollowUps();
  state.subjects!['issue:950'] = {
    kind: 'issue',
    id: '950',
    title: 'unstarted item 1',
    state: 'open',
    fields: {
      backlog: true,
      wave: '3',
      epic: 'E1',
      epic_title: 'E1 - Next milestone',
    },
  };
  state.subjects!['issue:951'] = {
    kind: 'issue',
    id: '951',
    title: 'unstarted item 2',
    state: 'open',
    fields: {
      backlog: true,
      wave: '3',
      epic: 'E1',
      epic_title: 'E1 - Next milestone',
    },
  };
  // Multi-epic label-only wave keeps its wave-level summary line.
  state.subjects!['issue:960'] = {
    kind: 'issue',
    id: '960',
    title: 'multi-epic a',
    state: 'open',
    fields: { backlog: true, wave: '4', epic: 'A' },
  };
  state.subjects!['issue:961'] = {
    kind: 'issue',
    id: '961',
    title: 'multi-epic b',
    state: 'closed',
    fields: { backlog: true, wave: '4', epic: 'B' },
  };

  // Single-epic planned wave whose wave plan differs from its sole epic keeps
  // the wave-level split so the plan count is not hidden.
  state.subjects!['wave:5'] = {
    kind: 'wave',
    id: '5',
    title: 'Wave 5',
    state: 'running',
    fields: { tasks_total: 2, tasks_done: 1 },
  };
  state.subjects!['issue:970'] = {
    kind: 'issue',
    id: '970',
    title: 'follow-up under planned wave',
    state: 'open',
    fields: { backlog: true, wave: '5', epic: 'Z' },
  };

  const html = views(state).plan;

  // The wave summary: a label-only wave with 0 closed reads "Not started", not "Running".
  const wave3Summary = html
    .split('<div class="wave ')
    .find((part) => part.includes('<b>Wave 3</b>'))!;
  expect(wave3Summary).toMatch(/^not-started"/);
  expect(wave3Summary).toContain('<span>Not started</span>');
  expect(wave3Summary).not.toContain('<span>Running</span>');
  expect(wave3Summary).toContain('<p class="counts">follow-ups 2 open</p>');

  // The Gantt: an undated row with the not-started class.
  const row3 = between(html, '<ol class="gantt-rows">', '</ol>')
    .split('<li class="gantt-row ')
    .find((part) => part.includes('<b>Wave 3</b>'))!;
  expect(row3).toMatch(/^not-started"/);
  expect(row3).toContain('No dates');
  expect(row3).not.toContain('class="tip span"');

  // By epic: single-epic cards (Wave 3 and CI v2) say the count once.
  const card = (title: string) =>
    html
      .split('<div class="sheet epics">')
      .find((part) => part.startsWith(`<h3>${title}</h3>`))!
      .split('</ul></div>')[0]!;

  const wave3Card = card('Wave 3');
  expect(wave3Card.match(/follow-ups 2 open/g)).toHaveLength(1);
  expect(wave3Card).toContain('<h3>Wave 3</h3><ul>');
  expect(wave3Card).toContain('class="meter not-started"');

  const ciCard = card('CI v2');
  expect(ciCard.match(/follow-ups 2 open, 1 done/g)).toHaveLength(1);
  expect(ciCard).toContain('<h3>CI v2</h3><ul>');

  // Single-epic card with a distinct wave-level plan keeps both lines.
  const wave5Card = card('Wave 5');
  expect(wave5Card).toContain(
    '<h3>Wave 5</h3><p class="counts">plan 1/2 · follow-ups 1 open</p><ul>',
  );
  expect(wave5Card).toContain('<p class="counts">follow-ups 1 open</p>');

  // Multi-epic cards (Wave 4 and Wave 2a) keep their wave-level counts line.
  expect(card('Wave 4')).toContain(
    '<h3>Wave 4</h3><p class="counts">follow-ups 1 open, 1 done</p><ul>',
  );
  expect(card('Wave 2a · Core and accounts')).toContain(
    '<h3>Wave 2a · Core and accounts</h3><p class="counts">plan 97/109 · follow-ups 3 open, 2 done</p><ul>',
  );
});

test('a label-only wave has a row without a bar', () => {
  const html = gantt(withFollowUps());
  const row = html
    .split('<li class="gantt-row ')
    .find((part) => part.includes('<b>CI v2'))!;
  expect(row).toContain('class="undated"');
  expect(row).toContain('No dates');
  expect(row).not.toContain('class="tip span"');
  expect(row).toContain('aria-label="CI v2: 1 of 3 done"');
});

test('a collector that skipped says how old its data is and why, not that it failed', () => {
  const html = views(variant('trouble')!.state).control;
  const note = between(html, '<p class="stale"', '</p>');
  expect(note).toContain(
    'GitHub data 24 min old (rate limit below 40%, skipped)',
  );
  expect(note).not.toContain('failed');
});

describe('a plan without dates', () => {
  test('draws no timeline it would have to invent', () => {
    const { state } = variant('collector')!;
    expect(gantt(state)).toBe('');
    const html = views(state, { log: [] }).plan;
    expect(html).toContain('No dates in the plan yet');
    expect(html).not.toContain('class="tip span"');
    expect(html).toContain('0/109');
  });

  test('keeps an undated wave’s row in a dated chart, without a bar', () => {
    const { state } = tonight();
    delete state.subjects!['wave:2b']!.fields!.target;
    const html = gantt(state);
    expect(html.match(/class="tip span[" ]/g)).toHaveLength(2);
    expect(html).toContain('No dates in the plan');
  });
});

test('labels staging’s deploy and its gate apart', () => {
  // No gate has run on the build staging runs.
  const quiet = prodCard(views(variant('collector')!.state).control);
  expect(quiet).toContain(
    'Staging <span class="mono">47196754</span></span><span class="muted">deployed',
  );
  expect(quiet).toContain(
    'Gate on <span class="mono">47196754</span></span><span class="muted">none yet</span>',
  );
  // A failed gate on that build is in the red pen.
  const { state } = variant('collector')!;
  state.subjects!['gate:46710179968'] = {
    kind: 'gate',
    id: '46710179968',
    title: 'Gate on 47196754',
    state: 'failed',
    since: '2026-12-01T10:41:00Z',
    sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
  };
  expect(prodCard(views(state).control)).toContain(
    '<span class="pen">failed</span>',
  );
});

test.each([
  ['passed', 'muted', 'hosted tests passed, not a release gate'],
  ['failed', 'pen', 'failed, not a release gate'],
])(
  'says a %s run that was dispatched without gate=true is no release gate',
  (state, ink, words) => {
    const { state: factory } = variant('collector')!;
    factory.subjects!['gate:47971686389'] = {
      kind: 'gate',
      id: '47971686389',
      title: 'Gate on 47196754',
      state,
      since: '2026-12-01T10:41:00Z',
      sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
      fields: { confirmed: false, ordinary: true },
    };
    const { control } = views(factory);
    expect(prodCard(control)).toContain(`<span class="${ink}">${words}</span>`);
    const run = ticket(control, 'gate:47971686389');
    expect(run).toContain('Staging run on <span class="mono">47196754</span>');
    expect(run).toContain('<p class="reason">not a release gate</p>');
    expect(run).not.toContain('Gate on');
  },
);

test('leaves out a dispatch that tested nothing', () => {
  const { state } = variant('collector')!;
  state.subjects!['gate:47971686389'] = {
    kind: 'gate',
    id: '47971686389',
    title: 'Gate on 47196754',
    state: 'skipped',
    since: '2026-12-01T10:41:00Z',
    sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
  };
  expect(prodCard(views(state).control)).toContain(
    'Gate on <span class="mono">47196754</span></span><span class="muted">none yet</span>',
  );
});

test('orders gate runs by when they finished, not by when they were recorded', () => {
  const { state } = variant('collector')!;
  const run = (
    id: string,
    finished: string,
    since: string,
    fields: Record<string, unknown>,
  ) => {
    state.subjects![`gate:${id}`] = {
      kind: 'gate',
      id,
      title: 'Gate on 47196754',
      state: 'passed',
      since,
      sha: '471967544eaf284eecc21cc6931f0f1d22da3294',
      fields: { ...fields, finished },
    };
  };
  // The ordinary run is the older one, and the ledger saw it later.
  run('2', '2026-12-01T10:30:00Z', '2026-12-01T10:20:00Z', {
    confirmed: true,
  });
  run('1', '2026-12-01T09:00:00Z', '2026-12-01T10:40:00Z', {
    confirmed: false,
    ordinary: true,
  });
  const card = prodCard(views(state).control);
  expect(card).toContain('<span class="muted">passed</span>');
  expect(card).not.toContain('not a release gate');
});

test('prints an ask’s question once when it is also its title', () => {
  const { state } = tonight();
  const ask = state.subjects!['ask:outlook-sign-in']!;
  ask.title = 'Which sign-in do we ship first?';
  ask.fields!.question = 'Which sign-in do we ship first?';
  const { inbox } = views(state);
  expect(inbox.split('Which sign-in do we ship first?')).toHaveLength(2);
  expect(inbox).toContain('<h3>Which sign-in do we ship first?</h3>');
});

test('badges a draft on the line, and says when G5 asked for changes', () => {
  const { state } = tonight();
  state.subjects!['pr:1381']!.fields = { draft: true, g5Verdict: 'CHANGES' };
  const card = ticket(views(state).control, 'pr:1381');
  expect(card).toContain('<span class="badge">draft</span>');
  expect(card).toContain('G5 asked for changes');
});

test('badges a PR ready for Mergify as ready, or queued once labelled', () => {
  const { state } = tonight();
  state.subjects!['pr:1381']!.state = 'draft';
  state.subjects!['pr:1381']!.fields = { draft: false, labels: [] };
  state.subjects!['pr:1398']!.fields = { draft: false, labels: ['queued'] };
  const { control } = views(state);
  expect(ticket(control, 'pr:1381')).toContain(
    '<span class="badge">ready</span>',
  );
  expect(ticket(control, 'pr:1381')).not.toContain('>draft<');
  expect(ticket(control, 'pr:1398')).toContain(
    '<span class="badge">queued</span>',
  );
});

test('shows the smoke run and the slots in one line each', () => {
  const { state } = tonight();
  state.subjects!['smoke:production'] = {
    kind: 'smoke',
    id: 'production',
    state: 'failed',
    fields: { at: '2026-12-01T10:13:50Z' },
  };
  const { control } = views(state);
  expect(prodCard(control)).toContain('<span class="pen">Smoke failed</span>');
  expect(control).toContain('Heavy slots: 1 of 1 in use');
});

test('gives every element a unique id', () => {
  for (const name of ['tonight', 'collector'] as const)
    for (const interactive of [false, true]) {
      const page = all(views(variant(name)!.state, { interactive }));
      const ids = [...page.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
      expect(ids.length).toBeGreaterThan(5);
      expect(new Set(ids).size, ids.join(' ')).toBe(ids.length);
    }
});

describe('what the live collector writes, on the page', () => {
  const live = () => variant('live')!.state;

  test('an incident shows once when its summary only repeats its title', () => {
    expect(
      repeats('CI host lost power again', 'CI host lost power again'),
    ).toBe(true);
    expect(
      repeats('CI host lost power.', 'CI host lost power again (issues 890)'),
    ).toBe(true);
    expect(
      repeats(
        'The Worker answered /email/* first, so every image 404ed.',
        'Email images and fonts did not load',
      ),
    ).toBe(false);
    const html = views(live()).activity;
    expect(html.match(/CI host lost power; journal ends/g)).toHaveLength(1);
    // A summary that says more still shows.
    expect(views(tonight().state).activity).toContain(
      'The Worker answered /email/* first',
    );
  });

  test('a blocked PR is listed once under Landing next, under Held, even with a landing time', () => {
    const next = between(
      views(tonight().state).control,
      'id="next"',
      '</section>',
    );
    expect(next.match(/data-key="pr:1397"/g)).toHaveLength(1);
    expect(next).toMatch(/<li class="row held" data-key="pr:1397">/);
    expect(next).toContain('Repeats wait for the remote queue');
  });

  test('a gate that never reached the gate says so', () => {
    const { control } = views(live());
    expect(control).toContain('<p class="reason">before the gate ran</p>');
    expect(prodCard(control)).toContain(
      '<span class="pen">failed before the gate ran</span>',
    );
  });

  test('names a train once: by its title up to the colon, with the number only when the title lacks it', () => {
    expect(
      trainLabel({ n: '244', title: 'Hand Train 244: #1428, #1430' }),
    ).toBe('Hand Train 244');
    expect(trainLabel({ n: '1', title: 'Train 1: 2a-E2-14, 2a-E2-01' })).toBe(
      'Train 1',
    );
    expect(trainLabel({ n: '231', title: 'UI batch 6' })).toBe(
      'Train 231 · UI batch 6',
    );
    const html = views(live()).control;
    expect(html).not.toContain('Train 225 · Train 225');
    expect(html).toContain('Train 225');
  });

  test('the Landed list shows the newest dozen trains of a busy day and counts the rest', () => {
    const state = tonight().state;
    for (let i = 0; i < 20; i++) {
      const landedAt = new Date(NOW - (i + 1) * 20 * 60_000).toISOString();
      state.subjects![`train:${300 + i}`] = {
        kind: 'train',
        id: String(300 + i),
        title: `Train ${300 + i}`,
        state: 'landed',
        since: landedAt,
        fields: { members: [300 + i], landed_at: landedAt },
      };
    }
    const model = buildModel(state, NOW);
    const html = views(state).control;
    const listed = html.match(/<li class="row landed"/g)?.length ?? 0;
    expect(model.landed.length).toBeGreaterThan(12);
    expect(listed).toBe(12);
    // A muted row under the list, not a heading row: that one has a rule below
    // it, which doubles the card's own edge.
    expect(html).toContain(
      `<li class="rest muted">+${model.landed.length - 12} more landed in the last day</li></ul>`,
    );
    // A quiet day lists everything and says nothing about more.
    expect(views(tonight().state).control).not.toContain('more landed');
  });

  test('a train with more members than fit keeps its count beside the last one shown', () => {
    // One flex item, so the count never wraps onto a line of its own.
    expect(views(tonight().state).control).toMatch(
      /<span class="last"><button type="button" class="member">#\d+<\/button><span class="chip">\+\d+<\/span><\/span><\/div>/,
    );
    const css = readFileSync(
      join(import.meta.dirname, '../ui/style.css'),
      'utf8',
    );
    expect(css).toMatch(
      /\n\.ticket \.members \.last \{[^}]*display:\s*inline-flex;/,
    );
  });

  test('Main lists four unreleased trains and counts the rest', () => {
    const html = views(live()).control;
    // Its head plus six waiting trains: 7, with the two not listed counted.
    expect(html).toMatch(/Main<small>7<\/small>/);
    expect(html).toContain('+2 more not in production');
    const main = between(html, '<li class="lane main">', '</ul></li>');
    expect(
      main.match(/<li class="ticket train" data-key="train:/g),
    ).toHaveLength(4);
  });

  test('the Plan draws a running wave from its start to now, and says what it knows of the rest', () => {
    const html = views(live()).plan;
    // Waves 2a and 2b are running: a bar each. Wave 0 is done and its finish isn't recorded.
    expect(html.match(/class="tip span[" ]/g)).toHaveLength(2);
    expect(html).toContain('Started Nov 24');
    expect(html).not.toContain('class="target"');
    // "Wave 2a: Core and accounts" splits like "Wave 2a · ...".
    expect(html).toContain(
      '<b>Wave 2a<span class="rest"> · Core and accounts</span></b>',
    );
  });
});

describe('merge queue landings and drafts beside trains', () => {
  const mixed = () => {
    const { state } = tonight();
    state.subjects!['train:pr-2001'] = {
      kind: 'train',
      id: 'pr-2001',
      state: 'landed',
      title: 'ci: keep the room open on reconnect (#2001)',
      sha: 'c'.repeat(40),
      since: '2026-12-01T10:40:00Z',
      fields: { members: [2001], landed_at: '2026-12-01T10:40:00Z' },
    };
    state.subjects!['train:q2110'] = {
      kind: 'train',
      id: 'q2110',
      state: 'red',
      title: 'merge queue: checking #2002',
      since: '2026-12-01T10:45:00Z',
      fields: { members_error: 'could not read its members: HTTP 502' },
    };
    return state;
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ');

  test('a queue landing reads as its pull request, never as a train number', () => {
    const page = all(views(mixed()));
    expect(text(page)).toContain('#2001 · ci: keep the room open on reconnect');
    expect(page).not.toContain('Train pr-2001');
    expect(page).not.toContain('(#2001)');
  });

  test('a queue draft is named as one, and unread members show as an error', () => {
    const state = mixed();
    const page = all(views(state));
    expect(text(page)).toContain('Queue #2110');
    expect(page).toMatch(
      /<span class="pen">\s*could not read its members: HTTP 502<\/span>/,
    );
    expect(page).not.toContain('Train q2110');
    expect(briefingText(state)).toContain('Queue #2110 is red.');
  });
});

test('escapes epic titles and label-only wave names that come from issues', () => {
  const state = withFollowUps();
  const bad = '<img src=x onerror=alert(1)>';
  for (const n of [901, 910, 911, 912])
    state.subjects![`issue:${n}`]!.fields!.epic_title = bad;
  state.subjects!['issue:913'] = {
    kind: 'issue',
    id: '913',
    title: 'issue 913',
    state: 'open',
    fields: {
      backlog: true,
      wave: 'x"><script>x</script>',
      epic: 'INF',
      epic_title: bad,
    },
  };
  const html = all(views(state));
  expect(html).not.toContain('<img src=x');
  expect(html).not.toContain('<script>x');
  expect(html).toContain(escText(bad));
});

describe('the production ticket of a build the ledger does not name', () => {
  test('shows the build production serves, and says the ledger lacks it', () => {
    const { state } = tonight();
    const served = '3912a0004dfba1b01adec1667947e8a6493c6a5d';
    state.subjects!['deploy:production'] = {
      kind: 'deploy',
      id: 'production',
      title: 'Production runs 3912a000 (no ledger line)',
      state: 'done',
      since: '2026-12-01T18:02:50Z',
      sha: served,
      fields: {
        env: 'production',
        build: served,
        finished: '2026-12-02T06:11:16Z',
      },
    };
    state.production = {
      deploy: 'deploy:production',
      sha: served,
      at: '2026-12-02T06:11:16Z',
    };
    const page = all(views(state));
    const current = /<li class="ticket deploy current"[^>]*>.*?<\/li>/s.exec(
      page,
    )?.[0];
    expect(current).toContain('3912a000');
    expect(current).toContain('Not in the ledger');
    expect(current).not.toContain('209388c6');
    // The ledger's own deploys keep their names.
    expect(page).toContain('Deploy 4j');
  });
});

describe('responsive layout fixes (Shop#1927)', () => {
  test('LandedMembers keeps up to 4 PRs inline and splits the rest for phone +N display', () => {
    const members = (list: number[]) => render(<LandedMembers list={list} />);
    expect(members([])).toBe('');
    expect(members([1, 2, 3, 4])).toBe('#1 #2 #3 #4');
    expect(members([1, 2, 3, 4, 5, 6, 7])).toBe(
      '#1 #2 #3 #4<span class="members-rest"> #5 #6 #7</span><span class="members-more"> +3</span>',
    );
    const landed = between(
      views(tonight().state).control,
      'id="landed"',
      '</section>',
    );
    expect(landed).toContain(
      '#1360 #1383 #1385 #1384<span class="members-rest"> #1393 #1396 #1361</span><span class="members-more"> +3</span>',
    );
    expect(landed).toContain('#1348 #1349 #1335 #1351');
    expect(landed).not.toContain('#1348 #1349 #1335 #1351<span');
  });

  test('style.css pins the phone +N swap, desktop ticket stacking and a full-row Main more line', () => {
    const css = readFileSync(
      join(import.meta.dirname, '../ui/style.css'),
      'utf8',
    );
    // The tickets are one column, so the "+N more" line takes the whole row.
    const tickets = /\n\.tickets \{([^}]*)\}/.exec(css)?.[1];
    expect(tickets).toMatch(/display:\s*grid;/);
    expect(tickets).not.toMatch(/grid-template-columns/);
    // A ticket stacks its parts: the title has a line of its own.
    expect(css).toMatch(/\n\.ticket \{[^}]*flex-direction:\s*column;/);
    expect(css).toMatch(/\n\.members-more \{[^}]*display:\s*none;/);
    expect(css).toMatch(
      /@media \(max-width: 700px\) \{[\s\S]*?\n {2}\.members-rest \{[^}]*display:\s*none;[\s\S]*?\n {2}\.members-more \{[^}]*display:\s*inline;/,
    );
  });
});

describe('answer on the card: local link, tailnet controls and Seattle answered time (issue 444)', () => {
  test('local view shows read-only options plus one Answer with your passkey link to configured tailnetOrigin, never on gated asks', () => {
    const { state } = tonight();
    state.subjects!['ask:prod-gate'] = {
      kind: 'ask',
      id: 'prod-gate',
      state: 'open',
      since: '2026-12-01T10:00:00Z',
      role: 'lead',
      fields: {
        for: 'owner',
        question:
          'Approve production cutover? ' +
          'Review the plan. '.repeat(12) +
          '\n\n- Check `status`',
        summary: 'Requires direct owner approval in the desk session.',
        answer_kind: 'choice',
        approval: 'billing',
        options: [
          { id: '1', label: 'Cut over now' },
          { id: '2', label: 'Wait' },
        ],
      },
    };
    state.asks_open = [...(state.asks_open ?? []), 'ask:prod-gate'];

    const local = (view: ViewOptions) => views(state, { view, log: [] }).inbox;
    const rendered = local({
      tailnetOrigin: 'https://mac.example.ts.net:8445',
    });
    const article = (html: string, slug: string) =>
      new RegExp(`<article[^>]*id="ask-${slug}"[\\s\\S]*?</article>`).exec(
        html,
      )?.[0];
    const localCard = article(rendered, 'dashboard-push');
    expect(localCard).toBeDefined();
    expect(localCard).toContain('class="options"');
    expect(localCard).not.toContain('<button');
    expect(localCard).not.toContain('<input');
    expect(localCard).not.toContain('ask-confirm');
    expect(localCard).toMatch(
      /<a class="button primary" href="https:\/\/mac\.example\.ts\.net:8445\/#ask-dashboard-push" rel="noopener noreferrer"><svg[^]*?<\/svg>Answer with your passkey<\/a>/,
    );

    // Multi-project mode keeps ?project=<id> in the deep link.
    expect(
      local({
        tailnetOrigin: 'https://mac.example.ts.net:8445',
        project: 'demo',
      }),
    ).toContain(
      'href="https://mac.example.ts.net:8445/?project=demo#ask-dashboard-push"',
    );

    // A tailnetOrigin that is not https is refused and gives no link.
    const unsafe = local({ tailnetOrigin: 'javascript:alert(1)' });
    expect(unsafe).not.toContain('Answer with your passkey');
    expect(unsafe).not.toContain('javascript:');

    // A gated ask never gets an Answer with your passkey link.
    const gatedCard = article(rendered, 'prod-gate');
    expect(gatedCard).toBeDefined();
    expect(gatedCard).toContain('Give your approval in the desk session.');
    expect(gatedCard).not.toContain('Answer with your passkey');
    expect(gatedCard).not.toContain('option-btn');
    // Nor any control on the tailnet page.
    const tailnetGated = article(
      views(state, { interactive: true, log: [] }).inbox,
      'prod-gate',
    );
    expect(tailnetGated).toMatch(
      /<h3>Approve production cutover\?.{0,80}…<\/h3>/,
    );
    expect(tailnetGated).toContain('<li>Check <code>status</code></li>');
    expect(tailnetGated).toContain('Dashboard answers are disabled');
    expect(tailnetGated).not.toMatch(/<button|<input/);
  });

  test('a legacy choice without options accepts a written answer on the tailnet', () => {
    const { state } = tonight();
    const ask = state.subjects!['ask:dashboard-push']!;
    delete ask.title;
    ask.fields = {
      for: 'owner',
      answer_kind: 'choice',
      options: [],
      question: 'OWNER: Proceed?\n\n- Run `check`\n- Wait <script>',
    };
    const card = askCard(
      views(state, { interactive: true }).inbox,
      'ask:dashboard-push',
    );
    expect(card).toContain('<h3>Proceed?</h3>');
    expect(card).toContain('class="ask-body"');
    expect(card).toContain('<li>Run <code>check</code></li>');
    expect(card).toContain('&lt;script&gt;');
    expect(card).toContain(
      'for="ask-other-dashboard-push">Your answer</label>',
    );
    expect(card).toContain('Review answer</button>');
    expect(card).not.toContain('Save draft');
    expect(card).not.toContain('option-btn');
    expect(askCard(views(state).inbox, 'ask:dashboard-push')).not.toMatch(
      /<input|<button/,
    );
  });

  test('a single legacy option signs separately and keeps a complete emoji in the heading', () => {
    const { state } = tonight();
    const ask = state.subjects!['ask:dashboard-push']!;
    delete ask.title;
    const prefix = 'a'.repeat(78) + '🌲';
    ask.fields = {
      for: 'owner',
      answer_kind: 'choice',
      options: [{ id: '1', label: 'Proceed' }],
      question: prefix + ' and more',
    };
    const html = views(state, { interactive: true }).inbox;
    const card = askCard(html, 'ask:dashboard-push');
    expect(card).toContain('<h3>' + prefix + '…</h3>');
    expect(card).toContain('option-btn');
    expect(card).toContain('Use other answer</button>');
    expect(card).not.toContain('Save draft');
    expect(html).not.toMatch(
      /class="draft-source"[^>]*><article[^>]*id="ask-dashboard-push"/,
    );
    expect(html.match(/id="ask-dashboard-push"/g)).toHaveLength(1);
  });

  test('tailnet view renders option buttons and the Other answer input', () => {
    const { state } = tonight();
    const html = views(state, { interactive: true, log: [] }).inbox;
    const card = /<article[^>]*id="ask-dashboard-push"[\s\S]*?<\/article>/.exec(
      html,
    )?.[0];
    expect(card).toBeDefined();
    expect(html).toMatch(
      /class="draft-source"[^>]*><article[^>]*id="ask-dashboard-push"/,
    );
    expect(card).toContain('class="ask-controls"');
    expect(card).toMatch(
      /<button type="button" class="option-btn"[^>]*>[^]*?Turn them on/,
    );
    expect(card).toContain(
      'for="ask-other-dashboard-push">Other answer</label>',
    );
    expect(card).toMatch(/<input type="text" id="ask-other-dashboard-push"/);
    expect(card).toContain('Use other answer</button>');
    expect(card).toContain(
      'for="ask-note-dashboard-push">Optional note</label>',
    );
    expect(card).toContain(
      'Answer here with your passkey or in the desk session.',
    );
    expect(card).toContain(
      'class="ask-status" role="status" aria-live="polite"',
    );
    expect(card).not.toContain('Answer with your passkey</a>');
    // The confirm step (the choice, "Confirm with passkey" and "Back") renders
    // only once an option is chosen, which is component state; the browser
    // check (`check-passkey.ts`) chooses an option and confirms.
    expect(card).not.toContain('ask-confirm');
  });

  test('answered ask row shows Other answer text and time in Seattle time regardless of clock timezone', () => {
    const { state } = tonight();
    state.subjects!['ask:custom-reply'] = {
      kind: 'ask',
      id: 'custom-reply',
      title: 'How should we split packages?',
      state: 'resolved',
      since: '2026-12-01T11:30:00Z',
      fields: {
        for: 'owner',
        question: 'How should we split packages?',
        answer_kind: 'choice',
        options: [
          { id: '1', label: 'Keep separate' },
          { id: '2', label: 'Merge now' },
        ],
        answer: 'other',
        answer_text: 'Keep separate until Wave 3 finishes',
        answered_by: 'owner:phone',
        answered_at: '2026-12-01T11:30:00Z',
        answered_via: 'passkey',
      },
    };
    const html = views(state, {
      log: [],
      clock: { now: NOW, timeZone: 'UTC' },
    }).inbox;
    const answeredRow =
      /<li class="row[^"]*" data-key="answered:ask:custom-reply"[\s\S]*?<\/li>/.exec(
        html,
      )?.[0];
    expect(answeredRow).toBeDefined();
    expect(answeredRow).toContain('Other: Keep separate until Wave 3 finishes');
    // 2026-12-01T11:30:00Z is Dec 1, 3:30 AM PST in Seattle even when clock is UTC.
    expect(answeredRow).toContain('Dec 1, 3:30 AM PST');
  });
});

test('Plan shows the critical path, widths, dependencies and PR history without waves', () => {
  const { state } = tonight();
  for (const [key, s] of Object.entries(state.subjects!))
    if (s.kind === 'wave') delete state.subjects![key];
  const graph = state.subjects!['issue:41']!.fields!.goal_plan as GoalGraph;
  const report = planShape(
    graph.steps.flat().map((task) => ({ ...task, acceptance: [], line: 1 })),
  );
  expect(report[0]).toContain(graph.critical.join(' -> '));
  graph.steps.forEach((step, index) =>
    expect(report[index + 1]).toContain('width ' + step.length + ','),
  );
  const html = views(state).plan;
  expect(html).toContain('Critical path · read-model → page → docs');
  expect(html).toContain('Step 2 · Width 2');
  expect(html.match(/class="goal-task critical"/g)).toHaveLength(3);
  expect(html).toContain('href="#plan/goal-41-read-model"');
  expect(html).toContain('PR #1390');
  expect(html).toContain('<summary>');
  const goal = state.subjects!['issue:41']!;
  goal.fields!.goal_plan = { error: 'cycle <bad>' };
  expect(views(state).plan).toContain(escText('cycle <bad>'));
  expect(views(state).plan).not.toContain('<bad>');
  goal.fields!.goal_plan = null;
  expect(views(state).plan).not.toContain('class="sheet goal"');
});

test('unknown task states cannot inject markup or inherit a mark', () => {
  const { state } = tonight();
  const graph = state.subjects!['issue:41']!.fields!.goal_plan as GoalGraph;
  const attack = '" onclick="show(1)"><em>bad</em>';
  Object.assign(graph.steps[0]![0]!, { state: attack });
  Object.assign(graph.steps[1]![0]!, { state: 'constructor' });
  const html = views(state).plan;
  expect(html).toContain('class="mark waiting"');
  expect(html).toContain(escText(attack));
  expect(html).not.toContain(attack);
  expect(html).not.toContain('mark constructor');
});

test('Plan ignores malformed folded graphs without losing the other views', () => {
  const { state } = tonight();
  const fields = state.subjects!['issue:41']!.fields!;
  const graph = fields.goal_plan as GoalGraph;
  const task = graph.steps[0]![0]!;
  for (const bad of [
    true,
    1,
    'bad',
    { error: [] },
    { ...graph, critical: null },
    { ...graph, steps: {} },
    { ...graph, steps: [null], critical: ['a'] },
    { ...graph, steps: [[null]], critical: ['a'] },
    { ...graph, steps: [[{ ...task, depends: 'bad' }]], critical: ['a'] },
  ]) {
    fields.goal_plan = bad;
    expect(views(state).plan).not.toContain('class="sheet goal"');
    expect(views(state).plan).toContain('gantt');
  }
});

test('the dashboard counts the same open owner items as the shell and gives each a route', () => {
  const { state } = tonight();
  const ask = state.subjects!['ask:dashboard-push']!;
  ask.fields!.recommend = 'no';
  const message = 'owner-msg-review';
  state.subjects!['ask:' + message] = {
    ...ask,
    id: message,
    title: 'Owner message',
  };
  state.asks_open!.push('ask:' + message);
  state.subjects!['issue:12'] = {
    kind: 'issue',
    id: '12',
    state: 'open',
    fields: {
      desk_handoff_for: 'owner',
      desk_handoff: 'Waiting for owner review',
    },
  };
  for (const kind of ['setup', 'signin']) {
    const id = 'inbox-' + kind;
    state.subjects!['ref:' + id] = {
      kind: 'ref',
      id,
      fields: {
        inbox: {
          kind,
          question: 'Review ' + kind,
          preview: ['Check ' + kind],
          blocks: ['tools'],
          command:
            kind === 'setup'
              ? 'crewmill setup --only tools'
              : 'provider login && crewmill doctor --fix',
        },
      },
    };
  }
  const local = views(state);
  expect(local.data.needs).toBe(ownerInbox(state).length);
  for (const slug of ['issue-12', 'ref-inbox-setup', 'ref-inbox-signin']) {
    expect(local.inbox.split(`id="ask-${slug}"`)).toHaveLength(2);
  }
  expect(local.data.asks).toHaveLength(4);
  expect(local.data.needs).toBe(7);
  expect(local.inbox).toContain('crewmill setup --only tools');
  const readOnly = render(<InboxView views={local.data} setup />);
  expect(readOnly).toContain('crewmill setup --only tools');
  expect(readOnly).not.toContain('href="/setup"');
  expect(readOnly).not.toContain('apply with your passkey');
  const { inbox, data } = views(state, { interactive: true });
  expect(render(<InboxView views={data} setup />)).toContain('href="/setup"');
  expect(inbox).toContain('crewmill setup --only tools');
  expect(inbox).toContain('Check setup');
  expect(inbox).toContain('provider login &amp;&amp; crewmill doctor --fix');
  expect(inbox).toContain('Please review and lift the hold on issue:12');
  expect(inbox).toContain('Owner message');
  expect(
    data.asks.find((a) => a.slug === message)?.options.map((o) => o.id),
  ).toEqual(['no', 'yes']);
  expect(ask.fields!.options).toEqual([
    { id: 'yes', label: 'Turn them on' },
    { id: 'no', label: 'Not now' },
  ]);
});

test.each(['text', 'choice'] as const)(
  'production %s asks without options offer a separate passkey answer',
  (answerKind) => {
    const { state } = tonight();
    const fields = state.subjects!['ask:dashboard-push']!.fields!;
    fields.approval = 'production';
    fields.answer_kind = answerKind;
    if (answerKind === 'choice') fields.options = [];
    else delete fields.options;
    delete fields.recommend;
    const card = askCard(
      views(state, { interactive: true }).inbox,
      'ask:dashboard-push',
    );
    expect(card).toContain('Production change');
    expect(card).toContain('Review answer');
    expect(card).not.toContain('Save draft');
    expect(card).not.toContain('option-btn');
  },
);

test.each(['secret', 'billing', 'data', 'standing-exception', 'unknown', ''])(
  '%s directs the owner to the lead without a passkey control',
  (approval) => {
    const { state } = tonight();
    state.subjects!['ask:dashboard-push']!.fields!.approval = approval;
    const card = askCard(
      views(state, { interactive: true }).inbox,
      'ask:dashboard-push',
    );
    expect(card).toContain('Give your approval in the desk session.');
    expect(card).not.toContain('<button');
  },
);
