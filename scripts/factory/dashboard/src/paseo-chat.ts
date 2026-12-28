/** Paseo's timeline is a window, not a replayable standalone turn store. */
import { createHash } from 'node:crypto';
import type { Runner } from '../../runner.ts';
import { createPaseoRuntime } from '../../runtime/paseo.ts';
import type { RuntimeSession } from '../../runtime/runtime.ts';
import type { ChatView, WaitingMessage } from './chat-view.ts';

interface Sent extends WaitingMessage {
  after: string;
  key: string;
}

/** Only project the visible fields. Never forward raw tool calls, reasoning or diagnostics. */
export function displayText(text: string) {
  return text
    .replace(
      /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g,
      '[hidden]',
    )
    .replace(
      /\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[A-Za-z0-9_-]{10,}/g,
      '[hidden]',
    )
    .slice(0, 8000)
    .replace(
      /(bearer\s+|[\w-]{0,64}(?:token|secret|password|api[_-]?key)["']?\s*[:=]\s*)("[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|[^\s]+)/gi,
      '$1[hidden]',
    );
}

export function chatVersion(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class PaseoChat {
  readonly run: Runner;
  private readonly sent = new Map<string, Sent[]>();

  constructor(run: Runner) {
    this.run = (cmd, args) => run(cmd, args, { timeoutMs: 5000 });
  }

  seats(team: string) {
    return createPaseoRuntime(this.run).list({ label: 'team=' + team });
  }

  forgetExcept(ids: Set<string>) {
    for (const id of this.sent.keys()) if (!ids.has(id)) this.sent.delete(id);
  }

  remember(id: string, text: string, after: string, at: string, key: string) {
    const messages = this.sent.get(id) ?? [];
    messages.push({ text, after, at, key, own: true });
    this.sent.set(id, messages.slice(-50));
  }

  read(session: RuntimeSession, limit: number) {
    const { id, status } = session;
    const logs = createPaseoRuntime(this.run).logs(id, limit + 1, {
      filter: 'text',
    });
    const { items }: { items: Record<string, unknown>[] } = JSON.parse(
      logs.raw,
    );
    if (logs.sessionId !== id || !Array.isArray(items) || !items.length)
      throw new Error('No history');
    const events: ChatView['events'] = [];
    const waiting: WaitingMessage[] = [];
    const seen = new Set<string>();
    let latest = '';
    let turn = 0;
    const sent = this.sent.get(id) ?? [];
    const delivered = new Set<string>();
    for (const item of items.slice(-limit)) {
      if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
      const { type, text, messageId } = item;
      const at =
        typeof item.timestamp === 'string' &&
        Number.isFinite(Date.parse(item.timestamp))
          ? new Date(item.timestamp).toISOString()
          : '';
      if (type === 'pending_message' || type === 'queued_message') {
        waiting.push({ text: displayText(text), at, own: false });
        continue;
      }
      if (typeof messageId !== 'string' || !messageId || seen.has(messageId))
        continue;
      if (type !== 'user_message' && type !== 'assistant_message') continue;
      seen.add(messageId);
      const key = chatVersion([id, messageId]);
      if (type === 'user_message') {
        const own = sent.find(
          (m) => m.after === latest && m.text === text && !delivered.has(m.key),
        );
        if (own) delivered.add(own.key);
        events.push({
          kind: 'message',
          text: displayText(text),
          own: Boolean(own),
          at,
          key,
        });
      } else {
        latest = key;
        turn++;
        events.push({ kind: 'text', text: displayText(text), key });
      }
    }
    if (!events.length) throw new Error('Unsupported history');
    // Some CLI releases omit user messages. Keep accepted dashboard messages
    // separate until a later reply is visible, even across repeated polls.
    for (const message of sent) {
      if (delivered.has(message.key)) continue;
      if (message.after === latest || !latest) {
        const queued = waiting.find(
          (m) => !m.own && m.text === displayText(message.text),
        );
        if (queued) queued.own = true;
        else
          waiting.push({
            text: displayText(message.text),
            at: message.at,
            own: true,
          });
        continue;
      }
      const before = events.findIndex((event) => event.key === message.after);
      if (before < 0) continue;
      let index = before + 1;
      while (events[index]?.kind === 'message') index++;
      events.splice(index, 0, {
        kind: 'message',
        text: displayText(message.text),
        at: message.at,
        own: true,
        key: message.key,
      });
    }
    if (turn && (status === 'idle' || status === 'error')) {
      events.push({
        kind: 'ended',
        n: turn,
        outcome: status === 'idle' ? 'completed' : 'failed',
        at:
          typeof session.updatedAt === 'string' &&
          Number.isFinite(Date.parse(session.updatedAt))
            ? new Date(session.updatedAt).toISOString()
            : '',
        costUsd: 0,
        key: latest + '-end',
      });
    }
    return {
      session: {
        id,
        provider:
          typeof session.provider === 'string'
            ? displayText(session.provider)
            : 'Paseo',
        status,
      },
      events: events.slice(-limit),
      waiting: waiting.slice(-limit),
      earlier: items.length > limit || events.length > limit,
      latest,
    };
  }
}
