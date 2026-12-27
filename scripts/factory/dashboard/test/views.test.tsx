/**
 * The views in the app's shell show everything the server-rendered views
 * showed. `fixtures/old-views-text.json` holds every text the earlier
 * renderer put on the page (Brief, Landing, Plan and Log) for each fixture
 * variant on both listeners, recorded from it before it was removed; each must
 * appear in the new views' markup for the same snapshot.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToString } from 'preact-render-to-string';
import { describe, expect, test } from 'vitest';
import { buildModel } from '../src/model.ts';
import { buildViews } from '../src/views.ts';
import type { TruthReport } from '../src/truth.ts';
import type { ViewData } from '../ui/data.ts';
import { AgentsView } from '../ui/agents.tsx';
import { ActivityView } from '../ui/activity.tsx';
import { ControlView } from '../ui/control.tsx';
import { InboxView } from '../ui/inbox.tsx';
import { ClockContext } from '../ui/parts.tsx';
import { PlanView } from '../ui/plan.tsx';
import { NOW } from './fixtures/tonight.ts';
import { variant, type Variant } from './fixtures/variants.ts';

const clock = { now: NOW, timeZone: 'America/Los_Angeles' };
const OLD: Record<string, string[]> = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/old-views-text.json'),
    'utf8',
  ),
);

/** The same truth report the old views were recorded with, for `tonight`. */
const truth = {
  at: new Date(NOW - 5 * 60_000).toISOString(),
  findings: [{ view: 'Brief', check: 'queue', shown: '3 PRs', truth: '4 PRs' }],
} as unknown as TruthReport;

export function viewData(
  name: Exclude<Variant, 'empty'>,
  interactive: boolean,
  report?: TruthReport,
): ViewData {
  const fixture = variant(name)!;
  const events = fixture.log
    .trim()
    .split('\n')
    .map((line, i) => ({
      at: i * 100,
      next: i * 100 + 100,
      event: JSON.parse(line),
    }));
  return {
    ...buildViews(
      { status: 'ok', state: fixture.state },
      buildModel(fixture.state, NOW),
      events,
      clock,
      report,
      interactive ? {} : { tailnetOrigin: 'https://mac.example.ts.net' },
    ),
    version: 1,
    interactive,
  };
}

/** Every view's markup for one snapshot. */
export function renderAll(views: ViewData) {
  const open = () => {};
  return renderToString(
    <ClockContext.Provider value={clock}>
      <InboxView views={views} />
      <ControlView views={views} open={open} />
      <PlanView views={views} />
      <ActivityView views={views} open={open} />
    </ClockContext.Provider>,
  );
}

const decode = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

/** The page's text, one string per text node. */
const texts = (html: string) =>
  html
    .split(/<[^>]*>/)
    .map((text) => decode(text).replace(/\s+/g, ' ').trim())
    .filter(Boolean);

/** A text without the separators around it, which a new layout may move. */
const core = (text: string) =>
  text.replace(/^[\s·.,:]+|[\s·.,:]+$/g, '').trim();

/**
 * Labels the new shell names differently, with where the same fact now is.
 * Nothing else may be missing.
 */
const RENAMED: Record<string, string> = {
  // The plan's own page: its title is "Plan" and its chart is "Waves".
  'The plan': 'Waves',
  // The Landed list keeps "last day" in its section's aside.
  'Landed in the last day': 'Landed',
};

/**
 * The confirm step of a passkey answer. The earlier page kept it in its
 * markup, hidden, until an option was chosen; the app renders it only then
 * (`check-passkey.ts` chooses an option and confirms in a browser).
 */
const CONFIRM_STEP = new Set([
  'Confirm your answer',
  'Confirm with passkey',
  'Back',
]);

describe('the shell shows everything the earlier views showed', () => {
  for (const [key, old] of Object.entries(OLD)) {
    test(key, () => {
      const [name, listener] = key.split(':') as [
        Exclude<Variant, 'empty'>,
        string,
      ];
      const html = renderAll(
        viewData(
          name,
          listener === 'tailnet',
          name === 'tonight' ? truth : undefined,
        ),
      );
      const page = texts(html).join(' ');
      const missing = old
        .map(core)
        .filter(Boolean)
        .filter((text) => !page.includes(text))
        .filter((text) => !(RENAMED[text] && page.includes(RENAMED[text]!)))
        .filter((text) => !(listener === 'tailnet' && CONFIRM_STEP.has(text)));
      expect(missing).toEqual([]);
    });
  }
});

test('Agents keeps concurrent sessions distinct with their own tasks and costs', () => {
  const state = variant('tonight')!.state;
  const session = {
    id: '12345678-1111-4222-8333-444444444444',
    status: 'running',
    provider: 'antigravity',
    model: 'gemini-pro',
    createdAt: new Date(NOW - 5 * 60000).toISOString(),
    task: '#42',
    cost: 0.25,
  };
  state.subjects!['agent:lead'] = {
    kind: 'agent',
    id: 'lead',
    fields: { host_slots: [{ name: 'runner-a', free: 2, maxTurns: 3 }] },
  };
  state.subjects!['agent:platform'] = {
    kind: 'agent',
    id: 'platform',
    fields: {
      session_details: [
        { ...session, host: 'runner-a' },
        {
          ...session,
          id: 'aaaaaaaa-1111-4222-8333-444444444444',
          status: 'closed',
          task: null,
          cost: null,
        },
      ],
    },
  };
  const views = {
    ...buildViews({ status: 'ok', state }, buildModel(state, NOW), [], clock),
    version: 1,
    interactive: false,
  };
  expect(views.agents).toMatchObject([
    {
      id: session.id,
      host: 'runner-a',
      role: 'platform',
      task: '#42',
      account: 'antigravity-gemini',
    },
    { status: 'closed', task: null, cost: null },
  ]);
  const html = renderToString(
    <ClockContext.Provider value={clock}>
      <AgentsView
        views={{
          ...views,
          projects: [
            { id: 'one', needs: 0, agents: views.agents },
            { id: 'two', needs: 0, agents: views.agents?.slice(0, 1) },
            { id: 'offline', needs: 0, status: 'error' },
          ],
        }}
      />
    </ClockContext.Provider>,
  );
  for (const text of [
    '3 of 3 sessions',
    'runner-a · 2/3 slots free',
    'local',
    'offline has no readable snapshot.',
    'one',
    'two',
    'Project',
    'Role',
    'Provider',
    'State',
    'running',
    'closed',
    '5 min',
    '$0.25',
    'Cost unavailable',
    '#42',
    'antigravity-gemini',
  ])
    expect(html).toContain(text);
});
