import { useRef, useState, useEffect, useLayoutEffect } from 'preact/hooks';
import { postJson, withProject } from './api.ts';
import type {
  SetupPlanRead,
  SetupQuestionData,
  SetupStepData,
} from './setup-data.ts';
import { StepCard, type ApplyNote } from './setup.tsx';

type Answer = string | boolean | string[];
type Draft = Record<string, Answer>;

function initial(q: SetupQuestionData): Answer | undefined {
  const value = q.answer ?? q.suggestion;
  if (value === null || q.secret) return undefined;
  if (q.kind === 'boolean') return value === 'true';
  if (q.kind === 'list') {
    try {
      const items: unknown = JSON.parse(value);
      if (
        Array.isArray(items) &&
        items.every((item) => typeof item === 'string')
      )
        return items;
    } catch {
      return undefined;
    }
    return undefined;
  }
  return value;
}

function Field({
  q,
  value,
  change,
  invalid,
  disabled,
  repo,
  step,
}: {
  q: SetupQuestionData;
  value: Answer | undefined;
  change: (next: Answer) => void;
  invalid: boolean;
  disabled: boolean;
  repo: string;
  step: string;
}) {
  const selected = Array.isArray(value) ? value : [];
  return (
    <fieldset disabled={disabled} class="setup-field" aria-invalid={invalid}>
      <legend>{q.prompt}</legend>
      {q.id === 'repo' ? (
        <strong>{repo}</strong>
      ) : q.secret ? (
        <p>
          Use the hidden prompt in your terminal, then refresh this step.
          <br />
          <code>
            crewmill setup {repo} --only {step}
          </code>
        </p>
      ) : q.kind === 'list' ? (
        q.options.length ? (
          <>
            {q.options.map(({ value: id, label }) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={selected.includes(id)}
                  onChange={(e) =>
                    change(
                      e.currentTarget.checked
                        ? [...selected, id]
                        : selected.filter((v) => v !== id),
                    )
                  }
                />
                <span>{label === id ? id : `${id} - ${label}`}</span>
              </label>
            ))}
            <button
              type="button"
              aria-pressed={Array.isArray(value) && !value.length}
              onClick={() => change([])}
            >
              Select none
            </button>
          </>
        ) : (
          <label>
            One item per line
            <textarea
              value={selected.join('\n')}
              onInput={(e) => change(e.currentTarget.value.split('\n'))}
            />
          </label>
        )
      ) : q.kind === 'text' ? (
        <input
          type="text"
          aria-label={q.prompt}
          value={String(value ?? '')}
          onInput={(e) => change(e.currentTarget.value)}
        />
      ) : (
        <select
          aria-label={q.prompt}
          value={String(value ?? '')}
          onChange={(e) =>
            change(
              q.kind === 'boolean'
                ? e.currentTarget.value === 'true'
                : e.currentTarget.value,
            )
          }
        >
          <option value="" disabled>
            Choose an answer
          </option>
          {(q.kind === 'boolean'
            ? [
                { value: 'true', label: 'Yes' },
                { value: 'false', label: 'No' },
              ]
            : q.options
          ).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )}
      {!q.secret && q.suggestion !== null && (
        <p class="muted">
          Suggested · {q.suggestion} {q.reason}
        </p>
      )}
      {invalid && <p role="alert">Check this answer and preview again.</p>}
    </fieldset>
  );
}

interface Preview {
  step?: SetupStepData;
  repository?: string;
  field?: string;
  reload?: boolean;
}

export function SetupWizard({
  read,
  repo,
  busy,
  notes,
  clearNote,
  onApply,
  onRefresh,
  close,
}: {
  read: SetupPlanRead;
  repo: string;
  busy: boolean;
  notes: Record<string, ApplyNote>;
  clearNote: (id: string) => void;
  onApply: (id: string, digest: string) => void;
  onRefresh: () => void;
  close: () => void;
}) {
  const [index, move] = useState(-1);
  const [drafts, save] = useState<Record<string, Draft>>({});
  const [preview, show] = useState<{
    step: SetupStepData;
    read: SetupPlanRead;
    reviewing: boolean;
    through?: number;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, fail] = useState<(Preview & { error: string }) | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const steps = read.steps;
  const current = steps[index];
  const locked = busy || pending;
  const detection =
    preview?.read === read && preview.step.id === current?.id
      ? preview
      : undefined;
  const shown = detection?.step;
  const step = shown ?? current;
  // Returning to edit keeps the questions from the latest detection. Only
  // an edit to a settled answer invalidates the questions that follow it.
  const detected = step?.questions ?? [];
  const gate = detection
    ? (detection.through ?? -1)
    : detected.findIndex(
        (q) => !q.open && current && drafts[current.id]?.[q.id] !== undefined,
      );
  const questions = gate < 0 ? detected : detected.slice(0, gate + 1);
  const ready = !!detection?.reviewing;
  const redetecting = detection?.through !== undefined;
  const applied = (s: SetupStepData) =>
    s.apply?.result?.outcome === 'applied' &&
    // A run-only answer reopens after verification, including a dry verify.
    !s.questions.some((q) => q.open && (q.secret || !q.runOnly));
  const verified = steps.filter(applied);
  // A previous Apply may still be displayed while editing a new draft.
  const submitted = useRef<{
    id: string;
    digest: string;
    started?: string;
  } | null>(null);
  useEffect(() => {
    const signed = submitted.current;
    if (!signed || busy) return;
    const result = steps.find((s) => s.id === signed.id)?.apply?.result;
    if (
      !result ||
      result.started === signed.started ||
      result.digest !== signed.digest
    )
      return;
    submitted.current = null;
    if (result.outcome === 'applied') {
      save((previous) =>
        Object.fromEntries(
          Object.entries(previous).filter(([id]) => id !== signed.id),
        ),
      );
    }
  }, [read, busy]);
  const installation = steps.find((s) => s.id === 'installation');
  useLayoutEffect(() => {
    // Trimming follow-ups must keep focus in the field being typed.
    if (!redetecting) heading.current?.focus();
  }, [index, shown, ready, redetecting]);
  function go(to: number) {
    show(null);
    fail(null);
    move(to);
  }
  async function check() {
    if (!step || locked) return;
    setPending(true);
    fail(null);
    try {
      const answers: Draft = {};
      for (const q of questions) {
        if (q.secret || q.id === 'repo') continue;
        const value = drafts[step.id]?.[q.id] ?? initial(q);
        if (value !== undefined)
          answers[q.id] = Array.isArray(value)
            ? q.options.length
              ? value
              : value.map((s) => s.trim()).filter(Boolean)
            : value;
      }
      const { ok, data } = await postJson<Preview>(
        withProject('/api/setup/preview'),
        { repository: repo, step: step.id, answers },
      );
      if (
        !ok ||
        data.repository?.toLowerCase() !== repo.toLowerCase() ||
        data.step?.id !== step.id
      ) {
        fail({
          ...data,
          error:
            data.error ?? 'Could not confirm this step. Refresh and retry.',
        });
        return;
      }
      // A successful detection replaces the old question list and offer.
      clearNote(step.id);
      const result = data.step;
      show({
        step: result,
        read,
        reviewing:
          result.changes !== null && !result.questions.some((q) => q.open),
      });
    } catch {
      fail({ error: 'Dashboard unavailable. Reconnect and preview again.' });
    } finally {
      setPending(false);
    }
  }
  function editAnswers() {
    if (detection) show({ ...detection, reviewing: false });
    fail(null);
  }
  const terminal = questions.some((q) => q.secret && q.open);
  const confirmed = !!current && applied(current) && !shown;
  function refresh() {
    show(null);
    fail(null);
    // Recheck external sign-in or terminal work without losing typed values.
    onRefresh();
  }
  return (
    <section
      class="wizard"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !locked) {
          e.stopPropagation();
          if (ready) editAnswers();
          else if (index < 0) close();
          else go(index - 1);
        }
      }}
    >
      <div class="wizard-rail" role="navigation" aria-label="Setup steps">
        {steps.map((s, i) => (
          <button
            key={s.id}
            disabled={locked || index < 0}
            aria-current={index === i ? 'step' : undefined}
            onClick={() => go(i)}
          >
            {i + 1}. {s.title}
            {applied(s)
              ? ' · Verified'
              : s.apply?.result
                ? ' · Needs attention'
                : ''}
          </button>
        ))}
      </div>
      <div class="wizard-content">
        <h2 ref={heading} tabIndex={-1}>
          {index < 0
            ? 'Confirm project'
            : current
              ? `Step ${index + 1} of ${steps.length} · ${repo}`
              : 'Setup results'}
        </h2>
        {index < 0 ? (
          <div class="sheet setup-step-body">
            <strong>{repo}</strong>
            {steps
              .find((s) => s.id === 'project')
              ?.found.map((line) => (
                <p key={line}>{line}</p>
              ))}
            {installation?.found.map((line) => (
              <p key={line}>{line}</p>
            ))}
            {installation?.questions
              .filter((q) => !q.secret)
              .map((q) => (
                <p key={q.id}>
                  {q.prompt} {q.answer ?? q.suggestion}
                </p>
              ))}
            <p>Dashboard · {location.host}</p>
            <button disabled={locked} onClick={refresh}>
              Recheck repository
            </button>
          </div>
        ) : step ? (
          <ol class="setup-steps">
            <StepCard
              step={step}
              index={index}
              blocked={locked}
              canApply
              note={notes[step.id]}
              onApply={(id, digest) => {
                submitted.current = {
                  id,
                  digest,
                  started: current?.apply?.result?.started,
                };
                onApply(id, digest);
              }}
              onRefresh={refresh}
              editor={
                ready ? undefined : (
                  <>
                    {questions.map((q, position) => (
                      <Field
                        key={q.id}
                        q={q}
                        repo={repo}
                        step={step.id}
                        disabled={locked}
                        invalid={error?.field === q.id}
                        value={drafts[step.id]?.[q.id] ?? initial(q)}
                        change={(value) => {
                          fail(null);
                          const edits = { ...drafts[step.id], [q.id]: value };
                          if (!q.open) {
                            show({
                              read,
                              step,
                              reviewing: false,
                              through: position,
                            });
                            // Prune against the full detection, including hidden edits.
                            for (const later of detected.slice(position + 1))
                              delete edits[later.id];
                          }
                          save({ ...drafts, [step.id]: edits });
                        }}
                      />
                    ))}
                    {current?.apply?.running && (
                      <p role="status">Applying and checking this step…</p>
                    )}
                    {current?.apply?.result && (
                      <div
                        class="setup-result"
                        role="status"
                        data-outcome={current.apply.result.outcome}
                      >
                        <strong>
                          {current.apply.result.outcome === 'applied'
                            ? 'Verified'
                            : current.apply.result.outcome}
                        </strong>
                        <pre class="setup-detail">
                          {current.apply.result.output}
                        </pre>
                      </div>
                    )}
                    <button disabled={locked} onClick={refresh}>
                      Refresh step
                    </button>
                    {['runtime', 'accounts', 'lead'].includes(step.id) && (
                      <p>
                        On this installation, open the provider CLI and follow
                        its sign-in prompt. For Paseo, run{' '}
                        <code>paseo start</code>. Refresh this step to recheck
                        accounts and models.
                      </p>
                    )}
                  </>
                )
              }
            />
          </ol>
        ) : (
          <>
            <p>
              {verified.length} of {steps.length} steps verified
            </p>
            {steps.map((s, i) => (
              <button key={s.id} disabled={locked} onClick={() => go(i)}>
                {s.title} ·{' '}
                {applied(s)
                  ? 'Verified'
                  : (s.apply?.result?.outcome ??
                    (s.changes === 0 ? 'No changes' : 'Pending'))}
              </button>
            ))}
            <a class="wizard-project" href={withProject('/')}>
              Open {repo}
            </a>
          </>
        )}
        {step && (
          <p role="status">
            {locked
              ? 'Checking setup…'
              : ready
                ? 'Review the current answers and changes before signing.'
                : null}
          </p>
        )}
        {shown &&
          !ready &&
          shown.questions.some((q) => q.open) &&
          !redetecting && (
            <p role="status">
              Detection found more questions. Answer them and check this step
              again.
            </p>
          )}
        {error && (
          <p role="alert">
            {error.error}{' '}
            {error.reload && (
              <button disabled={locked} onClick={refresh}>
                Refresh plan
              </button>
            )}
            {current && (
              <button
                disabled={locked}
                onClick={() => {
                  save({ ...drafts, [current.id]: {} });
                  refresh();
                }}
              >
                Reset answers for this step
              </button>
            )}
          </p>
        )}
        <div class="wizard-actions">
          <button
            disabled={locked}
            onClick={() => {
              if (ready) editAnswers();
              else if (index < 0) close();
              else go(index - 1);
            }}
          >
            Back
          </button>
          {terminal && current && (
            <button disabled={locked} onClick={() => go(steps.length)}>
              View results
            </button>
          )}
          {current && !ready && !terminal ? (
            <button
              class="primary"
              disabled={locked}
              onClick={() => void check()}
            >
              {pending ? 'Checking…' : 'Preview'}
            </button>
          ) : current && notes[current.id]?.reload ? (
            <button disabled={locked} onClick={refresh}>
              Review again
            </button>
          ) : (
            index < steps.length &&
            !terminal && (
              <button
                class="primary"
                disabled={locked || !!shown?.apply?.offer}
                onClick={() => go(index + 1)}
              >
                {index === steps.length - 1 ? 'Finish' : 'Next'}
              </button>
            )
          )}
          {confirmed && !ready && (
            <button disabled={locked} onClick={() => go(index + 1)}>
              {index === steps.length - 1 ? 'Finish' : 'Next'}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
