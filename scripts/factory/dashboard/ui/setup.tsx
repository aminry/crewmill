/**
 * The setup page: what `crewmill setup <owner/repo> --plan --json` finds for
 * the project, what it still asks and the exact changes it would make. The
 * plan is read only when the owner asks: on the page's first open (when it
 * has never been read) and on Refresh, never on a timer; the page follows a
 * read or an apply until it ends. On the tailnet page, Apply asks the server
 * for a challenge over one step's shown plan, has the owner's passkey sign it,
 * and follows the run.
 *
 * Every plan string arrives through `printable` (`src/setup-render.ts`) and is
 * shown as text.
 */
import './setup.css';
import { SetupWizard } from './setup-wizard.tsx';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Fingerprint, RefreshCw } from './icons.ts';
import {
  postJson,
  requestAssertion,
  withProject,
  type Challenge,
  type Posted,
} from './api.ts';
import { Ago, Chip, Empty, Mark, PageHead, plural } from './parts.tsx';
import type {
  SetupApplyMode,
  SetupApplyResult,
  SetupCaller,
  SetupPayload,
  SetupPlanRead,
  SetupQuestionData,
  SetupStepData,
  SetupViewData,
} from './setup-data.ts';

const POLL_MS = 1500;

const CALLER_WORDS: Record<SetupCaller, string> = {
  owner: 'as the owner',
  lead: 'as the lead session',
  session: 'as an agent session',
};

const UNREACHABLE =
  'Could not reach the dashboard, so the plan was not read. Try again once it is back.';

/** Why a step's Apply did not run, said under it until the next redraw. */
export interface ApplyNote {
  text: string;
  /** The plan changed: offer to read it again. */
  reload: boolean;
}

/** A status line whose mark only decorates it. */
function Status({
  kind,
  class: className,
  role = 'status',
  children,
}: {
  kind: 'running' | 'waiting' | 'wrong';
  class?: string;
  role?: 'status' | 'alert';
  children: ComponentChildren;
}) {
  return (
    <p class={`setup-status${className ? ` ${className}` : ''}`} role={role}>
      <span class={`mark ${kind}`} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

/** The command the page reads the plan with; a narrow screen never breaks a flag at its hyphens. */
function Command({ repo }: { repo: string }) {
  return (
    <span class="mono setup-command">
      crewmill setup {repo} <span>--plan</span> <span>--json</span>
    </span>
  );
}

/** What the page says it does, by what this listener can do. */
export function lede(repo: string, apply: SetupApplyMode) {
  const what = `What setup finds for ${repo}, what it still asks and the exact changes it would make.`;
  if (apply === 'tailnet')
    return `${what} Apply makes one step’s changes with your passkey; setup checks the plan again just before, and refuses one that changed.`;
  if (apply === 'local')
    return `${what} Here it only reads the plan; Apply, with the owner’s passkey, is on the dashboard on the tailnet.`;
  return `${what} This page only reads the plan; the lead or the owner’s terminal makes the changes.`;
}

function Summary({ read }: { read: SetupPlanRead }) {
  const open = read.steps.filter((step) => step.changes === null).length;
  const pending = read.steps.filter((step) => step.changes).length;
  return (
    <>
      {plural(read.steps.length, 'step')},{' '}
      {open ? (
        <span class="hl">{open} waiting on answers</span>
      ) : (
        'no open questions'
      )}
      , {pending ? `${pending} with changes to make` : 'nothing to change'}
    </>
  );
}

function Question({ item }: { item: SetupQuestionData }) {
  return (
    <li class={`setup-question${item.open ? ' open' : ''}`}>
      <div class="setup-question-head">
        <p class="setup-prompt">{item.prompt}</p>
        {item.open ? (
          <Chip class="setup-open">open</Chip>
        ) : (
          <Chip>answered</Chip>
        )}
      </div>
      <p class="setup-id muted">
        <span class="mono">{item.id}</span> · {item.kind}
      </p>
      {item.secret ? (
        <p class="setup-note">
          A secret: answered only at a hidden prompt in the owner’s terminal,
          never here or in chat.
        </p>
      ) : null}
      {item.options.length ? (
        <ul class="setup-options">
          {item.options.map((option) => (
            <li>
              <span class="mono">{option.value}</span>{' '}
              <span class="muted">{option.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {item.answer !== null ? (
        <p class="setup-answer">
          <span class="kicker">Answer</span>{' '}
          <span class="mono">{item.answer}</span>
        </p>
      ) : null}
      {item.suggestion !== null ? (
        <p class="setup-answer">
          <span class="kicker">Suggested</span>{' '}
          <span class="mono">{item.suggestion}</span>
        </p>
      ) : null}
      {item.reason ? <p class="setup-why">{item.reason}</p> : null}
    </li>
  );
}

/** Why the step needs the owner's yes. */
function ApprovalNote({ step }: { step: SetupStepData }) {
  const approval = step.approval;
  if (!approval) return null;
  // The dashboard reads the plan as the owner, for whom no step is required:
  // the passkey note follows the plan's passkey reason alone.
  if (approval.digest)
    return (
      <p class="setup-approval">
        This step {approval.reason}. Plan digest{' '}
        <span class="mono">{approval.digest}</span>
        {approval.passkey
          ? `: it ${approval.passkey}, so a session never makes these changes; only the owner’s passkey or their own shell does.`
          : approval.required
            ? ': a session makes these changes only with the owner’s recorded yes to this plan.'
            : '.'}
      </p>
    );
  if (step.changes === null)
    return (
      <p class="setup-approval">
        This step {approval.reason}, so once its questions are answered its
        changes need the owner’s yes.
      </p>
    );
  return null;
}

/** The step's state, said once in its head. */
function StepChip({ step }: { step: SetupStepData }) {
  if (step.changes === null)
    return <Chip class="setup-waiting">waiting on answers</Chip>;
  if (!step.changes)
    return (
      <Chip class="setup-done">
        <Mark kind="done" />
        in place
      </Chip>
    );
  const count = plural(step.changes, 'change');
  return (
    <Chip class="setup-pending">
      {step.approval?.digest ? `${count}, needs a yes` : count}
    </Chip>
  );
}

function Changes({ step }: { step: SetupStepData }) {
  if (step.previews === null)
    return <Empty>Waiting on the open questions above.</Empty>;
  if (!step.previews.length) return <Empty>Nothing to change.</Empty>;
  return (
    <ol class="setup-changes">
      {step.previews.map((preview, index) => (
        <li key={`${step.id}:${index}`}>
          {preview.detail.length ? (
            <details data-key={`${step.id}:${index}`}>
              <summary>{preview.heading}</summary>
              <pre class="setup-detail">{preview.detail.join('\n')}</pre>
            </details>
          ) : (
            <p class="setup-heading">{preview.heading}</p>
          )}
        </li>
      ))}
    </ol>
  );
}

const OUTCOME: Record<
  SetupApplyResult['outcome'],
  { mark: 'done' | 'wrong'; words: string }
> = {
  applied: { mark: 'done', words: 'Applied' },
  stale: {
    mark: 'wrong',
    words:
      'Not applied: the plan changed before it ran. Refresh and check the new preview before applying again. Asked',
  },
  refused: { mark: 'wrong', words: 'Refused by setup. Asked' },
  failed: { mark: 'wrong', words: 'Failed. Started' },
};

/** The latest apply of a step: what happened, with its output opened at its end. */
function ApplyResult({
  step,
  result,
}: {
  step: string;
  result: SetupApplyResult;
}) {
  const said = OUTCOME[result.outcome];
  const output = useRef<HTMLPreElement>(null);
  const toEnd = () => {
    const el = output.current;
    if (el) el.scrollTop = el.scrollHeight;
  };
  // Setup says how a run ended at the end of its output.
  useEffect(toEnd, [result.output]);
  return (
    <div class="setup-result" data-outcome={result.outcome} role="status">
      <p>
        <Mark kind={said.mark} />
        <span>
          {said.words} <Ago iso={result.started} /> with the passkey of{' '}
          {result.device}, for plan <span class="mono">{result.digest}</span>.
        </span>
      </p>
      {result.output ? (
        <details
          data-key={`apply:${step}`}
          open={result.outcome !== 'applied'}
          onToggle={toEnd}
        >
          <summary>Output of crewmill setup</summary>
          <pre class="setup-detail" ref={output}>
            {result.output}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

/** Apply for one step: the running apply, the button or where to find it, and the latest outcome. */
function ApplyBlock({
  step,
  canApply,
  blocked,
  note,
  onApply,
  onRefresh,
}: {
  step: SetupStepData;
  canApply: boolean;
  blocked: boolean;
  note?: ApplyNote;
  onApply: (step: string, digest: string) => void;
  onRefresh: () => void;
}) {
  const apply = step.apply;
  if (!apply) return null;
  return (
    <>
      {apply.running ? (
        <Status kind="running">
          Applying plan <span class="mono">{apply.running.digest}</span> with
          the passkey of {apply.running.device}, since{' '}
          <Ago iso={apply.running.started} />.
        </Status>
      ) : null}
      {apply.offer && canApply ? (
        <>
          <div class="setup-apply-row">
            <button
              type="button"
              class="primary setup-apply"
              data-step={step.id}
              data-digest={apply.offer.digest}
              disabled={blocked}
              onClick={() => onApply(step.id, apply.offer!.digest)}
            >
              <Fingerprint aria-hidden="true" />
              Apply
            </button>
            <p class="muted">
              {step.changes === 0 ? (
                'Saves the answers and verifies this step'
              ) : (
                <>
                  Makes exactly the {plural(step.changes ?? 0, 'change')} above
                </>
              )}{' '}
              (plan <span class="mono">{apply.offer.digest}</span>), with your
              passkey.
            </p>
          </div>
          {note ? (
            <p class="setup-apply-status" role="alert">
              <span class="mark wrong" aria-hidden="true" />
              <span>{note.text}</span>
              {note.reload ? (
                <button type="button" class="setup-reload" onClick={onRefresh}>
                  Refresh the plan
                </button>
              ) : null}
            </p>
          ) : null}
        </>
      ) : null}
      {apply.offer && !canApply ? (
        <p class="setup-apply-note muted">
          Apply this step from the dashboard on the tailnet, with the owner’s
          passkey (plan <span class="mono">{apply.offer.digest}</span>).
        </p>
      ) : null}
      {apply.result ? (
        <ApplyResult step={step.id} result={apply.result} />
      ) : null}
    </>
  );
}

export function StepCard({
  step,
  index,
  editor,
  ...apply
}: {
  editor?: ComponentChildren;
  step: SetupStepData;
  index: number;
  canApply: boolean;
  blocked: boolean;
  note?: ApplyNote;
  onApply: (step: string, digest: string) => void;
  onRefresh: () => void;
}) {
  return (
    <li class="sheet setup-step" data-key={step.id}>
      <header class="setup-step-head">
        <span class="setup-n">{index + 1}</span>
        <div class="setup-step-title">
          <h3>{step.title}</h3>
          <p class="muted mono">{step.id}</p>
        </div>
        <StepChip step={step} />
      </header>
      <div class="setup-step-body">
        <h4 class="kicker">Found</h4>
        {step.found.length ? (
          <ul class="setup-lines">
            {step.found.map((line) => (
              <li>{line}</li>
            ))}
          </ul>
        ) : (
          <Empty>Nothing to report.</Empty>
        )}
        {editor ??
          (step.questions.length ? (
            <>
              <h4 class="kicker">Questions</h4>
              <ul class="setup-questions">
                {step.questions.map((item) => (
                  <Question key={item.id} item={item} />
                ))}
              </ul>
            </>
          ) : null)}
        {!editor && (
          <>
            {' '}
            <h4 class="kicker">Changes</h4>
            <Changes step={step} />
            <ApprovalNote step={step} />
            <ApplyBlock step={step} {...apply} />
          </>
        )}
      </div>
    </li>
  );
}

/** The plan with its age, the read going now, or why the latest read failed. */
function Plan({
  view,
  canApply,
  blocked,
  notes,
  onApply,
  onRefresh,
}: {
  view: SetupViewData;
  canApply: boolean;
  blocked: boolean;
  notes: Record<string, ApplyNote>;
  onApply: (step: string, digest: string) => void;
  onRefresh: () => void;
}) {
  const reading = view.reading ? (
    <Status kind="running">Reading the plan. It takes a minute or less.</Status>
  ) : null;
  const read = view.read;
  if (!read)
    return (
      reading ?? (
        <Status kind="waiting">
          The plan has not been read yet. Refresh reads it with{' '}
          <Command repo={view.repo} />.
        </Status>
      )
    );
  if (!read.ok)
    return (
      <>
        {reading}
        <div class="truth setup-error" role="alert">
          <Mark kind="wrong" />
          <div>
            <p>
              <Command repo={view.repo} /> failed, as of <Ago iso={read.at} />,
              so no steps are shown:
            </p>
            <pre class="setup-detail">{read.error}</pre>
          </div>
        </div>
      </>
    );
  return (
    <>
      {reading}
      <p class="setup-age">
        Read with <Command repo={view.repo} /> {CALLER_WORDS[read.caller]}, as
        of <Ago iso={read.at} />. <Summary read={read} />.
      </p>
      <ol class="setup-steps">
        {read.steps.map((step, index) => (
          <StepCard
            key={step.id}
            step={step}
            index={index}
            canApply={canApply}
            blocked={blocked}
            note={notes[step.id]}
            onApply={onApply}
            onRefresh={onRefresh}
          />
        ))}
      </ol>
    </>
  );
}

/** Whether the server is reading the plan or applying a step, which the page follows. */
const following = (payload: SetupPayload | null) =>
  payload?.state === 'running' || payload?.state === 'applying';

/**
 * The page for given data: its head with Refresh, what it does, and the plan.
 * `SetupView` fetches the data and keeps it current.
 */
export function SetupBody({
  payload,
  interactive,
  refreshing = false,
  refusal = '',
  applying = false,
  notes = {},
  clearNote = () => {},
  onRefresh = () => {},
  onApply = () => {},
}: {
  /** The latest data; null until the first answer. */
  payload: SetupPayload | null;
  /** The tailnet page, where Apply asks for the owner's passkey. */
  interactive: boolean;
  /** A refresh request is on its way. */
  refreshing?: boolean;
  /** Why the plan was not read, said above it until the next redraw. */
  refusal?: string;
  /** An Apply is on its way (the passkey, the challenge or the start). */
  applying?: boolean;
  notes?: Record<string, ApplyNote>;
  clearNote?: (id: string) => void;
  onRefresh?: () => void;
  onApply?: (step: string, digest: string) => void;
}) {
  const [wizard, setWizard] = useState(false);
  const view = payload?.view;
  const busy = following(payload);
  const label =
    payload?.state === 'applying' ? 'Applying…' : busy ? 'Reading…' : 'Refresh';
  return (
    <div class="view-setup">
      <PageHead title="Setup">
        <button
          type="button"
          class="setup-refresh"
          disabled={busy || refreshing || !payload}
          aria-busy={busy || refreshing}
          onClick={onRefresh}
        >
          <RefreshCw aria-hidden="true" />
          {label}
        </button>
      </PageHead>
      {view ? (
        <p class="setup-lede muted">{lede(view.repo, view.apply)}</p>
      ) : null}
      <div
        class="setup-view"
        id="setup-view"
        data-state={payload?.state ?? 'loading'}
        aria-live="polite"
      >
        {refusal ? (
          <Status kind="wrong" class="setup-refused" role="alert">
            {refusal}
          </Status>
        ) : null}
        {interactive &&
        view?.apply === 'tailnet' &&
        view.read?.ok &&
        view.read.steps.length ? (
          wizard ? (
            <SetupWizard
              key={view.repo}
              repo={view.repo}
              read={view.read}
              busy={busy || refreshing || applying}
              notes={notes}
              clearNote={clearNote}
              onApply={onApply}
              onRefresh={onRefresh}
              close={() => setWizard(false)}
            />
          ) : (
            <button
              class="primary setup-start"
              disabled={busy || refreshing || applying}
              onClick={() => setWizard(true)}
            >
              Start setup
            </button>
          )
        ) : null}
        {view && (!wizard || !view.read?.ok) ? (
          <Plan
            view={view}
            canApply={interactive && view.apply === 'tailnet'}
            blocked={applying || payload?.state === 'applying'}
            notes={notes}
            onApply={onApply}
            onRefresh={onRefresh}
          />
        ) : null}
      </div>
    </div>
  );
}

const isPayload = (value: unknown): value is SetupPayload =>
  Boolean(value) &&
  typeof (value as SetupPayload).state === 'string' &&
  typeof (value as SetupPayload).view === 'object' &&
  (value as SetupPayload).view !== null;

const reasonOf = (result: { status: number; data?: unknown }) => {
  const error = (result.data as { error?: unknown } | null)?.error;
  return typeof error === 'string'
    ? error
    : `The dashboard answered ${result.status}.`;
};

/**
 * The setup page, live: reads the view on open (and the plan itself when it
 * has never been read), follows a read or an apply until it ends, and runs
 * Refresh and Apply.
 */
export function SetupView({ interactive }: { interactive: boolean }) {
  const [payload, setPayload] = useState<SetupPayload | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refusal, setRefusal] = useState('');
  const [applying, setApplying] = useState(false);
  const [notes, setNotes] = useState<Record<string, ApplyNote>>({});
  // Bumped when a follow-up read failed, so the next one is scheduled.
  const [retry, setRetry] = useState(0);
  const alive = useRef(true);
  const busy = useRef(false);
  busy.current = following(payload);

  /** Shows new data; the notes of the view before go with it. */
  function show(next: SetupPayload) {
    if (!alive.current) return;
    setPayload(next);
    setRefusal('');
    setNotes({});
  }

  async function poll() {
    try {
      const response = await fetch(withProject('/api/setup'), {
        cache: 'no-store',
      });
      if (!response.ok) throw new Error(String(response.status));
      const next: unknown = await response.json();
      if (!isPayload(next)) throw new Error('not a setup view');
      show(next);
    } catch {
      // The server may be restarting: try again shortly while a read is going.
      if (alive.current) setRetry((n) => n + 1);
    }
  }

  async function refresh() {
    setRefreshing(true);
    let response: Response;
    try {
      response = await fetch(withProject('/api/setup/refresh'), {
        method: 'POST',
        cache: 'no-store',
      });
    } catch {
      if (!alive.current) return;
      setRefreshing(false);
      setRefusal(UNREACHABLE);
      return;
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // A refusal may carry no JSON; its status says enough.
    }
    if (!alive.current) return;
    setRefreshing(false);
    if (response.ok && isPayload(body)) {
      show(body);
      return;
    }
    setRefusal(
      `The plan was not read: ${reasonOf({ status: response.status, data: body })}`,
    );
  }

  /** Says under a step's Apply why it did not run; the next redraw clears it. */
  const refuse = (step: string, text: string, reload = false) =>
    alive.current &&
    setNotes((before) => ({ ...before, [step]: { text, reload } }));

  async function applyStep(step: string, digest: string) {
    if (applying) return;
    setApplying(true);
    let submitted = false;
    try {
      const challenge = await postJson<Challenge & { reload?: boolean }>(
        withProject('/api/setup/apply/challenge'),
        { step, digest },
      );
      if (!challenge.ok) {
        refuse(
          step,
          `Not applied: ${reasonOf(challenge)}`,
          challenge.data.reload === true,
        );
        return;
      }
      let assertion;
      try {
        assertion = await requestAssertion(challenge.data);
      } catch {
        refuse(step, 'The passkey was not used, so nothing was applied.');
        return;
      }
      submitted = true;
      const applied: Posted<{ reload?: boolean }> = await postJson(
        withProject('/api/setup/apply'),
        { step, digest, nonce: challenge.data.nonce, assertion },
      );
      if (!applied.ok) {
        refuse(
          step,
          `Not applied: ${reasonOf(applied)}`,
          applied.data.reload === true,
        );
        return;
      }
      // The run has started: follow it until it, and the plan read after it, end.
      if (alive.current)
        setPayload((before) => before && { ...before, state: 'applying' });
      await poll();
    } catch {
      if (submitted) {
        if (alive.current)
          setPayload((before) => before && { ...before, state: 'applying' });
        await poll();
      } else {
        refuse(step, 'Could not reach the dashboard. Reconnect and try again.');
      }
    } finally {
      if (alive.current) setApplying(false);
    }
  }

  // The view on open; the plan itself only when it has never been read.
  useEffect(() => {
    alive.current = true;
    void (async () => {
      let response: Response;
      try {
        response = await fetch(withProject('/api/setup'), {
          cache: 'no-store',
        });
      } catch {
        if (alive.current) setRefusal(UNREACHABLE);
        return;
      }
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        // A refusal may carry no JSON; its status says enough.
      }
      if (!alive.current) return;
      if (!response.ok || !isPayload(body)) {
        setRefusal(
          `The plan was not read: ${reasonOf({ status: response.status, data: body })}`,
        );
        return;
      }
      show(body);
      if (body.state === 'unread') void refresh();
    })();
    return () => {
      alive.current = false;
    };
  }, []);

  // Follow a read or an apply until it ends; never read on a timer otherwise.
  useEffect(() => {
    if (!following(payload)) return;
    const timer = setTimeout(() => void poll(), POLL_MS);
    return () => clearTimeout(timer);
  }, [payload, retry]);

  // Back on the page: catch up at once with what is going.
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === 'visible' && busy.current) void poll();
    };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, []);

  return (
    <SetupBody
      payload={payload}
      interactive={interactive}
      refreshing={refreshing}
      refusal={refusal}
      applying={applying}
      notes={notes}
      clearNote={(id) =>
        setNotes((previous) => {
          const next = { ...previous };
          delete next[id];
          return next;
        })
      }
      onRefresh={() => void refresh()}
      onApply={(step, digest) => void applyStep(step, digest)}
    />
  );
}
