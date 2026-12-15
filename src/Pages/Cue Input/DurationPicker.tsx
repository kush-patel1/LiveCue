import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import dayjs from 'dayjs';
import { formatDuration, parseDuration } from './cueTiming';

const PRESETS = [5, 10, 15, 20, 30, 45, 60, 90, 120];
const POPOVER_WIDTH = 264;

// A duration cell: shows "1h 15m", and opens a small panel with hour/minute
// steppers, one-tap presets and a live "ends at" preview. Nothing is saved
// until Set (or Enter), so stepping through values doesn't ripple the sheet.
export function DurationPicker({ minutes, startISO, onCommit, disabled, ariaLabel }: {
  minutes: number;
  startISO: string;
  onCommit: (minutes: number) => void;
  disabled?: boolean;
  ariaLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(minutes);
  const [typed, setTyped] = useState<string | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);

  const place = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const panelH = panelRef.current?.offsetHeight ?? 300;
    const below = r.bottom + 6;
    const top = below + panelH > window.innerHeight - 8 ? Math.max(8, r.top - panelH - 6) : below;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - POPOVER_WIDTH - 8);
    setPos({ top, left });
  };

  const openPanel = () => {
    if (disabled) return;
    setDraft(minutes);
    setTyped(null);
    setOpen(true);
  };

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) btnRef.current?.focus();
  };

  const commit = (value = draft) => {
    const v = Math.max(0, Math.round(value));
    if (v !== minutes) onCommit(v);
    close();
  };

  useLayoutEffect(() => { if (open) place(); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    firstInputRef.current?.focus();
    firstInputRef.current?.select();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      close(false);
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

  const hours = Math.floor(draft / 60);
  const mins = draft % 60;
  const setParts = (h: number, m: number) => { setTyped(null); setDraft(Math.max(0, h * 60 + m)); };
  const endsAt = dayjs(startISO).add(draft, 'minute');

  const onPanelKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    // Enter sets the value from the fields; on a button it presses the button.
    if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
      e.preventDefault();
      commit();
    }
  };

  const stepper = (label: string, value: number, onChange: (v: number) => void, step: number, max?: number, inputRef?: React.Ref<HTMLInputElement>) => (
    <div className="dp-stepper">
      <button type="button" className="dp-step" aria-label={`Decrease ${label}`} onClick={() => onChange(value - step)} disabled={draft === 0}>−</button>
      <div className="dp-step-field">
        <input
          ref={inputRef}
          className="dp-step-input"
          inputMode="numeric"
          aria-label={label}
          value={String(value).padStart(label === 'Minutes' ? 2 : 1, '0')}
          onChange={(e) => {
            const n = parseInt(e.target.value.replace(/\D/g, '') || '0', 10);
            onChange(max !== undefined ? Math.min(n, max) : n);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') { e.preventDefault(); onChange(value + (e.shiftKey ? 1 : step)); }
            if (e.key === 'ArrowDown') { e.preventDefault(); onChange(value - (e.shiftKey ? 1 : step)); }
          }}
          onFocus={(e) => e.target.select()}
        />
        <span className="dp-step-unit">{label === 'Hours' ? 'hr' : 'min'}</span>
      </div>
      <button type="button" className="dp-step" aria-label={`Increase ${label}`} onClick={() => onChange(value + step)}>+</button>
    </div>
  );

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`dp-trigger${open ? ' dp-trigger--open' : ''}`}
        aria-label={`${ariaLabel}: ${formatDuration(minutes)}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => (open ? close() : openPanel())}
        onKeyDown={(e) => { if (e.key === 'ArrowDown' && !open) { e.preventDefault(); openPanel(); } }}
      >
        <svg className="dp-trigger-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10 2h4" /><path d="M12 14l3-3" /><circle cx="12" cy="14" r="8" />
        </svg>
        {formatDuration(minutes)}
      </button>

      {open && createPortal(
        <div
          ref={panelRef}
          className="dp-panel"
          role="dialog"
          aria-label={ariaLabel}
          style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999, width: POPOVER_WIDTH }}
          onKeyDown={onPanelKey}
        >
          <div className="dp-head">
            <span className="dp-title">Duration</span>
            <span className="dp-ends">{dayjs(startISO).format('h:mm A')} → <strong>{endsAt.format('h:mm A')}</strong></span>
          </div>

          <div className="dp-steppers">
            {stepper('Hours', hours, (h) => setParts(Math.max(0, h), mins), 1, undefined, firstInputRef)}
            {stepper('Minutes', mins, (m) => {
              // Stepping minutes past 0 or 59 rolls into the hours.
              const total = hours * 60 + m;
              setParts(Math.floor(Math.max(0, total) / 60), Math.max(0, total) % 60);
            }, 5)}
          </div>

          <div className="dp-presets" role="group" aria-label="Quick durations">
            {PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                className={`dp-preset${p === draft ? ' dp-preset--on' : ''}`}
                onClick={() => setParts(Math.floor(p / 60), p % 60)}
              >{formatDuration(p)}</button>
            ))}
          </div>

          <input
            className="dp-type"
            placeholder="Or type: 90, 1:30, 1h 30m"
            aria-label="Type a duration"
            value={typed ?? ''}
            onChange={(e) => {
              setTyped(e.target.value);
              const p = parseDuration(e.target.value);
              if (p !== null) setDraft(p);
            }}
          />

          <div className="dp-foot">
            <button type="button" className="dp-cancel" onClick={() => close()}>Cancel</button>
            <button type="button" className="dp-set" onClick={() => commit()}>Set {formatDuration(draft)}</button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
