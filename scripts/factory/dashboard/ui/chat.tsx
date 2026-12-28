/**
 * The conversation with a standalone session's role, as `crewmill chat`
 * shows it in a terminal: the messages each turn took, the session's replies
 * and tool calls, how the last turn ended, and the messages still waiting in
 * its inbox, newest last. It is read again every 3 seconds while it is open.
 * Every text is shown as plain text.
 *
 * On the tailnet page a message is sent with the owner's passkey; the server
 * builds the challenge from the role, its session and the exact text.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { Fingerprint, Send } from './icons.ts';
import { clockTime, otherDay, shortDate } from '../src/format.ts';
import type { ChatView } from '../src/chat-view.ts';
import type { SessionEvent } from '../../runtime/standalone/session-feed.ts';
import {
  passkeyError,
  passkeysSupported,
  postJson,
  requestAssertion,
  withProject,
  type Challenge,
} from './api.ts';
import { useClock } from './parts.tsx';

/** How often an open conversation is read again. */
export const CHAT_POLL_MS = 3000;
/** How long a message the dashboard sends may be, in characters. */
const CHAT_TEXT_LIMIT = 4000;
/** How much of a tool call's input the page shows. */
const TOOL_CHARS = 160;

/** What `/api/chat` answers. */
export type ChatData = ChatView & { sendable: boolean };

const oneLine = (text: string, chars: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > chars ? `${flat.slice(0, chars - 1)}…` : flat;
};

/** A clock time in the owner's time zone, with the day when it is not today. */
function Time({ iso }: { iso: string }) {
  const clock = useClock();
  return (
    <time dateTime={iso}>
      {otherDay(iso, clock) ? `${shortDate(iso, clock)}, ` : ''}
      {clockTime(iso, clock)}
    </time>
  );
}

function Bubble({
  kind,
  who,
  text,
  at,
  extra,
}: {
  kind: 'own' | 'in' | 'reply';
  who: string;
  text: string;
  at?: string;
  extra?: string;
}) {
  return (
    <li class={`chat-msg ${kind}`}>
      <p class="chat-who">
        {who}
        {at ? (
          <>
            {' · '}
            <Time iso={at} />
          </>
        ) : null}
        {extra ?? ''}
      </p>
      <p class="chat-text">{text.trimEnd()}</p>
    </li>
  );
}

function Event({
  event,
  role,
  paseo,
}: {
  event: SessionEvent;
  role: string;
  paseo?: boolean;
}) {
  switch (event.kind) {
    case 'turn':
      return (
        <li class="chat-turn" data-key={`turn-${event.n}`}>
          <span>Turn {event.n}</span>
        </li>
      );
    case 'message':
      return event.own ? (
        <Bubble kind="own" who="You" text={event.text} at={event.at} />
      ) : (
        <Bubble kind="in" who={`To ${role}`} text={event.text} at={event.at} />
      );
    case 'text':
      return <Bubble kind="reply" who={role} text={event.text} />;
    case 'tool':
      return (
        <li class="chat-tool">
          {event.name}
          {event.detail ? (
            <span> {oneLine(event.detail, TOOL_CHARS)}</span>
          ) : null}
        </li>
      );
    case 'ended':
      return (
        <li
          class={`chat-ended${event.outcome === 'completed' ? '' : ' wrong'}`}
        >
          {paseo ? 'Latest turn' : 'Turn ' + event.n} {event.outcome}
          {event.error ? `: ${oneLine(event.error, TOOL_CHARS)}` : ''}
          {event.costUsd ? ` · $${event.costUsd.toFixed(2)}` : ''}
          {' · '}
          {event.at ? <Time iso={event.at} /> : null}
        </li>
      );
    case 'held':
      return (
        <li class="chat-state wrong">
          {role} is held: {event.why}. No turn starts until it is resumed.
        </li>
      );
    case 'failed':
      return (
        <li class="chat-state wrong">
          {role} failed: {event.why}
        </li>
      );
    case 'archived':
      return <li class="chat-state">{role} is archived.</li>;
  }
}

/** The conversation itself: what the log shows for one read. */
export function ChatLog({ view }: { view: ChatView }) {
  if (view.problem) return <p class="chat-empty">{view.problem}</p>;
  const role = view.role;
  const empty =
    !view.events.length &&
    !view.earlier &&
    !view.waiting.length &&
    !view.session?.turn;
  if (empty)
    return (
      <p class="chat-empty">Nothing has happened in this {role} session yet.</p>
    );
  return (
    <ol class="chat-list">
      {view.limit ? <li class="chat-state">{view.limit}</li> : null}
      {view.earlier && view.runtime === 'standalone' ? (
        <li class="chat-state">
          Earlier turns are left out here; <code>crewmill chat</code> shows them
          all.
        </li>
      ) : null}
      {view.events.map((event, index) => (
        <Event
          key={event.key ?? view.eventIds?.[index]}
          event={event}
          role={role}
          paseo={view.runtime === 'paseo'}
        />
      ))}
      {view.waiting.map((message) => (
        <Bubble
          kind={message.own ? 'own' : 'in'}
          who={message.own ? 'You' : `To ${role}`}
          text={message.text}
          at={message.at}
          extra={
            view.runtime === 'paseo'
              ? ' · awaiting confirmation'
              : ' · not read yet'
          }
        />
      ))}
      {view.runtime === 'paseo' && view.session?.status === 'running' ? (
        <li class="chat-working">{role} is working…</li>
      ) : null}
      {view.session?.turn ? (
        <li class="chat-working">
          {role} is working on turn {view.session.turn}…
        </li>
      ) : null}
    </ol>
  );
}

/**
 * Reads a role's conversation every few seconds while `active`. The data is
 * keyed by the request address, including the project and pinned session.
 * Changing any one of them immediately hides the previous read.
 */
export function useChat(
  role: string,
  active: boolean,
  target?: { project: string; session: string },
) {
  const url = target
    ? '/api/chat?' + new URLSearchParams({ role, ...target })
    : withProject('/api/chat?role=' + encodeURIComponent(role));
  const [read, setRead] = useState<{ url: string; data: ChatData } | null>(
    null,
  );
  const [error, setFailure] = useState<{ url: string; message: string }>();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const setError = (message: string) =>
      setFailure(message ? { url, message } : undefined);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      if (document.visibilityState === 'visible') {
        try {
          const response = await fetch(url, {
            cache: 'no-store',
            signal: controller.signal,
          });
          const body = (await response.json()) as ChatData & { error?: string };
          if (controller.signal.aborted) return;
          if (!response.ok)
            setError(body.error ?? 'The conversation could not be read.');
          else {
            setError('');
            setRead((before) =>
              before?.url === url && before.data.version === body.version
                ? before
                : { url, data: body },
            );
          }
        } catch {
          if (!controller.signal.aborted)
            setError('The conversation could not be read. Trying again.');
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(load, CHAT_POLL_MS);
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, active, tick]);
  return {
    data: read?.url === url ? read.data : null,
    error: error?.url === url ? error.message : '',
    reload: () => setTick((n) => n + 1),
  };
}

/**
 * The chat: the role picker, the conversation and the box to send a message,
 * which only the tailnet page has; this Mac's page names where to send from.
 */
export function Chat({
  initialText = '',
  initialRole = 'lead',
  active,
  send,
  tailnetUrl,
}: {
  initialText?: string;
  initialRole?: string;
  active: boolean;
  /** The page can send (the tailnet listener with a configured origin). */
  send: boolean;
  /** This Mac's page: the tailnet page's chat, to send from. */
  tailnetUrl?: string;
}) {
  const [role, setRole] = useState(initialRole);
  const { data, error, reload } = useChat(role, active);
  const log = useRef<HTMLDivElement>(null);
  const [text, setText] = useState(initialText);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const version = useRef('');

  // New lines keep the log at its end when it showed its end.
  useEffect(() => {
    const el = log.current;
    if (!el || !data || data.version === version.current) return;
    const atEnd =
      !version.current || el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    version.current = data.version;
    if (atEnd) el.scrollTop = el.scrollHeight;
  }, [data]);

  async function submit() {
    if (busy) return;
    if (!text.trim()) {
      setStatus('Write a message first.');
      return;
    }
    if (!passkeysSupported()) {
      setStatus('This browser does not support passkeys here.');
      return;
    }
    if (initialText && data?.role !== initialRole) {
      setStatus('The lead is unavailable.');
      return;
    }
    const to = data?.role ?? role;
    setBusy(true);
    setStatus('Requesting passkey challenge...');
    try {
      const ch = await postJson<Challenge>(withProject('/api/chat/challenge'), {
        role: to,
        session: data?.session?.id,
        text,
      });
      if (!ch.ok) {
        setStatus(ch.data.error || `Refused (${ch.status}).`);
        return;
      }
      setStatus('Confirm with your passkey...');
      const assertion = await requestAssertion(ch.data);
      setStatus('Sending...');
      const res = await postJson(withProject('/api/chat/send'), {
        role: to,
        text,
        nonce: ch.data.nonce,
        assertion,
      });
      if (!res.ok) {
        setStatus(res.data.error || `Refused (${res.status}).`);
        return;
      }
      setText('');
      setStatus(`Sent to the ${to}.`);
      reload();
    } catch (err) {
      setStatus(
        passkeyError(
          err,
          'Passkey confirmation was cancelled.',
          'Could not complete passkey confirmation.',
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  const roles = data?.roles ?? [];
  return (
    <div class="chat">
      {!initialText &&
      (roles.length > 1 || (roles.length === 1 && roles[0] !== data?.role)) ? (
        <label class="chat-pick">
          <span>With</span>
          <select
            value={data?.role ?? role}
            onChange={(e) => setRole(e.currentTarget.value)}
          >
            {roles.map((name) => (
              <option value={name}>{name}</option>
            ))}
          </select>
        </label>
      ) : null}
      <div class="chat-log" ref={log} aria-live="polite">
        {data ? (
          <ChatLog view={data} />
        ) : (
          <p class="chat-empty">{error || 'Loading the conversation…'}</p>
        )}
        {data && error ? <p class="chat-empty wrong">{error}</p> : null}
      </div>
      {send && data?.sendable ? (
        <form
          class="chat-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label class="sr-only" for="chat-text">
            Message
          </label>
          <textarea
            id="chat-text"
            rows={3}
            maxLength={CHAT_TEXT_LIMIT}
            autoComplete="off"
            placeholder={`Write to the ${data.role}`}
            value={text}
            disabled={busy}
            onInput={(e) => setText(e.currentTarget.value)}
            // Enter starts a new line, as in a message; Command or Control with Enter sends.
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
              e.preventDefault();
              void submit();
            }}
          />
          <div class="chat-actions">
            <p class="ask-status" role="status" aria-live="polite">
              {status}
            </p>
            <button type="submit" class="primary" disabled={busy}>
              <Fingerprint aria-hidden="true" />
              Send with passkey
              <Send aria-hidden="true" />
            </button>
          </div>
        </form>
      ) : !send ? (
        <p class="chat-note">
          Sending a message needs your passkey, on{' '}
          {tailnetUrl ? (
            <a href={tailnetUrl} rel="noopener noreferrer">
              the tailnet page
            </a>
          ) : (
            'the tailnet page'
          )}
          .
        </p>
      ) : null}
    </div>
  );
}
