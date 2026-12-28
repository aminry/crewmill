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
import { createContext } from 'preact';
import {
  useContext,
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
} from 'preact/hooks';
import { Fingerprint, Send } from './icons.ts';
import { clockTime, otherDay, shortDate } from '../src/format.ts';
import { validRepository, runUrl } from '../src/links.ts';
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

const Repository = createContext<string | undefined>(undefined);

// Build destinations from the selected repository, never a message's URL.
function references(text: string, repository?: string) {
  if (!repository || !validRepository(repository)) return text;
  const parts: preact.ComponentChildren[] = [];
  let start = 0;
  const pattern =
    /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull|actions\/runs)\/([1-9]\d*)|(?<![\w/#:.-])(issue|PR|pull request|(?:Actions )?run)[ :]+#?([1-9]\d*)/gi;
  for (const match of text.matchAll(pattern)) {
    const [label, repo, path, id, kind, number] = match;
    const end = match.index + label.length;
    if (repo && repo.toLowerCase() !== repository.toLowerCase()) continue;
    if (
      /^[\w/#?=-]/.test(text.slice(end)) ||
      !Number.isSafeInteger(Number(id ?? number))
    )
      continue;
    const section =
      path ??
      (kind!.toLowerCase() === 'issue'
        ? 'issues'
        : /run$/i.test(kind!)
          ? 'actions/runs'
          : 'pull');
    const href =
      section === 'actions/runs'
        ? runUrl(repository, id ?? number)?.url
        : 'https://github.com/' +
          repository +
          '/' +
          section +
          '/' +
          (id ?? number);
    if (!href) continue;
    parts.push(
      text.slice(start, match.index),
      <a href={href} target="_blank" rel="noopener noreferrer">
        {label}
      </a>,
    );
    start = end;
  }
  return start ? [...parts, text.slice(start)] : text;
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
      <p class="chat-text">
        {references(text.trimEnd(), useContext(Repository))}
      </p>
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
export function ChatLog({
  view,
  repository,
}: {
  view: ChatView;
  repository?: string;
}) {
  return (
    <Repository.Provider value={repository}>
      <Conversation view={view} />
    </Repository.Provider>
  );
}

function Conversation({ view }: { view: ChatView }) {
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
  const [read, setRead] = useState<{
    url: string;
    tick: number;
    data: ChatData;
  } | null>(null);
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
              before?.url === url &&
              before.tick === tick &&
              before.data.session?.id === body.session?.id &&
              before.data.version === body.version
                ? before
                : { url, tick, data: body },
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

export function Thread({
  data,
  error,
  repository,
  output = false,
}: {
  data: ChatData | null;
  error: string;
  repository?: string;
  output?: boolean;
}) {
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [jump, setJump] = useState(false);
  useLayoutEffect(() => {
    const el = log.current;
    if (!el || !data) return;
    if (following.current) el.scrollTop = el.scrollHeight;
    else setJump(true);
  }, [data]);

  return (
    <>
      <div
        class={output ? 'chat-log live-output' : 'chat-log'}
        ref={log}
        tabIndex={0}
        aria-label={output ? 'Session output' : 'Conversation'}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          if (following.current) setJump(false);
        }}
        aria-live="polite"
      >
        {data ? (
          <ChatLog view={data} repository={repository} />
        ) : (
          <p class="chat-empty">
            {error ||
              (output ? 'Loading output…' : 'Loading the conversation…')}
          </p>
        )}
        {data && error ? <p class="chat-empty wrong">{error}</p> : null}
      </div>
      {jump ? (
        <button
          onClick={() => {
            const el = log.current!;
            el.scrollTop = el.scrollHeight;
            el.focus({ preventScroll: true });
            following.current = true;
            setJump(false);
          }}
        >
          Jump to latest
        </button>
      ) : null}
    </>
  );
}

/**
 * The chat: the role picker, the conversation and the box to send a message,
 * which only the tailnet page has; this Mac's page names where to send from.
 */
export function Chat({
  repository,
  initialText = '',
  initialRole = 'lead',
  active,
  send,
  tailnetUrl,
}: {
  repository?: string;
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

  const [text, setText] = useState(initialText);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [recipient, setRecipient] = useState<string>();
  const session = data?.session?.id;
  const changed = Boolean(recipient && recipient !== session);
  const [uncertain, setUncertain] = useState(false);

  useEffect(() => setUncertain(false), [data]);

  useLayoutEffect(() => {
    if (session && !recipient) setRecipient(session);
  }, [session, recipient]);

  async function submit() {
    if (
      busy ||
      uncertain ||
      error ||
      !session ||
      changed ||
      data?.role !== role
    )
      return;
    if (!text.trim()) {
      setStatus('Write a message first.');
      return;
    }
    if (!passkeysSupported()) {
      setStatus('This browser does not support passkeys here.');
      return;
    }
    const to = role;
    setBusy(true);
    setStatus('Requesting passkey challenge...');
    let dispatched = false;
    try {
      const ch = await postJson<Challenge>(withProject('/api/chat/challenge'), {
        role: to,
        session,
        text,
      });
      if (!ch.ok) {
        if (ch.status === 409) reload();
        setStatus(ch.data.error || `Refused (${ch.status}).`);
        return;
      }
      setStatus('Confirm with your passkey...');
      const assertion = await requestAssertion(ch.data);
      setStatus('Sending...');
      dispatched = true;
      const res = await postJson<{ delivery?: string; error?: string }>(
        withProject('/api/chat/send'),
        {
          session,
          role: to,
          text,
          nonce: ch.data.nonce,
          assertion,
        },
      );
      if (!res.ok) {
        if (res.status === 502) setUncertain(true);
        if (res.status === 409 || res.status === 502) reload();
        setStatus(res.data.error || `Refused (${res.status}).`);
        return;
      }
      setText('');
      setStatus(
        res.data.delivery || 'Submitted. Check pending messages for delivery.',
      );
      reload();
    } catch (err) {
      if (dispatched) {
        setUncertain(true);
        setStatus(
          'Delivery uncertain. Check the conversation before retrying.',
        );
        reload();
        return;
      }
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
      <p class="chat-meta" role="status">
        {role} ·{' '}
        {error
          ? 'Disconnected · showing last read'
          : data?.session
            ? 'Connected'
            : 'Unavailable'}
        {data ? ' · ' + data.waiting.length + ' pending' : ''}
      </p>
      {!initialText &&
      (roles.length > 1 || (roles.length === 1 && roles[0] !== data?.role)) ? (
        <label class="chat-pick">
          <span>With</span>
          <select
            value={role}
            disabled={busy || Boolean(text)}
            onChange={(e) => {
              setRecipient(undefined);
              setStatus('');
              setRole(e.currentTarget.value);
            }}
          >
            {roles.map((name) => (
              <option value={name}>{name}</option>
            ))}
          </select>
        </label>
      ) : null}
      <Thread key={role} data={data} error={error} repository={repository} />
      {changed && session ? (
        <button
          disabled={busy}
          onClick={() => {
            setRecipient(session);
            setStatus('');
          }}
        >
          Review draft for new {role} session ({session.slice(0, 8)})
        </button>
      ) : null}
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
            <button
              type="submit"
              class="primary"
              disabled={
                busy ||
                changed ||
                Boolean(error) ||
                uncertain ||
                !session ||
                data.role !== role
              }
            >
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
