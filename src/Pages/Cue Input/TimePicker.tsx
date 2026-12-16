import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPopover } from './useAnchoredPopover';
import {
  formatClock, hhmmToMinutes, joinClock, minutesToHHMM, parseTimeText, splitClock, wrapDay,
} from './timeText';

const PANEL_WIDTH = 292;
const HOURS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
const NUDGES = [-15, -5, 5, 15];

// A clock-time cell. Shows "7:30 PM" as a pill; opens a glass panel with a
// type-anywhere field ("730p", "19:30"), hour and minute grids, an AM/PM
// switch and ±5/15 nudges. Nothing is saved until Set or Enter, so trying
// values doesn't ripple the rest of the sheet. Typing a digit on the closed
// pill opens the panel with that digit already entered.
export function TimePicker({
  value, onCommit, ariaLabel, label = 'Time', disabled, allowClear, defaultValue, onClose, className,
}: {
  value: string;                    // "HH:mm", or "" for no time
  onCommit: (v: string) => void;    // "HH:mm", or "" when cleared
  ariaLabel: string;
  label?: string;
  disabled?: boolean;
  allowClear?: boolean;
  defaultValue?: string;            // where the panel starts when value is ""
  onClose?: () => void;
  className?: string;
}) {
  const current = hhmmToMinutes(value);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<number>(current ?? hhmmToMinutes(defaultValue ?? '') ?? 12 * 60);
  const [text, setText] = useState('');
  const [seeded, setSeeded] = useState(false);
  const entryRef = useRef<HTMLInputElement>(null);

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) anchorRef.current?.focus();
    onClose?.();
  };
  const { anchorRef, panelRef, style } = useAnchoredPopover(PANEL_WIDTH, () => close(false), open);

  const openPanel = (seed?: string) => {
    if (disabled) return;
    const start = current ?? hhmmToMinutes(defaultValue ?? '') ?? 12 * 60;
    if (seed !== undefined) {
      setText(seed);
      setDraft(parseTimeText(seed, start) ?? start);
    } else {
      setText(current != null ? formatClock(current) : '');
      setDraft(start);
    }
    setSeeded(seed !== undefined);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const el = entryRef.current;
    if (!el) return;
    el.focus();
    if (seeded) el.setSelectionRange(el.value.length, el.value.length);
    else el.select();
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const invalid = text.trim() !== '' && parseTimeText(text, draft) === null;
  const { hour12, minute, pm } = splitClock(draft);

  const pick = (next: number) => {
    const t = wrapDay(next);
    setDraft(t);
    setText(formatClock(t));
  };

  const commit = () => {
    if (invalid) { entryRef.current?.focus(); return; }
    const v = minutesToHHMM(draft);
    if (v !== value) onCommit(v);
    close();
  };

  const clear = () => {
    if (value !== '') onCommit('');
    close();
  };

  const onPanelKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); commit(); }
  };

  const changed = current != null && draft !== current;

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`tp-trigger${open ? ' tp-trigger--open' : ''}${current == null ? ' tp-trigger--empty' : ''}${className ? ` ${className}` : ''}`}
        aria-label={`${ariaLabel}: ${current != null ? formatClock(current) : 'not set'}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => (open ? close() : openPanel())}
        onKeyDown={(e) => {
          if (open || e.metaKey || e.ctrlKey || e.altKey) return;
          if (/^[0-9]$/.test(e.key)) { e.preventDefault(); openPanel(e.key); }
          if (e.key === 'ArrowDown') { e.preventDefault(); openPanel(); }
        }}
      >
        {current != null ? (
          <>
            <span className="tp-trigger-time">{formatClock(current).split(' ')[0]}</span>
            <span className="tp-trigger-mer">{splitClock(current).pm ? 'PM' : 'AM'}</span>
          </>
        ) : (
          <span className="tp-trigger-placeholder">{disabled ? '—' : 'Set time'}</span>
        )}
      </button>

      {open && createPortal(
        <div
          ref={panelRef}
          className="tp-panel"
          role="dialog"
          aria-label={ariaLabel}
          style={style}
          onKeyDown={onPanelKey}
        >
          <div className="tp-head">
            <span className="tp-title">{label}</span>
            {changed && <span className="tp-was">was {formatClock(current!)}</span>}
          </div>

          <div className="tp-entry-row">
            <input
              ref={entryRef}
              className={`tp-entry${invalid ? ' tp-entry--bad' : ''}`}
              aria-label={`Type ${label.toLowerCase()}`}
              aria-invalid={invalid}
              placeholder="7:30 PM"
              value={text}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setText(e.target.value);
                const p = parseTimeText(e.target.value, draft);
                if (p !== null) setDraft(p);
              }}
              onBlur={() => { if (!invalid && text.trim() !== '') setText(formatClock(draft)); }}
              onKeyDown={(e) => {
                const step = e.shiftKey ? 1 : 5;
                if (e.key === 'ArrowUp') { e.preventDefault(); pick(draft + step); }
                if (e.key === 'ArrowDown') { e.preventDefault(); pick(draft - step); }
              }}
            />
            <div className="tp-mer" role="radiogroup" aria-label="AM or PM">
              {(['AM', 'PM'] as const).map((m) => {
                const on = (m === 'PM') === pm;
                return (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    className={`tp-mer-btn${on ? ' tp-mer-btn--on' : ''}`}
                    onClick={() => pick(joinClock(hour12, minute, m === 'PM'))}
                  >{m}</button>
                );
              })}
            </div>
          </div>
          <div className={`tp-hint${invalid ? ' tp-hint--bad' : ''}`} aria-live="polite">
            {invalid ? 'Try 7:45 PM, 745p or 19:45' : 'Type a time, or pick below'}
          </div>

          <div className="tp-section-label">Hour</div>
          <div className="tp-grid" role="group" aria-label="Hour">
            {HOURS.map((h) => (
              <button
                key={h}
                type="button"
                className={`tp-cell${h === hour12 ? ' tp-cell--on' : ''}`}
                aria-pressed={h === hour12}
                onClick={() => pick(joinClock(h, minute, pm))}
              >{h}</button>
            ))}
          </div>

          <div className="tp-section-label">Minute</div>
          <div className="tp-grid" role="group" aria-label="Minute">
            {MINUTES.map((m) => (
              <button
                key={m}
                type="button"
                className={`tp-cell${m === minute ? ' tp-cell--on' : ''}`}
                aria-pressed={m === minute}
                onClick={() => pick(joinClock(hour12, m, pm))}
              >:{String(m).padStart(2, '0')}</button>
            ))}
          </div>

          <div className="tp-nudges" role="group" aria-label="Nudge">
            {NUDGES.map((n) => (
              <button key={n} type="button" className="tp-nudge" onClick={() => pick(draft + n)}>
                {n > 0 ? `+${n}` : `−${-n}`} min
              </button>
            ))}
          </div>

          <div className="tp-foot">
            {allowClear && value !== '' && (
              <button type="button" className="tp-clear" onClick={clear}>Clear</button>
            )}
            <span className="tp-foot-spacer" />
            <button type="button" className="tp-cancel" onClick={() => close()}>Cancel</button>
            <button type="button" className="tp-set" onClick={commit} disabled={invalid}>
              Set {formatClock(draft)}
            </button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
