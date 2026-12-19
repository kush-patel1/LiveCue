import { ReactNode, useCallback, useRef } from "react";
import { useDialog } from "../../Hooks/useDialog";

interface Props {
  onClose: () => void;
  className?: string;
  label?: string;
  children: ReactNode;
}

/**
 * The box inside a modal overlay: marks it as a dialog for screen readers,
 * moves focus into it, keeps Tab inside it, and closes it on Escape. Clicks
 * inside don't reach the overlay (which closes the dialog on click).
 */
export function DialogBox({ onClose, className, label, children }: Props) {
  // Callers pass inline arrows; keep the hook's callback stable so focus isn't
  // pulled back to the first field on every re-render (e.g. while typing).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const stableClose = useCallback(() => closeRef.current(), []);
  const ref = useDialog(stableClose);
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
    <div ref={ref} className={className} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}
      onClick={(e) => e.stopPropagation()}>
      {children}
    </div>
  );
}
