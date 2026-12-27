import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { planShape } from '../../goal/goal.ts';
import type { GoalGraph } from '../../goal/graph.ts';
import { buildModel } from '../src/model.ts';
import {
  VIEWS,
  briefing,
  esc,
  gantt,
  landedMembers,
  repeats,
  renderEvent,
  trainLabel,
  renderPage,
  renderViews,
} from '../src/render.ts';
import type { Clock } from '../src/format.ts';
import type { FactoryState, LoggedEvent } from '../src/types.ts';
import { NOW, events, tonight } from './fixtures/tonight.ts';
import { variant } from './fixtures/variants.ts';

import { withFollowUps } from './fixtures/follow-ups.ts';

test('marks overdue owner asks in the brief', () => {
  const { state } = tonight();
  state.subjects!['ask:outlook-sign-in']!.since = new Date(
    NOW - 25 * 60 * 60_000,
  ).toISOString();
  const html = views(state).brief;
  const card = html.slice(
    html.indexOf('data-key="ask:outlook-sign-in"'),
    html.indexOf('</article>', html.indexOf('data-key="ask:outlook-sign-in"')),
  );
  expect(card).toMatch(
    /<div class="who">[^]*?<strong class="pen">Overdue<\/strong>/,
  );
});

const clock: Clock = { now: NOW, timeZone: 'America/Los_Angeles' };
const logged = (list = events): LoggedEvent[] =>
  list.map((event, i) => ({ at: i * 100, next: i * 100 + 100, event }));

function views(
  state: FactoryState,
  truth?: import('../src/render.ts').TruthReport,
) {
  return renderViews(
    { status: 'ok', state },
    buildModel(state, NOW),
    logged(),
    clock,
    truth,
  );
}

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
  const html = views(state, { at: new Date(NOW).toISOString(), findings: [] });
  expect(html.brief).toContain('Checked against GitHub <time');
  expect(html.landing).not.toContain('not in production');
  expect(html.brief).not.toContain('id="prod"');
  expect(html.brief).not.toContain('Production runs');
  expect(html.landing).not.toMatch(/class="station (production|staging)\b/);
  expect(html.landing).toContain('class="station main has"');
  expect(html.landing).toContain('--stations:5');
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
  expect(views(state).brief).toContain('<div class="muted">train 228</div>');
  delete fields.trains;
  expect(views(state).brief).not.toContain('<div class="muted"></div>');
});

describe('the briefing', () => {
  test('says what needs the owner, what lands next and what runs', () => {
    const { state } = tonight();
    const text = briefing(buildModel(state, NOW), clock).replace(
      /<[^>]+>/g,
      '',
    );
    expect(text).toBe(
      '3 things need you. Train 232 lands about 3:10 AM. Production runs 209388c6, 13/13 smoke.',
    );
  });

  test('marks a red train and a failed smoke with the red pen', () => {
    const fixture = variant('trouble')!;
    const html = briefing(buildModel(fixture.state, NOW), clock);
    expect(html).toContain('<span class="pen">Train 232 is red.</span>');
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
      return views(state);
    };
    const classless = { failure_class: undefined };
    const named = red({ ...classless, failed_jobs: 'Unit_tests,Browser_(x)' });
    expect(named.landing).toContain('Failed: Unit tests, Browser (x)</p>');
    expect(named.brief).toContain(
      'Failed: Unit tests, Browser (x) · fix #1390</span>',
    );
    expect(red(classless).landing).toContain('<p class="reason">Failed</p>');
    // A class the RM set wins.
    expect(
      red({ failed_jobs: 'Unit_tests', failure_class: 'Class 18' }).landing,
    ).toContain('<p class="reason">Class 18</p>');
  });

  test('on an alpha night, says nothing needs the owner', () => {
    const fixture = variant('alpha')!;
    const text = briefing(buildModel(fixture.state, NOW), clock).replace(
      /<[^>]+>/g,
      '',
    );
    expect(text).toBe(
      'Nothing needs you. No train is running. Production runs 209388c6, 13/13 smoke.',
    );
  });
});

describe('Needs you, read-only in phase 1', () => {
  test('offers no control to answer with', () => {
    const rendered = views(tonight().state);
    const page = renderPage(rendered, 'v', 1);
    // No form anywhere, and no button in any view: nothing answers an ask.
    expect(page).not.toMatch(/<form|<input|<select|<textarea|method=/i);
    for (const { id } of VIEWS)
      expect(rendered[id], id).not.toMatch(/<button|<form|<input/i);
    // The page's one button is the phone-alerts toggle in the top bar.
    expect(
      [...page.matchAll(/<button\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]),
    ).toEqual(['alerts']);
    expect(page.match(/<button\b/g)).toHaveLength(1);
  });

  test('shows a gated ask with the way to answer it and no options', () => {
    const html = views(tonight().state).brief;
    const card = html.slice(
      html.indexOf('data-key="ask:staging-reset"'),
      html.indexOf('</article>', html.indexOf('data-key="ask:staging-reset"')),
    );
    expect(card).toContain('Standing-approval exception.');
    expect(card).toContain('Give your approval in the desk session');
    expect(card).not.toContain('class="options"');
  });

  test('lists a routine ask’s options, marks the recommended one, and says how to answer', () => {
    const html = views(tonight().state).brief;
    expect(html).toContain('Waiting on you');
    const card = html.slice(
      html.indexOf('data-key="ask:dashboard-push"'),
      html.indexOf('</article>', html.indexOf('data-key="ask:dashboard-push"')),
    );
    expect(card).toContain('No summary recorded.');
    expect(card).toContain(
      tonight().state.subjects!['ask:dashboard-push']!.fields!.question,
    );
    expect(card).toContain(
      '<li class="option recommended"><div class="option-body"><div class="option-head"><span class="option-label">Turn them on</span><span class="rec">Recommended</span></div></div></li><li class="option"><div class="option-body"><div class="option-head"><span class="option-label">Not now</span></div></div></li>',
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
    const rendered = renderViews(
      { status: 'ok', state },
      buildModel(state, NOW),
      logged(),
      utcClock,
    );
    const start = rendered.brief.indexOf('data-key="ask:packages-cut"');
    const card = rendered.brief.slice(
      start,
      rendered.brief.indexOf('</article>', start),
    );
    expect(card).not.toContain('No summary recorded.');
    expect(card).toContain('split the shared packages before the release cut');
    expect(card).toContain('<h4>Trade-offs</h4>');
    expect(card).toContain(
      '<a href="https://github.com/acme/shop/issues/3621" target="_blank" rel="noopener noreferrer">issue #3621</a>',
    );
    expect(card).not.toContain('https://evil.example/x');
    expect(card).not.toContain('<script>alert(1)</script>');
    expect(card).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(card).toContain(
      '<p class="option-why">Unblocks both pending PRs with low migration risk.</p>',
    );
    expect(card).toContain(
      '<a class="ask-link" href="https://github.com/acme/shop/issues/3621" target="_blank" rel="noopener noreferrer">Issue #3621</a>',
    );
    expect(card).toContain(
      '<a class="ask-link" href="https://github.com/acme/shop/issues/3621#issuecomment-7869187002" target="_blank" rel="noopener noreferrer">Comment</a>',
    );
    expect(card).toContain(
      '<a class="ask-link" href="https://github.com/acme/shop/pull/3640" target="_blank" rel="noopener noreferrer">PR #3640</a>',
    );
    expect(card).toContain('Asked by lead');
    expect(card).toContain('Dec 1, 2:50 AM PST');

    // Verify exact required section order: summary -> body -> options -> links -> who.
    const idxSummary = card.indexOf('class="ask-summary"');
    const idxBody = card.indexOf('class="ask-body"');
    const idxOptions = card.indexOf('class="options"');
    const idxLinks = card.indexOf('class="ask-links"');
    const idxWho = card.indexOf('class="who"');
    expect(idxSummary).toBeGreaterThan(0);
    expect(idxBody).toBeGreaterThan(idxSummary);
    expect(idxOptions).toBeGreaterThan(idxBody);
    expect(idxLinks).toBeGreaterThan(idxOptions);
    expect(idxWho).toBeGreaterThan(idxLinks);

    // Passkey view also renders the recommended option with its one-line reason.
    const tailnet = renderViews(
      { status: 'ok', state },
      buildModel(state, NOW),
      logged(),
      utcClock,
      undefined,
      { passkey: true },
    );
    const tailnetStart = tailnet.brief.indexOf('data-key="ask:packages-cut"');
    const tailnetCard = tailnet.brief.slice(
      tailnetStart,
      tailnet.brief.indexOf('</article>', tailnetStart),
    );
    expect(tailnetCard).toContain(
      '<span class="option-why">Unblocks both pending PRs with low migration risk.</span>',
    );

    // Summer timestamp renders in Seattle daylight time (PDT).
    state.subjects!['ask:packages-cut']!.since = '2026-07-01T16:30:00Z';
    const summer = renderViews(
      { status: 'ok', state },
      buildModel(state, Date.parse('2026-07-01T17:00:00Z')),
      logged(),
      { now: Date.parse('2026-07-01T17:00:00Z'), timeZone: 'UTC' },
    );
    expect(summer.brief).toContain('Jul 1, 9:30 AM PDT');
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
    const html = views(state).brief;
    const start = html.indexOf('data-key="ask:bare-legacy"');
    const card = html.slice(start, html.indexOf('</article>', start));
    expect(card).toContain(
      '<p class="ask-summary no-summary">No summary recorded.</p>',
    );
    expect(card).not.toContain('class="ask-body"');
    expect(card).not.toContain('class="ask-links"');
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
    expect(views(state).brief).toContain('Relayed by the desk (unverified)');
    ask.fields!.answered_by = 'owner:iphone';
    ask.fields!.answered_via = 'passkey';
    expect(views(state).brief).not.toContain(
      'Relayed by the desk (unverified)',
    );
  });

  test('never shows an ask meant for the lead', () => {
    expect(views(tonight().state).brief).not.toContain(
      'Which train goes first?',
    );
  });
});

test('escapes every string from the state', () => {
  const { state } = tonight();
  state.subjects!['pr:1381']!.title = '<img src=x onerror=alert(1)>';
  state.subjects!['ask:outlook-sign-in']!.fields!.question =
    '"><script>x</script>';
  const all = Object.values(views(state)).join('');
  expect(all).not.toContain('<img src=x');
  expect(all).not.toContain('<script>x');
  expect(all).toContain(esc('<img src=x onerror=alert(1)>'));
});

test('gives no element an id that a section link would jump to', () => {
  const html = Object.values(views(tonight().state)).join('');
  for (const { id } of VIEWS) expect(html).not.toContain(`id="${id}"`);
});

describe('the Operating settings card (issue 276)', () => {
  test('wraps its content in the padded settings sheet', () => {
    const html = views(variant('trouble')!.state).brief;
    const start = html.indexOf('id="operating-settings"');
    expect(start).toBeGreaterThan(-1);
    const card = html.slice(start, html.indexOf('</section>', start));
    expect(card).toMatch(
      /<div class="sheet settings"><p>Hold builder starts to two sessions [^<]*until main is green again <span class="muted by">· lead:lead<\/span><\/p><details><summary>Settings after change<\/summary><pre>\{\n {2}&quot;maxBuilderSessions&quot;: 2,[^<]*<\/pre><\/details><\/div>/,
    );
  });

  test('escapes the reason, the operator and the settings', () => {
    const { state } = variant('trouble')!;
    const fields = state.subjects!['ref:operating-settings']!.fields!;
    fields.reason = '<b>why</b>';
    fields.operator = 'lead:<i>';
    fields.new = { note: '</pre>' };
    const html = views(state).brief;
    expect(html).toContain(
      '<p>&lt;b&gt;why&lt;/b&gt; <span class="muted by">· lead:&lt;i&gt;</span></p>',
    );
    expect(html).toContain('&quot;note&quot;: &quot;&lt;/pre&gt;&quot;');
    expect(html).not.toContain('<b>why</b>');
  });

  test('dashboard.css insets and sizes it like the other side cards', () => {
    const css = readFileSync(
      join(import.meta.dirname, '../public/dashboard.css'),
      'utf8',
    );
    const rule = (selector: string) =>
      css.match(
        new RegExp(`\\n${selector.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`),
      )?.[1] ?? '';
    // The same inset and body size as The plan's sheet.
    expect(rule('.waves')).toMatch(/padding:\s*16px 18px;/);
    expect(rule('.settings')).toMatch(/padding:\s*16px 18px;/);
    expect(rule('.settings')).toMatch(/font-size:\s*13\.5px;/);
    expect(rule('.settings details')).toMatch(/color:\s*var\(--muted\);/);
    expect(rule('.settings pre')).toMatch(/white-space:\s*pre-wrap;/);
    // On a phone it narrows with the other side cards.
    expect(css).toMatch(
      /@media \(max-width: 720px\) \{[\s\S]*?\.waves,\s*\.settings,[^{]*\{\s*padding-inline:\s*14px;/,
    );
  });
});

test('every view renders for every variant', () => {
  for (const name of ['tonight', 'alpha', 'trouble'] as const) {
    const out = views(variant(name)!.state);
    for (const { id } of VIEWS) expect(out[id].length).toBeGreaterThan(100);
  }
});

test('says so when there is no data yet, or it cannot be read', () => {
  const empty = renderViews({ status: 'empty' }, null, [], clock);
  expect(empty.brief).toContain('No data yet.');
  expect(empty.needs).toBe(0);
  const broken = renderViews(
    { status: 'error', message: 'state.json isn’t valid JSON' },
    null,
    [],
    clock,
  );
  expect(broken.brief).toContain('state.json isn’t valid JSON');
});

describe('the Log', () => {
  test('leaves collector heartbeats out', () => {
    const heartbeat = logged().find((item) => item.event.op === 'collect')!;
    expect(renderEvent(heartbeat, tonight().state, clock)).toBe('');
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
    const html = renderEvent(withdrawn, state, clock);
    expect(html).toContain('Withdrawn: Check the new sign-in email in Outlook');
    expect(html).toContain('<p>the owner decided against it &lt;b&gt;</p>');
    expect(html).toContain('<small>lead</small>');
    expect(html).not.toContain('Answered');
  });

  test('highlights a new ask for the owner', () => {
    const { state } = tonight();
    const ask = logged().find(
      (item) => item.event.subject === 'ask:dashboard-push',
    )!;
    expect(renderEvent(ask, state, clock)).toContain(
      'New ask for you: <span class="hl">Turn on phone alerts for new asks?</span>',
    );
  });

  test('writes a blocked PR’s state in the red pen, with its note and author', () => {
    const blocked = logged().find((item) => item.event.subject === 'pr:1397')!;
    const html = renderEvent(blocked, tonight().state, clock);
    expect(html).toContain('<span class="state pen">blocked</span>');
    expect(html).toContain('<p>Repeats wait for the remote queue</p>');
    expect(html).toContain('<small>design</small>');
  });

  test('lists events newest first', () => {
    const html = views(tonight().state).log;
    expect(html.indexOf('CI shard 3 of 4 passed')).toBeLessThan(
      html.indexOf('UI batch 6'),
    );
  });
});

test('the Gantt draws a lane per wave, its target and the now line', () => {
  const model = buildModel(tonight().state, NOW);
  const html = gantt(model.waves, clock);
  expect(html.match(/<li class="lane /g)).toHaveLength(3);
  expect(html.match(/class="target"/g)).toHaveLength(3);
  expect(html).toContain(
    'aria-label="Wave 2a · Core and accounts: 97 of 109 tasks done, target Dec 3"',
  );
  // Every position stays on the chart.
  for (const [, value] of html.matchAll(/left:(-?[\d.]+)%/g))
    expect(Number(value)).toBeGreaterThanOrEqual(0);
  for (const [, value] of html.matchAll(/left:(-?[\d.]+)%/g))
    expect(Number(value)).toBeLessThanOrEqual(100);
});

test('the Plan and the Brief split each wave and epic into plan and follow-ups', () => {
  const html = views(withFollowUps());
  for (const view of [html.brief, html.plan]) {
    expect(view).toContain('plan 97/109 · follow-ups 3 open, 2 done');
    expect(view).toContain('follow-ups 2 open, 1 done');
    expect(view).toContain('CI v2');
  }
  expect(html.plan).toContain('plan 30/36 · follow-ups 2 open, 1 done');
  expect(html.plan).toContain('<b>INF</b> CI v2 - faster, cheaper CI');
  expect(html.plan).toContain('>99/114<');
  // Closed-only follow-ups explain why Other 1/1 has zero open (#2536).
  const other = html.plan
    .split('<li class="epic">')
    .find((part) => part.includes('<b>Other</b>'))!;
  expect(other.split('</li>')[0]).toContain(
    '<p class="counts">follow-ups 0 open, 1 done</p>',
  );
  // Open-only follow-ups omit ", 0 done".
  const ops = html.plan
    .split('<li class="epic">')
    .find((part) => part.includes('<b>OPS</b>'))!;
  expect(ops.split('</li>')[0]).toContain(
    '<p class="counts">plan 4/6 · follow-ups 1 open</p>',
  );
  // A wave and an epic with no follow-up say nothing about them.
  const e1 = html.plan
    .split('<li class="epic">')
    .find((part) => part.includes('<b>E1</b>'))!;
  expect(e1.split('</li>')[0]).not.toContain('class="counts"');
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

  const html = views(state);

  // Brief: label-only wave with 0 closed reads "Not started", not "Running".
  const wave3Brief = html.brief
    .split('<div class="wave ')
    .find((part) => part.includes('<b>Wave 3</b>'))!;
  expect(wave3Brief).toMatch(/^not-started"/);
  expect(wave3Brief).toContain('<span>Not started</span>');
  expect(wave3Brief).not.toContain('<span>Running</span>');
  expect(wave3Brief).toContain('<p class="counts">follow-ups 2 open</p>');

  // Plan Gantt: undated lane with not-started class.
  const lane3 = html.plan
    .split('<li class="lane ')
    .find((part) => part.includes('<b>Wave 3</b>'))!;
  expect(lane3).toMatch(/^not-started"/);
  expect(lane3).toContain('No dates');
  expect(lane3).not.toContain('class="span"');

  // Plan By epic: single-epic cards (Wave 3 and CI v2) say the count once.
  const card = (title: string) =>
    html.plan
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
  const wave4Card = card('Wave 4');
  expect(wave4Card).toContain(
    '<h3>Wave 4</h3><p class="counts">follow-ups 1 open, 1 done</p><ul>',
  );
  const wave2aCard = card('Wave 2a · Core and accounts');
  expect(wave2aCard).toContain(
    '<h3>Wave 2a · Core and accounts</h3><p class="counts">plan 97/109 · follow-ups 3 open, 2 done</p><ul>',
  );
});

test('a label-only wave has a lane without a bar', () => {
  const html = gantt(buildModel(withFollowUps(), NOW).waves, clock);
  const lane = html
    .split('<li class="lane ')
    .find((part) => part.includes('<b>CI v2'))!;
  expect(lane).toContain('class="undated"');
  expect(lane).toContain('No dates');
  expect(lane).not.toContain('class="span"');
  expect(lane).toContain('aria-label="CI v2: 1 of 3 done"');
});

test('a collector that skipped says how old its data is and why, not that it failed', () => {
  const html = views(variant('trouble')!.state).landing;
  expect(html).toContain(
    'GitHub data 24 min old (rate limit below 40%, skipped)',
  );
  expect(html).not.toContain('failed');
});

describe('a plan without dates', () => {
  test('draws no timeline it would have to invent', () => {
    const model = buildModel(variant('collector')!.state, NOW);
    expect(gantt(model.waves, clock)).toBe('');
    const html = renderViews(
      { status: 'ok', state: variant('collector')!.state },
      model,
      [],
      clock,
    ).plan;
    expect(html).toContain('No dates in the plan yet');
    expect(html).not.toContain('class="span"');
    expect(html).toContain('0/109');
  });

  test('keeps an undated wave’s row in a dated chart, without a bar', () => {
    const { state } = tonight();
    delete state.subjects!['wave:2b']!.fields!.target;
    const html = gantt(buildModel(state, NOW).waves, clock);
    expect(html.match(/class="span"/g)).toHaveLength(2);
    expect(html).toContain('No dates in the plan');
  });
});

test('labels staging’s deploy and its gate apart', () => {
  // No gate has run on the build staging runs.
  const quiet = views(variant('collector')!.state).brief;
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
  expect(views(state).brief).toContain('<span class="pen">failed</span>');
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
    const out = views(factory);
    expect(out.brief).toContain(`<span class="${ink}">${words}</span>`);
    expect(out.landing).toContain(
      'Staging run on <span class="mono">47196754</span>',
    );
    expect(out.landing).toContain('<p class="reason">not a release gate</p>');
    expect(out.landing).not.toContain('Gate on <span class="mono">47196754');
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
  expect(views(state).brief).toContain(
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
  const out = views(state);
  expect(out.brief).toContain('<span class="muted">passed</span>');
  expect(out.brief).not.toContain('not a release gate');
});

test('prints an ask’s question once when it is also its title', () => {
  const { state } = tonight();
  const ask = state.subjects!['ask:outlook-sign-in']!;
  ask.title = 'Which sign-in do we ship first?';
  ask.fields!.question = 'Which sign-in do we ship first?';
  const { brief } = views(state);
  expect(brief.split('Which sign-in do we ship first?')).toHaveLength(2);
  expect(brief).toContain(
    '<h3><span class="hl">Which sign-in do we ship first?</span></h3>',
  );
});

test('badges a draft on the rail, and says when G5 asked for changes', () => {
  const { state } = tonight();
  state.subjects!['pr:1381']!.fields = { draft: true, g5Verdict: 'CHANGES' };
  const html = views(state).landing;
  const ticket = html.slice(
    html.indexOf('data-key="pr:1381"'),
    html.indexOf('</li>', html.indexOf('data-key="pr:1381"')),
  );
  expect(ticket).toContain('<span class="badge">draft</span>');
  expect(ticket).toContain('G5 asked for changes');
});

test('badges a PR ready for Mergify as ready, or queued once labelled', () => {
  const { state } = tonight();
  state.subjects!['pr:1381']!.state = 'draft';
  state.subjects!['pr:1381']!.fields = { draft: false, labels: [] };
  state.subjects!['pr:1398']!.fields = { draft: false, labels: ['queued'] };
  const html = views(state).landing;
  const ticket = (n: number) => {
    const at = html.indexOf(`data-key="pr:${n}"`);
    return html.slice(at, html.indexOf('</li>', at));
  };
  expect(ticket(1381)).toContain('<span class="badge">ready</span>');
  expect(ticket(1381)).not.toContain('>draft<');
  expect(ticket(1398)).toContain('<span class="badge">queued</span>');
});

test('shows the smoke run and the slots in one line each', () => {
  const { state } = tonight();
  state.subjects!['smoke:production'] = {
    kind: 'smoke',
    id: 'production',
    state: 'failed',
    fields: { at: '2026-12-01T10:13:50Z' },
  };
  const out = views(state);
  expect(out.brief).toContain('<span class="pen">Smoke failed</span>');
  expect(out.landing).toContain('Heavy slots: 1 of 1 in use');
});

test('gives every element a unique id', () => {
  for (const name of ['tonight', 'collector'] as const) {
    const page = renderPage(views(variant(name)!.state), 'v', 1);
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
    const html = views(live()).brief;
    expect(html.match(/CI host lost power; journal ends/g)).toHaveLength(1);
    // A summary that says more still shows.
    expect(views(tonight().state).brief).toContain(
      'The Worker answered /email/* first',
    );
  });

  test('a blocked PR is listed once on the Brief, under Held, even with a landing time', () => {
    const html = views(tonight().state).brief;
    expect(html.match(/data-key="pr:1397"/g)).toHaveLength(1);
    expect(html).toContain('Repeats wait for the remote queue');
  });

  test('a gate that never reached the gate says so', () => {
    const out = views(live());
    expect(out.landing).toContain('<p class="reason">before the gate ran</p>');
    expect(out.brief).toContain(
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
    const html = views(live()).landing;
    expect(html).not.toContain('Train 225 · Train 225');
    expect(html).toContain('Train 225');
  });

  test('the Landed tab lists the newest dozen trains of a busy day and counts the rest', () => {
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
    const html = views(state).landing;
    const listed = html.match(/<li class="row landed"/g)?.length ?? 0;
    expect(model.landed.length).toBeGreaterThan(12);
    expect(listed).toBe(12);
    // A muted row under the list, not a heading row: that one has a rule below
    // it, which doubles the card's own edge.
    expect(html).toContain(
      `<li class="rest muted">+${model.landed.length - 12} more landed in the last day</li></ul>`,
    );
    // A quiet day lists everything and says nothing about more.
    expect(views(tonight().state).landing).not.toContain('more landed');
  });

  test('a train with more members than fit keeps its count beside the last one shown', () => {
    // One flex item, so the count never wraps onto a line of its own.
    expect(views(tonight().state).landing).toMatch(
      /<span class="last"><span>#\d+<\/span><span class="chip">\+\d+<\/span><\/span><\/div>/,
    );
  });

  test('Main lists four unreleased trains and counts the rest', () => {
    const html = views(live()).landing;
    // Its head plus six waiting trains: 7, with the two not listed counted.
    expect(html).toMatch(/Main <small>7<\/small>/);
    expect(html).toContain('+2 more not in production');
    expect(
      html.match(/<li class="ticket train" data-key="train:/g),
    ).toHaveLength(4);
  });

  test('the Plan draws a running wave from its start to now, and says what it knows of the rest', () => {
    const html = views(live()).plan;
    // Waves 2a and 2b are running: a bar each. Wave 0 is done and its finish isn't recorded.
    expect(html.match(/class="span"/g)).toHaveLength(2);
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
    const page = Object.values(views(mixed())).join('');
    expect(text(page)).toContain('#2001 · ci: keep the room open on reconnect');
    expect(page).not.toContain('Train pr-2001');
    expect(page).not.toContain('(#2001)');
  });

  test('a queue draft is named as one, and unread members show as an error', () => {
    const state = mixed();
    const page = Object.values(views(state)).join('');
    expect(text(page)).toContain('Queue #2110');
    expect(page).toContain(
      '<span class="pen">could not read its members: HTTP 502</span>',
    );
    expect(page).not.toContain('Train q2110');
    expect(briefing(buildModel(state, NOW), clock)).toContain(
      'Queue #2110 is red.',
    );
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
  const all = Object.values(views(state)).join('');
  expect(all).not.toContain('<img src=x');
  expect(all).not.toContain('<script>x');
  expect(all).toContain(esc(bad));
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
    const rendered = views(state);
    const brief = Object.values(rendered).join('\n');
    const current = /<li class="ticket deploy current"[^>]*>.*?<\/li>/s.exec(
      brief,
    )?.[0];
    expect(current).toContain('3912a000');
    expect(current).toContain('Not in the ledger');
    expect(current).not.toContain('209388c6');
    // The ledger's own deploys keep their names.
    expect(brief).toContain('Deploy 4j');
  });
});

describe('responsive layout fixes (Shop#1927)', () => {
  test('landedMembers keeps up to 4 PRs inline and splits the rest for phone +N display', () => {
    expect(landedMembers([])).toBe('');
    expect(landedMembers([1, 2, 3, 4])).toBe('#1 #2 #3 #4');
    expect(landedMembers([1, 2, 3, 4, 5, 6, 7])).toBe(
      '#1 #2 #3 #4<span class="members-rest"> #5 #6 #7</span><span class="members-more"> +3</span>',
    );
    const out = views(tonight().state);
    for (const view of [out.brief, out.landing]) {
      expect(view).toContain(
        '#1360 #1383 #1385 #1384<span class="members-rest"> #1393 #1396 #1361</span><span class="members-more"> +3</span>',
      );
      expect(view).toContain('#1348 #1349 #1335 #1351');
      expect(view).not.toContain('#1348 #1349 #1335 #1351<span');
    }
  });

  test('dashboard.css pins phone +N swap, desktop ticket stacking and full-row Main more link', () => {
    const css = readFileSync(
      join(import.meta.dirname, '../public/dashboard.css'),
      'utf8',
    );
    expect(css).toMatch(/\.tickets > \.more \{[^}]*grid-column:\s*1 \/ -1;/);
    expect(css).toMatch(
      /@media \(min-width: 1180px\) \{[\s\S]*?\.ticket \.top \{[^}]*flex-direction:\s*column;/,
    );
    expect(css).toMatch(/\.row \.what \.members-more \{[^}]*display:\s*none;/);
    expect(css).toMatch(
      /@media \(max-width: 720px\) \{[\s\S]*?\.row \.what \.members-rest \{[^}]*display:\s*none;[\s\S]*?\.row \.what \.members-more \{[^}]*display:\s*inline;/,
    );
  });
});

describe('answer on the card: local link, 3-step tailnet confirm UI and Seattle answered time (issue 444)', () => {
  test('local view shows read-only options plus one Answer with your passkey link to configured tailnetOrigin, never on gated asks', () => {
    const { state } = tonight();
    state.subjects!['ask:prod-gate'] = {
      kind: 'ask',
      id: 'prod-gate',
      title: 'Approve production cutover?',
      state: 'open',
      since: '2026-12-01T10:00:00Z',
      role: 'lead',
      fields: {
        for: 'owner',
        question: 'Approve production cutover?',
        summary: 'Requires direct owner approval in the desk session.',
        answer_kind: 'choice',
        approval: 'production',
        options: [
          { id: '1', label: 'Cut over now' },
          { id: '2', label: 'Wait' },
        ],
      },
    };
    state.asks_open = [...(state.asks_open ?? []), 'ask:prod-gate'];

    const model = buildModel(state, NOW);
    const rendered = renderViews(
      { status: 'ok', state },
      model,
      [],
      clock,
      undefined,
      { tailnetOrigin: 'https://mac.example.ts.net:8445' },
    );
    const localCard =
      /<article[^>]*id="ask-dashboard-push"[\s\S]*?<\/article>/.exec(
        rendered.brief,
      )?.[0];
    expect(localCard).toBeDefined();
    expect(localCard).not.toContain('<button');
    expect(localCard).not.toContain('ask-confirm');
    expect(localCard).toContain(
      '<a class="ask-passkey-link" href="https://mac.example.ts.net:8445/#ask-dashboard-push" rel="noopener noreferrer">Answer with your passkey</a>',
    );

    // Multi-project mode preserves ?project=<id> in the deep link.
    const multi = renderViews(
      { status: 'ok', state },
      model,
      [],
      clock,
      undefined,
      { tailnetOrigin: 'https://mac.example.ts.net:8445', project: 'demo' },
    );
    expect(multi.brief).toContain(
      'href="https://mac.example.ts.net:8445/?project=demo#ask-dashboard-push"',
    );

    // Non-https tailnetOrigin is rejected and produces no link.
    const unsafe = renderViews(
      { status: 'ok', state },
      model,
      [],
      clock,
      undefined,
      { tailnetOrigin: 'javascript:alert(1)' },
    );
    expect(unsafe.brief).not.toContain('ask-passkey-link');
    expect(unsafe.brief).not.toContain('javascript:');

    // Gated ask never renders an Answer with your passkey link.
    const gatedCard = /<article[^>]*id="ask-prod-gate"[\s\S]*?<\/article>/.exec(
      rendered.brief,
    )?.[0];
    expect(gatedCard).toBeDefined();
    expect(gatedCard).toContain('Give your approval in the desk session.');
    expect(gatedCard).not.toContain('ask-passkey-link');
    expect(gatedCard).not.toContain('option-btn');
  });

  test('tailnet view renders option buttons, Other answer input, and hidden confirm step with Back and Confirm with passkey', () => {
    const { state } = tonight();
    const model = buildModel(state, NOW);
    const rendered = renderViews(
      { status: 'ok', state },
      model,
      [],
      clock,
      undefined,
      { passkey: true },
    );
    const card = /<article[^>]*id="ask-dashboard-push"[\s\S]*?<\/article>/.exec(
      rendered.brief,
    )?.[0];
    expect(card).toBeDefined();
    expect(card).toContain('class="ask-controls"');
    expect(card).toContain('class="option-btn"');
    expect(card).toContain(
      'for="ask-other-dashboard-push">Other answer</label>',
    );
    expect(card).toContain('class="ask-other-text"');
    expect(card).toContain('data-answer-other="true"');
    expect(card).toContain('<div class="ask-confirm" hidden>');
    expect(card).toContain('class="ask-confirm-choice"');
    expect(card).toContain(
      'class="ask-confirm-submit">Confirm with passkey</button>',
    );
    expect(card).toContain('class="ask-confirm-back">Back</button>');
    expect(card).not.toContain('ask-passkey-link');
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
    const model = buildModel(state, NOW);
    const rendered = renderViews({ status: 'ok', state }, model, [], {
      now: NOW,
      timeZone: 'UTC',
    });
    const answeredRow =
      /<li class="row answered" data-key="answered:ask:custom-reply"[\s\S]*?<\/li>/.exec(
        rendered.brief,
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
  expect(views(state).plan).toContain('cycle &lt;bad&gt;');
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
  expect(html).toContain(esc(attack));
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
