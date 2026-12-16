import { Cue } from '../../Interfaces/Cue/Cue';
import {
  moveCue, nudge, setDuration, toggleSkip, insertAfter, setTitle, setField,
  diffSheets, undoEntryFor, applyUndo, nextActiveIndex, prevActiveIndex,
} from './liveEdits';

const base = new Date(2026, 11, 16, 9, 0).getTime();
const at = (min: number) => new Date(base + min * 60000).toISOString();
const mk = (id: string, n: number, start: number, end: number, extra: Partial<Cue> = {}): Cue => ({
  id, cueNumber: n, title: id.toUpperCase(), startTime: at(start), endTime: at(end),
  projectRef: 'p', isLive: false, fieldValues: {}, ...extra,
});
// a 9:00–9:10, b 9:10–9:30, c 9:30–9:35, (break) d 9:45–10:00
const sheet = (): Cue[] => [
  mk('a', 1, 0, 10, { isLive: true, actualStartTime: at(0) }),
  mk('b', 2, 10, 30), mk('c', 3, 30, 35), mk('d', 4, 45, 60),
];
const times = (list: Cue[]) => list.map((c) => `${c.id}${c.cueNumber}:${(new Date(c.startTime).getTime() - base) / 60000}-${(new Date(c.endTime).getTime() - base) / 60000}`);

describe('moveCue', () => {
  it('swaps slots for the moved range and renumbers, keeping later cues', () => {
    const out = moveCue(sheet(), 'c', 'b')!;
    expect(times(out)).toEqual(['a1:0-10', 'c2:10-15', 'b3:15-35', 'd4:45-60']);
  });
  it('keeps live status', () => {
    const out = moveCue(sheet(), 'd', 'b')!;
    expect(out[0].isLive).toBe(true);
    expect(times(out)).toEqual(['a1:0-10', 'd2:10-25', 'b3:25-45', 'c4:55-60']);
  });
  it('returns null for no-op', () => {
    expect(moveCue(sheet(), 'b', 'b')).toBeNull();
  });
});

describe('nudge / setDuration', () => {
  it('+1 on the live cue pushes every later cue by a minute', () => {
    expect(times(nudge(sheet(), 0, 1))).toEqual(['a1:0-11', 'b2:11-31', 'c3:31-36', 'd4:46-61']);
  });
  it('-1 pulls later cues earlier', () => {
    expect(times(nudge(sheet(), 1, -1))).toEqual(['a1:0-10', 'b2:10-29', 'c3:29-34', 'd4:44-59']);
  });
  it('never goes below one minute', () => {
    expect(times(nudge(sheet(), 2, -10))).toEqual(['a1:0-10', 'b2:10-30', 'c3:30-31', 'd4:41-56']);
  });
  it('setDuration sets an exact length', () => {
    expect(times(setDuration(sheet(), 1, 5))).toEqual(['a1:0-10', 'b2:10-15', 'c3:15-20', 'd4:30-45']);
  });
});

describe('toggleSkip', () => {
  it('skipping pulls later cues earlier by its length, and restoring puts them back', () => {
    const skipped = toggleSkip(sheet(), 1);
    expect(skipped[1].skipped).toBe(true);
    expect(times(skipped)).toEqual(['a1:0-10', 'b2:10-30', 'c3:10-15', 'd4:25-40']);
    const restored = toggleSkip(skipped, 1);
    expect(restored[1].skipped).toBe(false);
    expect(times(restored)).toEqual(times(sheet()));
  });
  it('a restored cue starts where the cue before it now ends', () => {
    const s = toggleSkip(sheet(), 2); // skip c
    const n = nudge(s, 1, 5);         // b runs 5 longer
    const r = toggleSkip(n, 2);
    expect(times(r)).toEqual(['a1:0-10', 'b2:10-35', 'c3:35-40', 'd4:50-65']);
  });
  it('moving past a skipped cue ignores its time', () => {
    const s = toggleSkip(sheet(), 1); // skip b
    const out = moveCue(s, 'd', 'b')!;
    expect(out.map((c) => c.id)).toEqual(['a', 'd', 'b', 'c']);
    expect(times(out)).toEqual(['a1:0-10', 'd2:10-25', 'b3:25-45', 'c4:35-40']);
  });
});

describe('insertAfter', () => {
  it('starts when the anchor ends and pushes later cues', () => {
    const out = insertAfter(sheet(), 0, { id: 'n', title: 'New', minutes: 5, projectRef: 'p' });
    expect(times(out)).toEqual(['a1:0-10', 'n2:10-15', 'b3:15-35', 'c4:35-40', 'd5:50-65']);
    expect(out[1].isLive).toBe(false);
  });
  it('after the last cue', () => {
    const out = insertAfter(sheet(), 3, { id: 'n', title: '', minutes: 10, projectRef: 'p' });
    expect(times(out).slice(-1)).toEqual(['n5:60-70']);
  });
});

describe('diff and undo', () => {
  it('diff lists only editable changes', () => {
    const before = sheet();
    const after = nudge(setTitle(before, 2, 'Changed'), 0, 1);
    const change = diffSheets(before, after);
    expect(change.creates).toHaveLength(0);
    expect(change.updates.map((u) => u.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(change.updates[2].patch.title).toBe('Changed');
    expect(change.updates[0].patch).not.toHaveProperty('isLive');
  });
  it('fieldValues compare by content', () => {
    const before = sheet();
    expect(diffSheets(before, setField(before, 1, 'notes', '')).updates).toHaveLength(0);
    expect(diffSheets(before, setField(before, 1, 'notes', 'x')).updates[0].patch.fieldValues).toEqual({ notes: 'x' });
  });
  it('undo of an insert removes the new cue and restores times', () => {
    const before = sheet();
    const after = insertAfter(before, 0, { id: 'n', title: 'New', minutes: 5, projectRef: 'p' });
    const change = diffSheets(before, after);
    expect(change.creates.map((c) => c.id)).toEqual(['n']);
    const entry = undoEntryFor('insert', before, change);
    const undone = applyUndo(after, entry);
    expect(times(undone)).toEqual(times(before));
    expect(diffSheets(after, undone).deletes).toEqual(['n']);
  });
  it('undo keeps live changes made since (Next pressed)', () => {
    const before = sheet();
    const after = moveCue(before, 'c', 'b')!;
    const entry = undoEntryFor('move', before, diffSheets(before, after));
    const advanced = after.map((c) => ({ ...c, isLive: c.id === 'c', actualStartTime: c.id === 'c' ? at(11) : c.actualStartTime }));
    const undone = applyUndo(advanced, entry);
    expect(times(undone)).toEqual(times(before));
    expect(undone.find((c) => c.id === 'c')!.isLive).toBe(true);
  });
  it('undo of a skip clears the flag', () => {
    const before = sheet();
    const after = toggleSkip(before, 1);
    const undone = applyUndo(after, undoEntryFor('skip', before, diffSheets(before, after)));
    expect(undone[1].skipped).toBeFalsy();
    expect(diffSheets(after, undone).updates.find((u) => u.id === 'b')!.patch.skipped).toBe(false);
  });
});

describe('running order', () => {
  it('next/prev skip skipped cues', () => {
    const s = toggleSkip(sheet(), 1);
    expect(nextActiveIndex(s, 0)).toBe(2);
    expect(prevActiveIndex(s, 2)).toBe(0);
    expect(nextActiveIndex(s, 3)).toBe(-1);
  });
});
