// Cue sheet timing rules. Every cue's length (end − start) is its source of
// truth: moving, reordering or retiming a cue never changes another cue's
// length, only when it starts.

export interface Timed {
  id: string;
  startTime: string; // ISO
  endTime: string;   // ISO
}

const ms = (iso: string) => new Date(iso).getTime();
const iso = (t: number) => new Date(t).toISOString();

export const durationMs = (c: Timed): number => Math.max(0, ms(c.endTime) - ms(c.startTime));

/** Moves a cue to a new start time, keeping its length. */
export function moveTo<T extends Timed>(cue: T, startMs: number): T {
  return { ...cue, startTime: iso(startMs), endTime: iso(startMs + durationMs(cue)) };
}

export function shiftBy<T extends Timed>(cue: T, deltaMs: number): T {
  if (!deltaMs) return cue;
  return { ...cue, startTime: iso(ms(cue.startTime) + deltaMs), endTime: iso(ms(cue.endTime) + deltaMs) };
}

/**
 * Retimes a sheet after a drag-and-drop reorder. The timeline's slots stay
 * where they were: the first moved slot starts when it used to, each cue keeps
 * its own length, and any gap between two slots (a planned break) stays at
 * that position. Because the moved range holds the same cues, it ends exactly
 * when it did before — so only the cues between the old and new positions get
 * new times, and nothing before or after them moves.
 */
export function reflowAfterMove<T extends Timed>(before: T[], after: T[]): T[] {
  if (before.length !== after.length || before.length === 0) return after;
  let from = 0;
  while (from < after.length && before[from].id === after[from].id) from++;
  if (from === after.length) return after;
  let to = after.length - 1;
  while (to > from && before[to].id === after[to].id) to--;

  const out = [...after];
  let cursor = ms(before[from].startTime);
  for (let i = from; i <= to; i++) {
    const gap = i === from ? 0 : ms(before[i].startTime) - ms(before[i - 1].endTime);
    const start = cursor + gap;
    const moved = moveTo(after[i], start);
    out[i] = moved.startTime === after[i].startTime && moved.endTime === after[i].endTime ? after[i] : moved;
    cursor = ms(moved.endTime);
  }
  return out;
}

/**
 * After the cue at `index` has been retimed (its new times already in
 * `cues`), keeps the cues after it in step.
 *  - 'shift' (auto-timing on): every later cue moves by the same amount the
 *    edited cue's end moved, so the rest of the show (breaks included) slides
 *    along with it.
 *  - 'push' (auto-timing off): later cues only move when they'd overlap the
 *    cue before them; a gap absorbs the change and the cues after it stay put.
 */
export function rippleAfterEdit<T extends Timed>(
  cues: T[], index: number, previousEndISO: string, mode: 'shift' | 'push',
): T[] {
  const out = [...cues];
  if (index < 0 || index >= out.length - 1) return out;
  if (mode === 'shift') {
    const delta = ms(out[index].endTime) - ms(previousEndISO);
    if (!delta) return out;
    for (let i = index + 1; i < out.length; i++) out[i] = shiftBy(out[i], delta);
    return out;
  }
  for (let i = index + 1; i < out.length; i++) {
    const prevEnd = ms(out[i - 1].endTime);
    if (ms(out[i].startTime) >= prevEnd) break;
    out[i] = moveTo(out[i], prevEnd);
  }
  return out;
}

/**
 * Removes the cue at `index`. With auto-timing on the later cues move up so the
 * next cue takes the removed cue's start; otherwise they keep their times.
 */
export function removeAt<T extends Timed>(cues: T[], index: number, closeGap: boolean): T[] {
  const removed = cues[index];
  const out = cues.filter((_, i) => i !== index);
  if (!removed || !closeGap || index >= out.length) return out;
  const delta = ms(removed.startTime) - ms(out[index].startTime);
  for (let i = index; i < out.length; i++) out[i] = shiftBy(out[i], delta);
  return out;
}

/** The ids whose start or end differ between two versions of a sheet. */
export function retimedIds(before: Timed[], after: Timed[]): Set<string> {
  const prev = new Map(before.map((c) => [c.id, c]));
  const ids = new Set<string>();
  after.forEach((c) => {
    const p = prev.get(c.id);
    if (p && (p.startTime !== c.startTime || p.endTime !== c.endTime)) ids.add(c.id);
  });
  return ids;
}

// ── Project (show) start / end ──────────────────────────────────────────────

/** The project's `duration` field: hours and minutes on a placeholder date. */
export function durationAsDate(minutes: number): Date {
  const m = Math.max(0, Math.round(minutes));
  return new Date(0, 0, 0, Math.floor(m / 60), m % 60);
}

/**
 * The start, end and duration to write to a project doc. An end at or before
 * the start is taken to be past midnight (the next day).
 */
export function projectTimesPatch(start: Date, end: Date): { startTime: Date; endTime: Date; duration: Date } {
  let endMs = end.getTime();
  const startMs = start.getTime();
  while (endMs <= startMs) endMs += 24 * 60 * 60 * 1000;
  return {
    startTime: new Date(startMs),
    endTime: new Date(endMs),
    duration: durationAsDate((endMs - startMs) / 60000),
  };
}

/** Minutes between a project's start and end (past midnight counted). */
export function projectRuntimeMinutes(start: Date, end: Date): number {
  const p = projectTimesPatch(start, end);
  return Math.round((p.endTime.getTime() - p.startTime.getTime()) / 60000);
}

export function formatDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h === 0) return `${r}m`;
  return r ? `${h}h ${r}m` : `${h}h`;
}

/**
 * Reads a typed duration: "90", "90m", "1:30", "1h30", "1h 30m", "1.5h", "2h".
 * Returns minutes, or null when it can't be read.
 */
export function parseDuration(text: string): number | null {
  const s = text.trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d+):(\d{1,2})$/))) return Number(m[1]) * 60 + Number(m[2]);
  if ((m = s.match(/^(\d+(?:\.\d+)?)(?:m|min|mins|minutes?)?$/))) return Math.round(Number(m[1]));
  if ((m = s.match(/^(\d+(?:\.\d+)?)(?:h|hr|hrs|hours?)$/))) return Math.round(Number(m[1]) * 60);
  if ((m = s.match(/^(\d+)(?:h|hr|hrs|hours?)(\d+)(?:m|min|mins|minutes?)?$/))) return Number(m[1]) * 60 + Number(m[2]);
  return null;
}
