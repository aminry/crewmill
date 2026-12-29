import { useLayoutEffect, useRef } from 'preact/hooks';

/** A `<dialog>` shown as a modal while `open`; Escape and the backdrop close it. */
export function Dialog({
  open,
  onClose,
  class: className,
  label,
  dock = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  class: string;
  label: string;
  dock?: boolean;
  children: preact.ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // A close the page starts (`open` turning false) fires the dialog's own
  // close event a moment later, after the address may already have opened it
  // again; that event is the page's, not the owner's, and closes nothing.
  const closing = useRef(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const wide = matchMedia('(min-width: 1200px)');
    const trigger = document.activeElement;
    function sync() {
      const modal = !dock || !wide.matches;
      if (dialog.open && (!open || dialog.matches(':modal') !== modal)) {
        closing.current = true;
        dialog.close();
      }
      if (open && !dialog.open) {
        if (modal) dialog.showModal();
        else dialog.show();
        if (dock) dialog.querySelector('h2')?.focus({ preventScroll: true });
      }
    }
    sync();
    if (!open) return;
    if (dock) wide.addEventListener('change', sync);
    return () => {
      wide.removeEventListener('change', sync);
      if (
        dock &&
        trigger instanceof HTMLElement &&
        (dialog.contains(document.activeElement) ||
          document.activeElement === document.body)
      )
        trigger.focus({ preventScroll: true });
    };
  }, [open, dock]);
  return (
    <dialog
      ref={ref}
      class={className}
      aria-label={label}
      onKeyDown={(e) => {
        if (dock && e.key === 'Escape' && !e.currentTarget.matches(':modal'))
          onClose();
      }}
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
