/**
 * The Inbox: the one-sentence briefing, what waits for the owner with its
 * options and the lead's recommendation, and what was answered in the last
 * day. On the tailnet page an ask is answered here with the owner's passkey.
 */
import { useState } from 'preact/hooks';
import { ArrowUpRight, Check, Fingerprint } from './icons.ts';
import { longDate, seattleTime } from '../src/format.ts';
import type { AnsweredAskView, Model } from '../src/model.ts';
import { trainName } from '../../train-name.ts';
import {
  passkeyError,
  passkeysSupported,
  postJson,
  refreshViews,
  requestAssertion,
  withProject,
  type Challenge,
} from './api.ts';
import type { AskCard, TruthNote, ViewData } from './data.ts';
import {
  At,
  Ago,
  Mark,
  PageHead,
  RichText,
  Section,
  Until,
  sha8,
  useClock,
} from './parts.tsx';

/** The one-sentence briefing. */
export function Briefing({ model, needs }: { model: Model; needs: number }) {
  const red = model.openTrains.find((train) => train.state === 'red');
  const next = model.openTrains.find((train) => train.state !== 'red');
  const due = model.queue.find((pr) => pr.eta);
  const prod = model.production;
  return (
    <p class="briefing">
      {needs ? (
        <span class="hl">
          {needs === 1 ? '1 thing needs you.' : `${needs} things need you.`}
        </span>
      ) : (
        'Nothing needs you.'
      )}{' '}
      {red ? <span class="pen">{trainName(red.n)} is red. </span> : null}
      {next ? (
        next.eta ? (
          <>
            {trainName(next.n)} lands about <At iso={next.eta} />.{' '}
          </>
        ) : (
          `${trainName(next.n)} is in CI. `
        )
      ) : !red ? (
        due ? (
          <>
            The next train is due about <At iso={due.eta} />.{' '}
          </>
        ) : (
          'No train is running. '
        )
      ) : null}
      {prod ? (
        prod.smokeOk === false ? (
          <>
            Production runs <span class="mono">{sha8(prod.sha)}</span>,{' '}
            <span class="pen">smoke {prod.smoke}</span>.
          </>
        ) : (
          <>
            Production runs <span class="mono">{sha8(prod.sha)}</span>
            {prod.smoke ? `, ${prod.smoke} smoke` : ''}.
          </>
        )
      ) : null}
    </p>
  );
}

export function Truth({ note }: { note: TruthNote | null }) {
  if (!note) return null;
  const body = (
    <>
      {note.paragraphs.map((parts) => (
        <p>
          <RichText parts={parts} />
        </p>
      ))}
      {note.items ? (
        <ul>
          {note.items.map((item) => (
            <li>{item}</li>
          ))}
        </ul>
      ) : null}
      {(note.after ?? []).map((parts) => (
        <p>
          <RichText parts={parts} />
        </p>
      ))}
    </>
  );
  if (note.tone === 'wrong')
    return (
      <div class="truth" role="note">
        <Mark kind="wrong" />
        <div>{body}</div>
      </div>
    );
  return (
    <div class={note.tone === 'ok' ? 'truth-ok' : 'truth-plain'}>{body}</div>
  );
}

type Pending = { answer: string; label: string; text?: string };

/** One ask, with its answer controls on the tailnet page. */
export function AskCardView({
  ask,
  interactive,
}: {
  ask: AskCard;
  interactive: boolean;
}) {
  const [note, setNote] = useState('');
  const [text, setText] = useState('');
  const [other, setOther] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const live = interactive && !ask.gated;

  function review(next: Pending) {
    setPending(next);
    setStatus('');
  }

  function choose(choice: Pending) {
    if (note.trim()) review(choice);
    else void submit(choice);
  }

  async function submit(pending: Pending) {
    if (!pending.answer.trim()) {
      setStatus('Enter an answer first.');
      return;
    }
    if (!passkeysSupported()) {
      setStatus('This browser does not support passkeys here.');
      return;
    }
    setBusy(true);
    setStatus('Requesting passkey challenge...');
    const payload = {
      ask: ask.slug,
      answer: pending.answer,
      ...(pending.text !== undefined ? { answer_text: pending.text } : {}),
      note,
    };
    try {
      const ch = await postJson<Challenge>(
        withProject('/api/ask/challenge'),
        payload,
      );
      if (!ch.ok) {
        setStatus(ch.data.error || `Refused (${ch.status}).`);
        return;
      }
      setStatus(`Confirm with your passkey: ${pending.label}`);
      const assertion = await requestAssertion(ch.data);
      setStatus('Verifying...');
      const res = await postJson(withProject('/api/ask/answer'), {
        ...payload,
        nonce: ch.data.nonce,
        assertion,
      });
      if (!res.ok) {
        setStatus(res.data.error || `Refused (${res.status}).`);
        return;
      }
      setStatus('Answered.');
      setPending(null);
      setNote('');
      setText('');
      setOther('');
      refreshViews();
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

  const options = ask.options.length ? (
    <ul class={`options${live ? ' live' : ''}`} aria-label="Options">
      {ask.options.map((option) => {
        const rec = option.id === ask.recommend;
        const body = (
          <>
            <span class="option-head">
              {live ? <Check aria-hidden="true" class="tick" /> : null}
              <span class="option-label">{option.label}</span>
              {rec ? <span class="rec">Recommended</span> : null}
            </span>
            {rec && ask.recommendWhy ? (
              <span class="option-why">{ask.recommendWhy}</span>
            ) : null}
          </>
        );
        return (
          <li class={`option${rec ? ' recommended' : ''}`} key={option.id}>
            {live && ask.answerKind === 'choice' ? (
              <button
                type="button"
                class="option-btn"
                data-option-id={option.id}
                disabled={busy}
                onClick={() =>
                  choose({ answer: option.id, label: option.label })
                }
              >
                {body}
              </button>
            ) : (
              <div class="option-body">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  ) : null;

  let answer;
  if (ask.gated) {
    // G6 condition 6: approval-class asks never get an answer control, and
    // list no options: the approval is given in the desk session.
    answer = (
      <>
        <IssueNote issue={ask.issue} />
        <p class="gate-note">
          <b>{ask.gated}.</b> Give your approval in the desk session. Refer to{' '}
          <code>ask:{ask.slug}</code> when you reply to the lead.
        </p>
      </>
    );
  } else if (live && pending) {
    answer = (
      <div class="ask-confirm">
        <p class="ask-confirm-summary">
          Confirm your answer: <strong>{pending.label}</strong>
        </p>
        {note.trim() ? (
          <p class="ask-confirm-note">Note: {note.trim()}</p>
        ) : null}
        <div class="actions">
          <button
            type="button"
            class="primary"
            disabled={busy}
            onClick={() => void submit(pending)}
          >
            <Fingerprint aria-hidden="true" />
            Confirm with passkey
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setPending(null);
              setStatus('');
            }}
          >
            Back
          </button>
        </div>
      </div>
    );
  } else if (live) {
    answer = (
      <div class="ask-controls" data-ask-slug={ask.slug}>
        {ask.answerKind === 'choice' ? options : null}
        {ask.answerKind === 'choice' && ask.options.length ? (
          <div class="field">
            <label for={`ask-other-${ask.slug}`}>Other answer</label>
            <div class="inline">
              <input
                type="text"
                id={`ask-other-${ask.slug}`}
                maxLength={500}
                placeholder="Write another answer"
                autoComplete="off"
                value={other}
                disabled={busy}
                onInput={(e) => setOther(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  e.currentTarget.parentElement
                    ?.querySelector<HTMLButtonElement>('button')
                    ?.click();
                }}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (!other.trim()) {
                    setStatus('Enter your answer first.');
                    return;
                  }
                  review({
                    answer: 'other',
                    label: `Other: ${other.trim()}`,
                    text: other.trim(),
                  });
                }}
              >
                Use other answer
              </button>
            </div>
          </div>
        ) : null}
        {ask.answerKind === 'ack' ? (
          <div class="actions">
            <button
              type="button"
              class="primary"
              disabled={busy}
              onClick={() => choose({ answer: 'ack', label: 'Acknowledge' })}
            >
              <Check aria-hidden="true" />
              Acknowledge
            </button>
          </div>
        ) : null}
        {ask.answerKind === 'text' ? (
          <div class="inline">
            <input
              type="text"
              aria-label="Your answer"
              maxLength={500}
              placeholder="Your answer"
              autoComplete="off"
              value={text}
              disabled={busy}
              onInput={(e) => setText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                e.currentTarget.parentElement
                  ?.querySelector<HTMLButtonElement>('button')
                  ?.click();
              }}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!text.trim()) {
                  setStatus('Enter an answer first.');
                  return;
                }
                choose({ answer: text, label: text.trim() });
              }}
            >
              {note.trim() ? 'Review answer' : 'Sign answer'}
            </button>
          </div>
        ) : null}
        <label class="sr-only" for={`ask-note-${ask.slug}`}>
          Optional note
        </label>
        <input
          type="text"
          id={`ask-note-${ask.slug}`}
          class="ask-note"
          maxLength={500}
          placeholder="Optional note (signed with your answer)"
          autoComplete="off"
          value={note}
          disabled={busy}
          onInput={(e) => setNote(e.currentTarget.value)}
        />
      </div>
    );
  } else {
    answer = (
      <>
        {options}
        {ask.tailnetUrl ? (
          <a
            class="button primary"
            href={ask.tailnetUrl}
            rel="noopener noreferrer"
          >
            <Fingerprint aria-hidden="true" />
            Answer with your passkey
          </a>
        ) : null}
      </>
    );
  }

  return (
    <article class="card ask" id={`ask-${ask.slug}`} data-key={ask.key}>
      <header class="card-meta">
        <span>
          {ask.slug.startsWith('owner-msg-') ? 'Message from' : 'Asked by'}{' '}
          {ask.from}
        </span>
        {ask.since ? (
          <time dateTime={ask.since}>{seattleTime(ask.since)}</time>
        ) : null}
        {ask.overdue ? <strong class="pen">Overdue</strong> : null}
        {ask.due ? (
          <span class="pen">
            Due <Until iso={ask.due} />
          </span>
        ) : null}
      </header>
      <h3>{ask.title}</h3>
      {ask.summary ? (
        <p class="ask-summary">{ask.summary}</p>
      ) : (
        <p class="ask-summary no-summary">No summary recorded.</p>
      )}
      {ask.bodyHtml ? (
        // The server's safe Markdown renderer: every source character escaped,
        // links only to https://github.com/ (src/markdown.ts).
        <div
          class="ask-body"
          dangerouslySetInnerHTML={{ __html: ask.bodyHtml }}
        />
      ) : null}
      {answer}
      {ask.gated ? null : <IssueNote issue={ask.issue} />}
      {ask.gated ? null : (
        <p class="reply-note">
          {live
            ? 'Answer here with your passkey or in the desk session.'
            : ask.tailnetUrl
              ? 'This Mac’s view is read-only. Open the tailnet card above to answer with your passkey, or reply in the desk session.'
              : 'Answer on the tailnet URL with your passkey or in the desk session.'}
        </p>
      )}
      {live ? (
        <p class="ask-status" role="status" aria-live="polite">
          {status}
        </p>
      ) : null}
      {ask.links.length ? (
        <footer class="links" aria-label="Links">
          {ask.links.map((link) => (
            <a href={link.url} target="_blank" rel="noopener noreferrer">
              {link.label}
              <ArrowUpRight aria-hidden="true" />
            </a>
          ))}
        </footer>
      ) : null}
    </article>
  );
}

function IssueNote({ issue }: { issue?: string }) {
  if (!issue) return null;
  return (
    <p class="reply-note">
      The answer will be posted on issue #{issue}. Any note goes to the next
      builder.
    </p>
  );
}

function Answered({ items }: { items: AnsweredAskView[] }) {
  if (!items.length) return null;
  return (
    <Section id="answered" title="Answered" aside="last day">
      <ul class="sheet rows answered-asks">
        {items.map((item) => (
          <li
            class="row answered"
            key={`answered:${item.key}`}
            data-key={`answered:${item.key}`}
          >
            <div class="when">
              {item.answeredAt ? (
                <time dateTime={item.answeredAt}>
                  {seattleTime(item.answeredAt)}
                </time>
              ) : null}
              <small>
                <Ago iso={item.answeredAt} />
              </small>
            </div>
            <Mark kind="done" />
            <div class="what">
              <b>{item.title}</b>
              <span>
                {item.answerLabel}
                {item.relayed ? ' · Relayed by the desk (unverified)' : ''}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function SettingsCard({
  settings,
}: {
  settings: NonNullable<Model['operatingSettings']>;
}) {
  return (
    <Section
      id="operating-settings"
      title="Operating settings"
      aside={<At iso={settings.at} />}
    >
      <div class="sheet settings">
        <p>
          {settings.reason} <span class="muted">· {settings.operator}</span>
        </p>
        <details>
          <summary>Settings after change</summary>
          <pre>{settings.changes}</pre>
        </details>
      </div>
    </Section>
  );
}

export function InboxView({
  views,
  setup = false,
}: {
  views: ViewData;
  setup?: boolean;
}) {
  const clock = useClock();
  const model = views.model!;
  const generated = views.generatedAt ?? new Date(clock.now).toISOString();
  return (
    <div class="view-inbox">
      <PageHead title="Inbox" />
      <div class="lede">
        <div class="kicker">
          {longDate(generated, clock)} · <At iso={generated} />
        </div>
        <Briefing model={model} needs={views.needs} />
        <Truth note={views.truth} />
      </div>
      <Section
        id="needs"
        title="Waiting on you"
        aside={views.needs ? `${views.needs} open` : ''}
      >
        {views.needs ? (
          <div class="asks">
            {views.requests?.map((item) => (
              <article class="card ask" id={`ask-${item.slug}`} key={item.id}>
                <header class="card-meta">
                  <span>
                    {
                      {
                        hold: 'Owner hold',
                        setup: 'Setup',
                        signin: 'Provider sign-in',
                      }[item.kind]
                    }
                  </span>
                  <span>{item.blocks.join(', ')}</span>
                </header>
                <h3>{item.question}</h3>
                {item.preview.map((line) => (
                  <p>{line}</p>
                ))}
                {item.kind === 'setup' && setup && views.interactive ? (
                  <a class="button primary" href={withProject('/setup')}>
                    Review the current plan and apply with your passkey
                  </a>
                ) : (
                  <p class="gate-note">
                    {item.kind === 'hold'
                      ? 'Ask the lead to lift this hold'
                      : item.kind === 'signin'
                        ? 'Sign in from your terminal, then run the repair check'
                        : 'Review this step in your terminal'}
                    : <code>{item.command}</code>
                  </p>
                )}
              </article>
            ))}
            {views.asks.map((ask) => (
              <AskCardView
                key={ask.key}
                ask={ask}
                interactive={views.interactive}
              />
            ))}
          </div>
        ) : (
          <div class="card empty-state">
            <Check aria-hidden="true" />
            <p>Nothing needs you right now. New asks show here first.</p>
          </div>
        )}
      </Section>
      <Answered items={model.answeredAsks} />
      {model.operatingSettings ? (
        <SettingsCard settings={model.operatingSettings} />
      ) : null}
    </div>
  );
}
