import { RefObject, useEffect, useState } from "react";
import { Cue } from "../../Interfaces/Cue/Cue";
import { IconChevronRight } from "../Icons/Icons";
import "./LiveCueMini.css";

/**
 * True while the element in `ref` is mostly out of view, whether it was
 * scrolled away horizontally (cue runway), vertically (phones), or clipped by
 * any scrolling ancestor. `key` re-attaches the observer when the element
 * changes (a new cue goes live).
 */
export function useOutOfView(ref: RefObject<HTMLElement | null>, key: unknown): boolean {
  const [out, setOut] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") { setOut(false); return; }
    const io = new IntersectionObserver(
      ([entry]) => setOut(entry.intersectionRatio < 0.35),
      { threshold: [0, 0.35, 0.6, 1] },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ref, key]);
  return out;
}

function fmt(secs: number) {
  const abs = Math.abs(Math.round(secs));
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true });
}

/**
 * The live cue, minimized into a glass row that slides in above the cues
 * when the live card has been scrolled out of view. Tapping it scrolls the
 * live card back into view.
 */
export function LiveCueMini({ cue, shown, remainingSecs, onJump, className }: {
  cue: Cue | null;
  shown: boolean;
  remainingSecs: number | null;
  onJump: () => void;
  className?: string;
}) {
  // Keep the last cue around while collapsing so the content doesn't blank out mid-animation.
  const [last, setLast] = useState<Cue | null>(cue);
  useEffect(() => { if (cue) setLast(cue); }, [cue]);
  const c = cue ?? last;
  const visible = shown && !!cue;
  const over = remainingSecs != null && remainingSecs < 0;

  return (
    <div className={`lcm-wrap${visible ? " lcm-wrap--shown" : ""} ${className || ""}`} aria-hidden={!visible}>
      <div className="lcm-clip">
        {c && (
          <button className="lcm-bar" onClick={onJump} tabIndex={visible ? 0 : -1} title="Show the live cue">
            <span className="lcm-dot" />
            <span className="lcm-tag">LIVE</span>
            <span className="lcm-num">{c.cueNumber}</span>
            <span className="lcm-title">{c.title || "Untitled"}</span>
            <span className="lcm-times">{fmtTime(c.startTime)} → {fmtTime(c.endTime)}</span>
            {remainingSecs != null && (
              <span className={`lcm-remaining${over ? " lcm-remaining--over" : ""}`}>
                {over ? `+${fmt(remainingSecs)} over` : `${fmt(remainingSecs)} left`}
              </span>
            )}
            <span className="lcm-jump" aria-hidden="true"><IconChevronRight size={16} /></span>
          </button>
        )}
      </div>
    </div>
  );
}
