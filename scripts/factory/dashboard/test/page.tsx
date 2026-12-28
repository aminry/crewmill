/**
 * Renders the app's views to markup for tests, as the shell shows them for one
 * snapshot, without a browser.
 */
import type { ComponentChildren } from 'preact';
import { renderToString } from 'preact-render-to-string';
import type { Snapshot, ViewOptions } from '../src/views.ts';
import { buildViews } from '../src/views.ts';
import type { Clock } from '../src/format.ts';
import type { Model } from '../src/model.ts';
import type { LoggedEvent } from '../src/types.ts';
import type { TruthReport } from '../src/truth.ts';
import type { Boot, ViewData } from '../ui/data.ts';
import type { ChatView } from '../src/chat-view.ts';
import { ActivityView } from '../ui/activity.tsx';
import { App } from '../ui/app.tsx';
import { ChatLog } from '../ui/chat.tsx';
import { ControlView } from '../ui/control.tsx';
import { InboxView } from '../ui/inbox.tsx';
import { ClockContext } from '../ui/parts.tsx';
import { PlanView } from '../ui/plan.tsx';
import { SetupBody } from '../ui/setup.tsx';
import type { SetupPayload } from '../ui/setup-data.ts';

/** The view data the server sends for one snapshot. */
export function viewDataOf(
  snapshot: Snapshot,
  model: Model | null,
  events: LoggedEvent[],
  clock: Clock,
  truth?: TruthReport | null,
  options: ViewOptions & { interactive?: boolean } = {},
): ViewData {
  const { interactive = false, ...rest } = options;
  return {
    ...buildViews(snapshot, model, events, clock, truth ?? undefined, rest),
    version: 1,
    interactive,
  };
}

/** Each view's markup, rendered with the page clock at `clock`. */
export function renderViewsHtml(views: ViewData, clock: Clock) {
  const open = () => {};
  const html = (node: ComponentChildren) =>
    renderToString(
      <ClockContext.Provider value={clock}>{node}</ClockContext.Provider>,
    );
  return {
    inbox: html(<InboxView views={views} />),
    control: html(<ControlView views={views} open={open} />),
    plan: html(<PlanView views={views} />),
    activity: html(<ActivityView views={views} open={open} />),
  };
}

/** Markup's text, tags removed and entities decoded, spaces collapsed. */
export function textOf(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The boot block of a served page: its config and first views. */
export function bootOf(page: string): Boot {
  const found =
    /<script type="application\/json" id="boot">(.*?)<\/script>/s.exec(page);
  if (!found) throw new Error('the page has no boot block');
  return JSON.parse(found[1]!) as Boot;
}

/** The Inbox a served page shows on load, rendered from its boot block. */
export function inboxOf(page: string): string {
  const { views } = bootOf(page);
  return renderViewsHtml(views, { now: views.now, timeZone: views.timeZone })
    .inbox;
}

/** A chat view's markup, as the chat panel renders what `/api/chat` answers. */
export function chatHtml(
  answer: object,
  clock: Clock,
  repository?: string,
): string {
  const view = answer as ChatView;
  return renderToString(
    <ClockContext.Provider value={clock}>
      <ChatLog view={view} repository={repository} />
    </ClockContext.Provider>,
  );
}

/**
 * The whole app a served page (or its boot block) starts, rendered at
 * `address` (a path with an optional hash), as the browser paints it first.
 */
export function appOf(page: string | Boot, address = '/'): string {
  const url = new URL(address, 'https://dashboard.example');
  const saved = {
    location: globalThis.location,
    localStorage: globalThis.localStorage,
  };
  Object.assign(globalThis, {
    location: { pathname: url.pathname, hash: url.hash, search: url.search },
    localStorage: { getItem: () => null, setItem: () => {} },
    matchMedia: () => ({ matches: false }),
  });
  try {
    return renderToString(
      <App boot={typeof page === 'string' ? bootOf(page) : page} />,
    );
  } finally {
    Object.assign(globalThis, saved);
  }
}

/** The setup view's markup for what `/api/setup` answers. */
export function setupHtml(payload: SetupPayload, interactive = false): string {
  return renderToString(
    <ClockContext.Provider
      value={{ now: payload.view.now, timeZone: 'America/Los_Angeles' }}
    >
      <SetupBody payload={payload} interactive={interactive} />
    </ClockContext.Provider>,
  );
}
