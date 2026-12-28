/**
 * The chat's conversation, as the project's chat process reads it
 * (`chat.ts`). The page (`ui/chat.tsx`) shows a session's turns
 * the way `crewmill chat` shows them in a terminal, newest last.
 *
 * Every text in a conversation is a model's, the owner's or another
 * session's, and may quote a pull request or an issue: the page shows it as
 * text, never as HTML or Markdown.
 */
import type { SessionEvent } from '../../runtime/standalone/session-feed.ts';
import type { GoalQuery } from './goals.ts';
import type { ApiResult } from './answers.ts';

/** How long a message the dashboard sends may be, in characters. */
export const CHAT_TEXT_LIMIT = 4000;
/** The largest chat request body the server reads: the text, escaped, and a passkey assertion. */
export const CHAT_BODY_LIMIT = 32 * 1024;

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
  /** The installation's agent runtime. */
  runtime: string;
  /** The roles with a session in the roster, by their command names. */
  roles: string[];
  /** The role shown, by its command name. */
  role: string;
  session?: ChatSession;
  /** What happened in the session, oldest first, the last `CHAT_EVENTS` of it. */
  events: (SessionEvent & { key?: string })[];
  eventIds?: string[];
  limit?: string;
  latest?: string;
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
  goals?(query: GoalQuery): Promise<ApiResult>;
  view(role: string, session?: string): Promise<ChatView>;
  issueChallenge(body: unknown): Promise<ApiResult>;
  submit(body: unknown): Promise<ApiResult>;
  recordRefusal(route: string, status: number, reason: string): void;
}
