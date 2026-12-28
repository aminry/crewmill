/**
 * The small pieces every view uses: status marks, times the page keeps
 * current, section frames, progress meters and chips.
 */
import type { ComponentChildren } from 'preact';
import { createContext } from 'preact';
import { useEffect, useRef, useContext } from 'preact/hooks';
import {
  ago,
  clockTime,
  otherDay,
  shortDate,
  until,
  type Clock,
} from '../src/format.ts';
import type { MarkKind, Rich } from './data.ts';

/** The page's clock: the server's time moved on by the page's own. */
export const ClockContext = createContext<Clock>({
  now: Date.now(),
  timeZone: 'UTC',
});
export const useClock = () => useContext(ClockContext);

const MARK_LABEL: Record<MarkKind, string> = {
  running: 'Running',
  next: 'Next',
  waiting: 'Waiting',
  done: 'Done',
  blocked: 'Blocked',
  wrong: 'Went wrong',
};

export function taskMark(state: string): MarkKind {
  return Object.hasOwn(MARK_LABEL, state) ? (state as MarkKind) : 'waiting';
}

export function Mark({ kind }: { kind: MarkKind }) {
  return (
    <span class={`mark ${kind}`} role="img" aria-label={MARK_LABEL[kind]} />
  );
}

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

export const sha8 = (sha: string | undefined) => (sha ?? '').slice(0, 8);

/** "5 min ago", kept current by the page's clock. */
export function Ago({ iso }: { iso?: string }) {
  const clock = useClock();
  if (!iso) return null;
  return <time dateTime={iso}>{ago(iso, clock.now)}</time>;
}

/** "in 15 min", kept current by the page's clock. */
export function Until({ iso }: { iso?: string }) {
  const clock = useClock();
  if (!iso) return null;
  return <time dateTime={iso}>{until(iso, clock.now)}</time>;
}

/** A clock time alone, where a relative time beside it gives the day. */
export function ClockOnly({ iso }: { iso?: string }) {
  const clock = useClock();
  if (!iso) return null;
  return <time dateTime={iso}>{clockTime(iso, clock)}</time>;
}

/** A clock time, with the day when it is not today. */
export function At({ iso }: { iso?: string }) {
  const clock = useClock();
  if (!iso) return null;
  return (
    <time dateTime={iso}>
      {otherDay(iso, clock) ? `${shortDate(iso, clock)}, ` : ''}
      {clockTime(iso, clock)}
    </time>
  );
}

export function RichText({ parts }: { parts: Rich }) {
  return (
    <>
      {parts.map((part) =>
        typeof part === 'string' ? part : <Ago iso={part.ago} />,
      )}
    </>
  );
}

/** A titled section of a view, with an aside on the right of its title. */
export function Section({
  id,
  title,
  aside,
  children,
  class: className,
}: {
  id: string;
  title: ComponentChildren;
  aside?: ComponentChildren;
  children: ComponentChildren;
  class?: string;
}) {
  return (
    <section
      class={`block${className ? ` ${className}` : ''}`}
      aria-labelledby={id}
    >
      <header class="block-head">
        <h2 id={id}>{title}</h2>
        {aside ? <span class="aside">{aside}</span> : null}
      </header>
      {children}
    </section>
  );
}

/** A section's note when its collector has fallen behind. */
export function StaleNote({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <p class="stale" role="note">
      <Mark kind="wrong" />
      <span>{text}</span>
    </p>
  );
}

/** A progress bar with the exact count in its tooltip and label. */
export function Meter({
  done,
  total,
  state,
  label,
}: {
  done: number;
  total: number;
  state: string;
  label?: string;
}) {
  const share = total ? Math.min(1, done / total) : 0;
  const text = label ?? `${done} of ${total} done`;
  return (
    <div
      class={`meter ${state}`}
      role="img"
      aria-label={text}
      title={`${text} (${Math.round(share * 100)}%)`}
    >
      <i style={{ width: `${(share * 100).toFixed(2)}%` }} />
    </div>
  );
}

export function Chip({
  children,
  class: className,
}: {
  children: ComponentChildren;
  class?: string;
}) {
  return (
    <span class={`chip${className ? ` ${className}` : ''}`}>{children}</span>
  );
}

export function Empty({ children }: { children: ComponentChildren }) {
  return <p class="empty">{children}</p>;
}

/** A page's title row: the view's name and the live state on its right. */
export function PageHead({
  title,
  children,
}: {
  title: string;
  children?: ComponentChildren;
}) {
  return (
    <div class="page-head">
      <h1>{title}</h1>
      {children}
    </div>
  );
}

/** A `<dialog>` shown as a modal while `open`; Escape and the backdrop close it. */
export function Dialog({
  open,
  onClose,
  class: className,
  label,
  children,
}: {
  open: boolean;
  onClose: () => void;
  class: string;
  label: string;
  children: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // A close the page starts (`open` turning false) fires the dialog's own
  // close event a moment later, after the address may already have opened it
  // again; that event is the page's, not the owner's, and closes nothing.
  const closing = useRef(false);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) {
      closing.current = true;
      dialog.close();
    }
  }, [open]);
  return (
    <dialog
      ref={ref}
      class={className}
      aria-label={label}
      onClose={() => {
        if (closing.current) {
          closing.current = false;
          return;
        }
        // Escape or the backdrop: the owner closed it.
        onClose();
      }}
      onClick={(e) => {
        // A click on the backdrop lands on the dialog itself.
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
    >
      {open ? children : null}
    </dialog>
  );
}
