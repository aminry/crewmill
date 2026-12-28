import { useLayoutEffect, useRef } from 'preact/hooks';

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
  children: preact.ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // A close the page starts (`open` turning false) fires the dialog's own
  // close event a moment later, after the address may already have opened it
  // again; that event is the page's, not the owner's, and closes nothing.
  const closing = useRef(false);
  useLayoutEffect(() => {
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
