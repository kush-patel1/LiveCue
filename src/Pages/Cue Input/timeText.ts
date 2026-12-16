// Clock-time helpers for the time picker. Times are minutes past midnight
// (0–1439) here and "HH:mm" strings at the edges, matching what the cue sheet
// stores on top of each cue's date.

export const MINUTES_PER_DAY = 24 * 60;

export const wrapDay = (m: number): number => ((Math.round(m) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;

export function hhmmToMinutes(v: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function minutesToHHMM(total: number): string {
  const t = wrapDay(total);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

/** 19:30 → { hour12: 7, minute: 30, pm: true } */
export function splitClock(total: number) {
  const t = wrapDay(total);
  const h24 = Math.floor(t / 60);
  return { hour12: h24 % 12 === 0 ? 12 : h24 % 12, minute: t % 60, pm: h24 >= 12 };
}

export function joinClock(hour12: number, minute: number, pm: boolean): number {
  return ((hour12 % 12) + (pm ? 12 : 0)) * 60 + minute;
}

/** 1170 → "7:30 PM" */
export function formatClock(total: number): string {
  const { hour12, minute, pm } = splitClock(total);
  return `${hour12}:${String(minute).padStart(2, '0')} ${pm ? 'PM' : 'AM'}`;
}

/**
 * Reads a typed time the way people type them into a run of show:
 * "7:30 PM", "7:30p", "730p", "7p", "19:30", "1930", "noon", "midnight".
 *
 * Without AM/PM, an hour of 0 or 13–23 is 24-hour time and a leading zero
 * ("07:30", "0730") means morning. A bare 1–11 keeps the AM/PM of
 * `refMinutes` (the time being edited), so changing 7:30 PM by typing "8"
 * gives 8:00 PM; a bare 12 is noon. Returns minutes past midnight, or null.
 */
export function parseTimeText(text: string, refMinutes?: number | null): number | null {
  const s = text.trim().toLowerCase().replace(/\s+/g, '').replace(/\./g, '');
  if (!s) return null;
  if (s === 'noon' || s === 'midday') return 12 * 60;
  if (s === 'midnight') return 0;

  const m = /^(\d{1,2})(?::?(\d{2}))?(a|am|p|pm)?$/.exec(s);
  if (!m) return null;
  const rawHour = m[1];
  const h = Number(rawHour);
  const min = m[2] !== undefined ? Number(m[2]) : 0;
  if (min > 59) return null;

  const mer = m[3];
  if (mer) {
    if (h < 1 || h > 12) return null;
    return joinClock(h, min, mer.startsWith('p'));
  }

  if (h > 23) return null;
  if (h === 0 || h >= 13) return h * 60 + min;
  if (rawHour.length === 2 && rawHour.startsWith('0')) return h * 60 + min;
  if (h === 12) return 12 * 60 + min;
  const refPm = refMinutes != null ? splitClock(refMinutes).pm : false;
  return joinClock(h, min, refPm);
}
