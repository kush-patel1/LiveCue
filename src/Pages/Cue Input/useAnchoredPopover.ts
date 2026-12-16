import { useEffect, useLayoutEffect, useRef, useState } from 'react';

// Shared open/close + positioning for the small panels that hang off a cell
// (duration picker, time picker). The panel is portaled to <body> so the
// table's overflow doesn't clip it; it opens below the trigger, flips above
// when there isn't room, and closes on an outside click.
export function useAnchoredPopover(width: number, onDismiss: () => void, open: boolean) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  const place = () => {
    const r = anchorRef.current?.getBoundingClientRect();
    if (!r) return;
    const panelH = panelRef.current?.offsetHeight ?? 320;
    const below = r.bottom + 8;
    const top = below + panelH > window.innerHeight - 8 ? Math.max(8, r.top - panelH - 8) : below;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - width - 8);
    setPos({ top, left });
  };

  useLayoutEffect(() => {
    if (open) place();
    else setPos(null);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || anchorRef.current?.contains(t)) return;
      dismissRef.current();
    };
    const onMove = () => place();
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const style = { top: pos?.top ?? -9999, left: pos?.left ?? -9999, width };
  return { anchorRef, panelRef, style, place };
}
