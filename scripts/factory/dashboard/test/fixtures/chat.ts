// A conversation with the lead for the browser check and the render tests:
// turns, the owner's messages and others', the lead's replies with long lines
// and code, tool calls, a failed turn, and a message no turn has taken yet.
import type { SessionEvent } from '../../../runtime/standalone/session-feed.ts';
import type { ChatRoutes, ChatView } from '../../src/chat-view.ts';
import { NOW } from './tonight.ts';

const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const EVENTS: SessionEvent[] = [
  { kind: 'turn', n: 41 },
  {
    kind: 'message',
    own: false,
    at: at(95),
    text: 'WATCH: main is red: Factory CI result failed on 4f1c2a9 (lint).',
  },
  {
    kind: 'tool',
    name: 'Bash',
    detail: 'gh run view 51899237209 --log-failed',
  },
  {
    kind: 'text',
    text: 'Main went red on a formatting slip in the landing that went in at 9:12. I asked the builder who landed it to push the fix; it is one file.',
  },
  {
    kind: 'ended',
    n: 41,
    outcome: 'completed',
    at: at(90),
    costUsd: 0.42,
  },
  { kind: 'turn', n: 42 },
  {
    kind: 'message',
    own: true,
    at: at(31),
    text: 'What is left for tonight?\nAnd is the queue moving again?',
  },
  { kind: 'tool', name: 'Bash', detail: 'crewmill status' },
  {
    kind: 'tool',
    name: 'Read',
    detail: '.superpowers/program/handover/lead-handover-notes.md',
  },
  {
    kind: 'text',
    text: 'Three things are left tonight:\n\n1. #1404 (checkout retries) is approved and green; it is in the queue now.\n2. #1397 waits for its second review.\n3. The staging gate for build 2026.12.01-3 runs at 11:30.\n\nThe queue is moving: two landings since 10:00, each in about 14 minutes. A very long unbroken token, to be sure it wraps: https://github.com/acme/shop/pull/1404/checks?check_run_id=51899237209&tab=summary-of-the-whole-run',
  },
  {
    kind: 'ended',
    n: 42,
    outcome: 'failed',
    at: at(28),
    costUsd: 0.18,
    error: 'You have hit your weekly limit · resets Dec 3, 9am',
  },
];

export const CHAT_VIEW: ChatView = {
  runtime: 'standalone',
  roles: ['lead', 'platform', 'g5'],
  role: 'lead',
  session: {
    id: '7a1d1f8e-3c55-4b9a-9d3f-1a2b3c4d5e6f',
    provider: 'claude',
    model: 'claude-opus-5-5',
    status: 'running',
    turn: 43,
  },
  events: EVENTS,
  earlier: true,
  waiting: [
    {
      own: true,
      at: at(2),
      text: 'Hold the staging gate until #1397 lands, please.',
    },
  ],
  version: 'fixture',
};

/** The fixture conversation as the dashboard's chat routes; it sends nothing. */
export const fixtureChat = (): ChatRoutes => ({
  view: async () => CHAT_VIEW,
  issueChallenge: async () => ({ status: 403, body: { error: 'fixture' } }),
  submit: async () => ({ status: 403, body: { error: 'fixture' } }),
  recordRefusal: () => undefined,
});
