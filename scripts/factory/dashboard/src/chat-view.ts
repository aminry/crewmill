/**
 * The chat page's conversation, as the project's chat process reads it
 * (`chat.ts`), and its HTML. The page shows a standalone session's turns the
 * way `crewmill chat` shows them in a terminal, newest last.
 *
 * Every text in a conversation is a model's, the owner's or another
 * session's, and may quote a pull request or an issue: it is escaped and
 * shown as text, never as HTML or Markdown.
 */
import type { SessionEvent } from '../../runtime/standalone/session-feed.ts';
import type { ApiResult } from './answers.ts';
import { clockTime, otherDay, shortDate, type Clock } from './format.ts';
import { esc } from './render.ts';

/** How long a message the dashboard sends may be, in characters. */
export const CHAT_TEXT_LIMIT = 4000;
/** The largest chat request body the server reads: the text, escaped, and a passkey assertion. */
export const CHAT_BODY_LIMIT = 32 * 1024;
/** How much of a tool call's input the page shows. */
const TOOL_CHARS = 160;

/** A message in the session's inbox that no turn has taken yet. */
export interface WaitingMessage {
  text: string;
  at: string;
  own: boolean;
}

export interface ChatSession {
  id: string;
  provider: string;
  model?: string;
  status: string;
  /** The turn running now. */
  turn?: number;
}

export interface ChatView {
  /** The installation's agent runtime; the page holds the chat only on `standalone`. */
  runtime: string;
  /** The roles with a standalone session in the roster, by their command names. */
  roles: string[];
  /** The role shown, by its command name. */
  role: string;
  session?: ChatSession;
  /** What happened in the session, oldest first, the last `CHAT_EVENTS` of it. */
  events: SessionEvent[];
  /** Whether events before the first shown were left out. */
  earlier: boolean;
  waiting: WaitingMessage[];
  /** Why there is no conversation to show. */
  problem?: string;
  /** Changes whenever anything the page shows changes. */
  version: string;
}

/** What the project's chat process answers (`ProjectChat`, or `Chat` in tests). */
export interface ChatRoutes {
  /** The configured tailnet HTTPS origin; without one, nothing can be sent. */
  origin?: string;
  view(role: string): Promise<ChatView>;
  issueChallenge(body: unknown): Promise<ApiResult>;
  submit(body: unknown): Promise<ApiResult>;
  recordRefusal(route: string, status: number, reason: string): void;
}

const oneLine = (text: string, chars: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > chars ? `${flat.slice(0, chars - 1)}…` : flat;
};

/** A clock time in the owner's time zone, with the day when it is not today. */
const time = (iso: string, clock: Clock) =>
  `<time datetime="${esc(iso)}">${otherDay(iso, clock) ? `${esc(shortDate(iso, clock))}, ` : ''}${esc(clockTime(iso, clock))}</time>`;

const bubble = (
  kind: 'own' | 'in' | 'reply',
  who: string,
  text: string,
  extra = '',
) =>
  `<li class="chat-msg ${kind}"><p class="chat-who">${esc(who)}${extra}</p><p class="chat-text">${esc(text.trimEnd())}</p></li>`;

function eventHtml(event: SessionEvent, role: string, clock: Clock) {
  switch (event.kind) {
    case 'turn':
      return `<li class="chat-turn" data-key="turn-${event.n}"><span>Turn ${event.n}</span></li>`;
    case 'message':
      return event.own
        ? bubble('own', 'You', event.text, ` · ${time(event.at, clock)}`)
        : bubble('in', `To ${role}`, event.text, ` · ${time(event.at, clock)}`);
    case 'text':
      return bubble('reply', role, event.text);
    case 'tool':
      return `<li class="chat-tool">${esc(event.name)}${event.detail ? ` <span>${esc(oneLine(event.detail, TOOL_CHARS))}</span>` : ''}</li>`;
    case 'ended': {
      const cost = event.costUsd ? ` · $${event.costUsd.toFixed(2)}` : '';
      const error = event.error ? `: ${oneLine(event.error, TOOL_CHARS)}` : '';
      return `<li class="chat-ended${event.outcome === 'completed' ? '' : ' wrong'}">Turn ${event.n} ${esc(event.outcome)}${esc(error)}${cost} · ${time(event.at, clock)}</li>`;
    }
    case 'held':
      return `<li class="chat-state wrong">${esc(role)} is held: ${esc(event.why)}. No turn starts until it is resumed.</li>`;
    case 'failed':
      return `<li class="chat-state wrong">${esc(role)} failed: ${esc(event.why)}</li>`;
    case 'archived':
      return `<li class="chat-state">${esc(role)} is archived.</li>`;
  }
}

/** Why the page shows no conversation, as its one paragraph. */
const note = (text: string) => `<p class="chat-empty">${text}</p>`;

/** The conversation's HTML: what goes in the page's chat log. */
export function renderChatLog(view: ChatView, clock: Clock) {
  if (view.runtime !== 'standalone')
    return note(
      `This installation runs its sessions on ${esc(view.runtime === 'paseo' ? 'Paseo' : view.runtime)}, so the chat with the ${esc(view.role)} lives in the Paseo app.`,
    );
  if (view.problem) return note(esc(view.problem));
  const role = view.role;
  const items = view.events.map((event) => eventHtml(event, role, clock));
  if (view.earlier)
    items.unshift(
      '<li class="chat-state">Earlier turns are left out here; <code>crewmill chat</code> shows them all.</li>',
    );
  for (const message of view.waiting)
    items.push(
      bubble(
        message.own ? 'own' : 'in',
        message.own ? 'You' : `To ${role}`,
        message.text,
        ` · ${time(message.at, clock)} · not read yet`,
      ),
    );
  if (view.session?.turn)
    items.push(
      `<li class="chat-working">${esc(role)} is working on turn ${view.session.turn}…</li>`,
    );
  if (!items.length)
    return note(`Nothing has happened in this ${esc(role)} session yet.`);
  return `<ol class="chat-list">${items.join('')}</ol>`;
}

/**
 * The chat view's frame: the role picker, the log the page fills in, and the
 * box to send a message, which only the tailnet page with passkeys has. The
 * local page names where to send from.
 */
export function renderChatShell(options: {
  passkey: boolean;
  tailnetOrigin?: string;
  project?: string;
}) {
  const query =
    options.project === undefined
      ? ''
      : `?project=${encodeURIComponent(options.project)}`;
  const send = options.passkey
    ? `<form class="chat-form" id="chat-form" hidden>
<label class="chat-label" for="chat-text">Message</label>
<textarea id="chat-text" class="chat-input" rows="3" maxlength="${CHAT_TEXT_LIMIT}" autocomplete="off" placeholder="Write to the session"></textarea>
<div class="chat-actions"><p class="ask-status" id="chat-status" role="status" aria-live="polite"></p><button type="submit" class="option-btn" id="chat-send">Send with passkey</button></div>
</form>`
    : `<p class="chat-note">Sending a message needs your passkey, on ${options.tailnetOrigin ? `<a href="${esc(`${options.tailnetOrigin}/${query}#chat`)}">the tailnet page</a>` : 'the tailnet page'}.</p>`;
  return `<section class="block chat" aria-labelledby="chat-title"><header class="head"><h2 class="title" id="chat-title">Chat</h2><span class="aside"><label class="chat-pick" hidden><span>with</span> <select id="chat-role"></select></label></span></header>
<div class="chat-log" id="chat-log" aria-live="polite"><p class="chat-empty">Loading the conversation…</p></div>
${send}
</section>`;
}
