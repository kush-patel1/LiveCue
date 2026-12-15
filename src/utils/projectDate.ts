// Project dates are created from an <input type="date"> value ("2026-12-20")
// via `new Date("2026-12-20")`, which JavaScript parses as midnight UTC. Shown
// with toLocaleDateString() in the Americas that is the evening of the day
// before, so a Dec 20 show displays as Dec 19.
//
// projectCalendarDate returns local midnight of the calendar day the user
// actually picked. Dates already at local midnight (or with a time of day) are
// returned unchanged, so it is safe to call more than once.
export function projectCalendarDate(value: Date | string | number | null | undefined): Date {
  const d = value instanceof Date ? value : new Date(value ?? Date.now());
  if (isNaN(d.getTime())) return new Date();
  const isUtcMidnight =
    d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
  if (isUtcMidnight) return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return d;
}
