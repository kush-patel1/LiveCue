// Edits an operator makes to a cue sheet while the show is running, from the
// admin page. Every function takes the sheet in running order and returns the
// new sheet; nothing here touches Firestore.
//
// Timing follows the cue editor's rules (see cueTiming.ts): a cue's length is
// its source of truth, and changing one cue slides the cues after it.
//
// Skipped cues stay on the sheet (so they can be restored) but take no time:
// they sit at the end of the cue before them, and the cues after them start
// as if they weren't there.

import { Cue } from '../../Interfaces/Cue/Cue';
import { reflowAfterMove, rippleAfterEdit, moveTo, shiftBy, durationMs } from '../Cue Input/cueTiming';

const MIN = 60000;
const ms = (iso: string) => new Date(iso).getTime();

export const MIN_CUE_MINUTES = 1;

/** Fields an operator can change here. Live status is never touched. */
const EDITABLE: (keyof Cue)[] = ['cueNumber', 'title', 'startTime', 'endTime', 'fieldValues', 'skipped'];

export const isActive = (c: Cue) => !c.skipped;

export const renumber = (list: Cue[]): Cue[] =>
  list.map((c, i) => (c.cueNumber === i + 1 ? c : { ...c, cueNumber: i + 1 }));

/** Puts every skipped cue at the end of the active cue before it. */
export function pinSkipped(list: Cue[]): Cue[] {
  let lastEnd: number | null = null;
  return list.map((c) => {
    if (isActive(c)) { lastEnd = ms(c.endTime); return c; }
    if (lastEnd === null || ms(c.startTime) === lastEnd) return c;
    return moveTo(c, lastEnd);
  });
}

/** Copies times from `timed` (by id) onto `list`. */
function withTimes(list: Cue[], timed: Cue[]): Cue[] {
  const byId = new Map(timed.map((c) => [c.id, c]));
  return list.map((c) => {
    const t = byId.get(c.id);
    return t && (t.startTime !== c.startTime || t.endTime !== c.endTime)
      ? { ...c, startTime: t.startTime, endTime: t.endTime } : c;
  });
}

const finish = (list: Cue[]) => renumber(pinSkipped(list));

/** Slides every active cue after position `index` by `deltaMs`. */
function shiftAfter(list: Cue[], index: number, deltaMs: number): Cue[] {
  if (!deltaMs) return list;
  return list.map((c, i) => (i > index && isActive(c) ? shiftBy(c, deltaMs) : c));
}

/**
 * Moves a cue to where another one is. The active cues between the two spots
 * trade time slots (each keeps its length, planned breaks stay put); nothing
 * outside that range moves.
 */
export function moveCue(list: Cue[], activeId: string, overId: string): Cue[] | null {
  const from = list.findIndex((c) => c.id === activeId);
  const to = list.findIndex((c) => c.id === overId);
  if (from < 0 || to < 0 || from === to) return null;
  const after = [...list];
  const [moved] = after.splice(from, 1);
  after.splice(to, 0, moved);
  const retimed = reflowAfterMove(list.filter(isActive), after.filter(isActive));
  return finish(withTimes(after, retimed));
}

/** Changes a cue's length to `minutes`; later cues slide to match. */
export function setDuration(list: Cue[], index: number, minutes: number): Cue[] {
  const cue = list[index];
  if (!cue || !isActive(cue)) return list;
  const mins = Math.max(MIN_CUE_MINUTES, Math.round(minutes));
  const newEnd = new Date(ms(cue.startTime) + mins * MIN).toISOString();
  if (newEnd === cue.endTime) return list;
  const active = list.filter(isActive);
  const ai = active.findIndex((c) => c.id === cue.id);
  active[ai] = { ...cue, endTime: newEnd };
  return finish(withTimes(list, rippleAfterEdit(active, ai, cue.endTime, 'shift')));
}

/** Adds (or with a negative value removes) minutes from a cue's length. */
export function nudge(list: Cue[], index: number, deltaMinutes: number): Cue[] {
  const cue = list[index];
  if (!cue) return list;
  return setDuration(list, index, Math.round(durationMs(cue) / MIN) + deltaMinutes);
}

/**
 * Skips or restores a cue. Skipping pulls the cues after it earlier by its
 * length; restoring pushes them back and puts it at the end of the cue before.
 */
export function toggleSkip(list: Cue[], index: number): Cue[] {
  const cue = list[index];
  if (!cue) return list;
  const len = durationMs(cue);
  if (isActive(cue)) {
    const out = [...list];
    out[index] = { ...cue, skipped: true };
    return finish(shiftAfter(out, index, -len));
  }
  // pinSkipped already parked it at the previous active cue's end.
  const out = [...list];
  out[index] = { ...cue, skipped: false };
  return finish(shiftAfter(out, index, len));
}

/**
 * Inserts a new cue right after position `index`, starting when that cue ends.
 * The cues after it slide later by the new cue's length.
 */
export function insertAfter(
  list: Cue[], index: number, draft: { id: string; title: string; minutes: number; projectRef: string | undefined },
): Cue[] {
  let anchorEnd: number | null = null;
  for (let i = Math.min(index, list.length - 1); i >= 0; i--) {
    if (isActive(list[i])) { anchorEnd = ms(list[i].endTime); break; }
  }
  if (anchorEnd === null) anchorEnd = list[index + 1] ? ms(list[index + 1].startTime) : Date.now();
  const mins = Math.max(MIN_CUE_MINUTES, Math.round(draft.minutes));
  const cue: Cue = {
    id: draft.id,
    cueNumber: index + 2,
    title: draft.title,
    startTime: new Date(anchorEnd).toISOString(),
    endTime: new Date(anchorEnd + mins * MIN).toISOString(),
    projectRef: draft.projectRef,
    isLive: false,
    fieldValues: {},
  };
  const out = shiftAfter(list, index, mins * MIN);
  out.splice(index + 1, 0, cue);
  return finish(out);
}

export function setTitle(list: Cue[], index: number, title: string): Cue[] {
  const cue = list[index];
  if (!cue || cue.title === title) return list;
  const out = [...list];
  out[index] = { ...cue, title };
  return out;
}

export function setField(list: Cue[], index: number, fieldId: string, value: string): Cue[] {
  const cue = list[index];
  if (!cue || (cue.fieldValues[fieldId] || '') === value) return list;
  const out = [...list];
  out[index] = { ...cue, fieldValues: { ...cue.fieldValues, [fieldId]: value } };
  return out;
}

// ── Saving and undo ─────────────────────────────────────────────────────────

export type CuePatch = Partial<Pick<Cue, 'cueNumber' | 'title' | 'startTime' | 'endTime' | 'fieldValues' | 'skipped'>>;

export interface SheetChange {
  creates: Cue[];
  updates: { id: string; patch: CuePatch }[];
  deletes: string[];
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a as object).filter((k) => (a as any)[k]); // eslint-disable-line @typescript-eslint/no-explicit-any
    const kb = Object.keys(b as object).filter((k) => (b as any)[k]); // eslint-disable-line @typescript-eslint/no-explicit-any
    return ka.length === kb.length && ka.every((k) => (a as any)[k] === (b as any)[k]); // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  return (a ?? false) === (b ?? false) || (a ?? '') === (b ?? '');
}

function patchBetween(from: Cue, to: Cue): CuePatch | null {
  const patch: Record<string, unknown> = {};
  EDITABLE.forEach((k) => {
    if (!sameValue(from[k], to[k])) patch[k] = k === 'skipped' ? !!to[k] : to[k];
  });
  return Object.keys(patch).length ? (patch as CuePatch) : null;
}

/** The writes that turn `before` into `after`. */
export function diffSheets(before: Cue[], after: Cue[]): SheetChange {
  const prev = new Map(before.map((c) => [c.id, c]));
  const next = new Set(after.map((c) => c.id));
  const change: SheetChange = { creates: [], updates: [], deletes: [] };
  after.forEach((c) => {
    const p = prev.get(c.id);
    if (!p) { change.creates.push(c); return; }
    const patch = patchBetween(p, c);
    if (patch) change.updates.push({ id: c.id, patch });
  });
  before.forEach((c) => { if (!next.has(c.id)) change.deletes.push(c.id); });
  return change;
}

export const isEmptyChange = (c: SheetChange) => !c.creates.length && !c.updates.length && !c.deletes.length;

/**
 * What it takes to undo a change: for each cue it touched, how that cue was
 * before (null when the change created it).
 */
export interface UndoEntry {
  label: string;
  before: Map<string, Cue | null>;
}

export function undoEntryFor(label: string, before: Cue[], change: SheetChange): UndoEntry {
  const prev = new Map(before.map((c) => [c.id, c]));
  const map = new Map<string, Cue | null>();
  change.creates.forEach((c) => map.set(c.id, null));
  change.updates.forEach((u) => map.set(u.id, prev.get(u.id) ?? null));
  change.deletes.forEach((id) => map.set(id, prev.get(id) ?? null));
  return { label, before: map };
}

/**
 * The sheet with an undo applied to the current state. Only the cues the
 * original change touched are reverted, so edits made since to other cues
 * (or Next/Prev, which only change live status) are kept.
 */
export function applyUndo(current: Cue[], entry: UndoEntry): Cue[] {
  const out: Cue[] = [];
  const seen = new Set<string>();
  current.forEach((c) => {
    seen.add(c.id);
    if (!entry.before.has(c.id)) { out.push(c); return; }
    const was = entry.before.get(c.id);
    if (!was) return; // created by the change: remove it
    const restored: Cue = { ...c };
    EDITABLE.forEach((k) => { (restored as any)[k] = was[k]; }); // eslint-disable-line @typescript-eslint/no-explicit-any
    out.push(restored);
  });
  entry.before.forEach((was, id) => {
    if (was && !seen.has(id)) out.push({ ...was, isLive: false });
  });
  return out.sort((a, b) => a.cueNumber - b.cueNumber);
}

// ── Running order helpers ───────────────────────────────────────────────────

/** The next cue that will run after `index` (skipped cues don't). */
export function nextActiveIndex(list: Cue[], index: number): number {
  for (let i = index + 1; i < list.length; i++) if (isActive(list[i])) return i;
  return -1;
}

export function prevActiveIndex(list: Cue[], index: number): number {
  for (let i = index - 1; i >= 0; i--) if (isActive(list[i])) return i;
  return -1;
}
