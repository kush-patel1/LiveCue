import { formatClock, hhmmToMinutes, minutesToHHMM, parseTimeText, wrapDay } from './timeText';

const t = (h: number, m = 0) => h * 60 + m;
const PM_REF = t(19, 30);
const AM_REF = t(9, 0);

describe('parseTimeText', () => {
  it.each([
    ['7:30 PM', t(19, 30)], ['7:30pm', t(19, 30)], ['7:30 p.m.', t(19, 30)], ['730p', t(19, 30)],
    ['7p', t(19)], ['12am', t(0)], ['12:15 AM', t(0, 15)], ['12pm', t(12)], ['12:45p', t(12, 45)],
    ['11:59 pm', t(23, 59)], ['1 a', t(1)],
  ])('reads %s with AM/PM', (input, want) => {
    expect(parseTimeText(input, AM_REF)).toBe(want);
  });

  it.each([
    ['19:30', t(19, 30)], ['1930', t(19, 30)], ['0:05', t(0, 5)], ['00:00', t(0)], ['23:59', t(23, 59)],
    ['07:30', t(7, 30)], ['0730', t(7, 30)], ['13', t(13)],
  ])('reads %s as 24-hour time', (input, want) => {
    expect(parseTimeText(input, PM_REF)).toBe(want);
  });

  it('keeps the AM/PM of the time being edited for a bare 1–11', () => {
    expect(parseTimeText('8', PM_REF)).toBe(t(20));
    expect(parseTimeText('8:15', PM_REF)).toBe(t(20, 15));
    expect(parseTimeText('815', AM_REF)).toBe(t(8, 15));
    expect(parseTimeText('8')).toBe(t(8));
  });

  it('treats a bare 12 as noon', () => {
    expect(parseTimeText('12', AM_REF)).toBe(t(12));
    expect(parseTimeText('12:30', PM_REF)).toBe(t(12, 30));
  });

  it('reads words', () => {
    expect(parseTimeText('noon')).toBe(t(12));
    expect(parseTimeText('Midnight')).toBe(0);
  });

  it.each(['', '  ', '24:00', '7:60', '13pm', '0am', 'abc', '7:3', '12345', '7:30 xm'])('rejects %p', (input) => {
    expect(parseTimeText(input, PM_REF)).toBeNull();
  });
});

describe('clock helpers', () => {
  it('formats 12-hour times', () => {
    expect(formatClock(0)).toBe('12:00 AM');
    expect(formatClock(t(12, 5))).toBe('12:05 PM');
    expect(formatClock(t(19, 30))).toBe('7:30 PM');
  });

  it('round-trips HH:mm', () => {
    expect(hhmmToMinutes('07:05')).toBe(t(7, 5));
    expect(hhmmToMinutes('')).toBeNull();
    expect(hhmmToMinutes('25:00')).toBeNull();
    expect(minutesToHHMM(t(7, 5))).toBe('07:05');
  });

  it('wraps nudges around midnight', () => {
    expect(wrapDay(-5)).toBe(t(23, 55));
    expect(minutesToHHMM(t(23, 55) + 15)).toBe('00:10');
  });
});
