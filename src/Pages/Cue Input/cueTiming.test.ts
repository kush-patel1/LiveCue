import {
  reflowAfterMove, rippleAfterEdit, removeAt, retimedIds, projectTimesPatch, projectRuntimeMinutes,
  parseDuration, formatDuration, Timed,
} from './cueTiming';

// Cues on Dec 20 2026, local time, written as [id, "HH:mm", minutes].
const at = (hhmm: string, dayOffset = 0) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(2026, 11, 20 + dayOffset, h, m).toISOString();
};
const cue = (id: string, start: string, minutes: number): Timed => {
  const s = at(start);
  return { id, startTime: s, endTime: new Date(new Date(s).getTime() + minutes * 60000).toISOString() };
};
const hm = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const summary = (cues: Timed[]) => cues.map((c) => `${c.id} ${hm(c.startTime)}-${hm(c.endTime)}`);
const move = <T,>(list: T[], from: number, to: number) => {
  const out = [...list];
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x);
  return out;
};

describe('reflowAfterMove', () => {
  const sheet = [cue('A', '09:00', 30), cue('B', '09:30', 10), cue('C', '09:40', 20), cue('D', '10:00', 15)];

  it('swaps slots for the moved cue and the cues it passes, keeping each length', () => {
    expect(summary(reflowAfterMove(sheet, move(sheet, 2, 0)))).toEqual([
      'C 09:00-09:20', 'A 09:20-09:50', 'B 09:50-10:00', 'D 10:00-10:15',
    ]);
  });

  it('moves a cue down', () => {
    expect(summary(reflowAfterMove(sheet, move(sheet, 0, 2)))).toEqual([
      'B 09:00-09:10', 'C 09:10-09:30', 'A 09:30-10:00', 'D 10:00-10:15',
    ]);
  });

  it('leaves cues outside the moved range untouched (same objects)', () => {
    const out = reflowAfterMove(sheet, move(sheet, 1, 2));
    expect(out[0]).toBe(sheet[0]);
    expect(out[3]).toBe(sheet[3]);
    expect([...retimedIds(sheet, out)].sort()).toEqual(['B', 'C']);
  });

  it('keeps a planned break at its place in the timeline', () => {
    // 15 min break between B and C.
    const withBreak = [cue('A', '09:00', 30), cue('B', '09:30', 10), cue('C', '09:55', 20), cue('D', '10:15', 15)];
    expect(summary(reflowAfterMove(withBreak, move(withBreak, 2, 0)))).toEqual([
      'C 09:00-09:20', 'A 09:20-09:50', 'B 10:05-10:15', 'D 10:15-10:30',
    ]);
  });

  it('keeps the first cue start (the show start) when the first row is moved', () => {
    const out = reflowAfterMove(sheet, move(sheet, 0, 3));
    expect(hm(out[0].startTime)).toBe('09:00');
    expect(summary(out)[3]).toBe('A 09:45-10:15');
  });
});

describe('rippleAfterEdit', () => {
  const sheet = [cue('A', '09:00', 30), cue('B', '09:30', 10), cue('C', '09:50', 20)]; // 10 min gap before C

  it("shift: later cues slide by the edited cue's change, gaps kept", () => {
    const edited = [cue('A', '09:00', 45), sheet[1], sheet[2]];
    expect(summary(rippleAfterEdit(edited, 0, sheet[0].endTime, 'shift'))).toEqual([
      'A 09:00-09:45', 'B 09:45-09:55', 'C 10:05-10:25',
    ]);
  });

  it('shift: shortening pulls later cues earlier', () => {
    const edited = [cue('A', '09:00', 20), sheet[1], sheet[2]];
    expect(summary(rippleAfterEdit(edited, 0, sheet[0].endTime, 'shift'))).toEqual([
      'A 09:00-09:20', 'B 09:20-09:30', 'C 09:40-10:00',
    ]);
  });

  it('push: only overlapping cues move, and a gap absorbs the change', () => {
    const edited = [cue('A', '09:00', 35), sheet[1], sheet[2]];
    expect(summary(rippleAfterEdit(edited, 0, sheet[0].endTime, 'push'))).toEqual([
      'A 09:00-09:35', 'B 09:35-09:45', 'C 09:50-10:10',
    ]);
  });

  it('push: shortening leaves later cues where they are', () => {
    const edited = [cue('A', '09:00', 20), sheet[1], sheet[2]];
    expect(summary(rippleAfterEdit(edited, 0, sheet[0].endTime, 'push')).slice(1)).toEqual([
      'B 09:30-09:40', 'C 09:50-10:10',
    ]);
  });
});

describe('removeAt', () => {
  const sheet = [cue('A', '09:00', 30), cue('B', '09:30', 10), cue('C', '09:40', 20)];
  it('closes the gap when asked', () => {
    expect(summary(removeAt(sheet, 0, true))).toEqual(['B 09:00-09:10', 'C 09:10-09:30']);
  });
  it('keeps times otherwise', () => {
    expect(summary(removeAt(sheet, 1, false))).toEqual(['A 09:00-09:30', 'C 09:40-10:00']);
  });
});

describe('project times', () => {
  it('writes a duration that matches start and end', () => {
    const p = projectTimesPatch(new Date(at('09:00')), new Date(at('17:30')));
    expect(p.duration.getHours()).toBe(8);
    expect(p.duration.getMinutes()).toBe(30);
  });
  it('treats an end at or before the start as past midnight', () => {
    const p = projectTimesPatch(new Date(at('22:00')), new Date(at('01:00')));
    expect(p.endTime.toISOString()).toBe(at('01:00', 1));
    expect(projectRuntimeMinutes(new Date(at('22:00')), new Date(at('01:00')))).toBe(180);
  });
});

describe('duration text', () => {
  it.each([
    ['90', 90], ['90m', 90], ['1:30', 90], ['1h30', 90], ['1h 30m', 90], ['1.5h', 90], ['2h', 120], ['0', 0],
  ])('reads %s', (text, minutes) => expect(parseDuration(text)).toBe(minutes));
  it('rejects junk', () => expect(parseDuration('abc')).toBeNull());
  it('formats', () => {
    expect(formatDuration(45)).toBe('45m');
    expect(formatDuration(60)).toBe('1h');
    expect(formatDuration(95)).toBe('1h 35m');
  });
});
