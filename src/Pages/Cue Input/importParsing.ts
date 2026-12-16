import * as XLSX from 'xlsx';
import { CustomField } from '../../Interfaces/CustomField/CustomField';
import { projectCalendarDate } from '../../utils/projectDate';

// ─────────────────────────────────────────────────────────────────────────────
// Deterministic spreadsheet-import engine. No AI: columns are matched to cue
// fields by header synonyms + content sniffing, and the user confirms/fixes
// the mapping in the wizard before anything is imported.
// ─────────────────────────────────────────────────────────────────────────────

export interface SheetData {
  headers: string[]; // raw header row (may contain empty strings)
  rows: string[][];  // data rows, same width as headers
}

/** What a spreadsheet column maps to. */
export type MapTarget =
  | 'skip'
  | 'title'
  | 'startTime'
  | 'endTime'
  | 'duration'                     // minutes; fills the end time when it's missing
  | 'offset'                       // elapsed time from the show start ("T+0:05"); gives the start time
  | { field: string }              // existing cue-field id
  | { newField: string };          // label for a field to create

export interface ParsedCue {
  title: string;
  startTime: string; // "HH:MM" (or raw text if unparseable — flagged in review)
  endTime: string;
  fieldValues: Record<string, string>;
  /** Times the importer filled in itself (shown as "auto" in the review step). */
  inferred?: ('startTime' | 'endTime')[];
  /** Times written without AM/PM whose half of the day was chosen from the sheet's order. */
  meridiem?: ('startTime' | 'endTime')[];
}

export interface RowIssue {
  row: number;            // index into ParsedCue[]
  reasons: string[];
}

// ── Header normalization + synonyms ─────────────────────────────────────────

export function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]/g, '');
}

type BuiltinKey = 'title' | 'startTime' | 'endTime' | 'duration' | 'offset';

const BUILTIN_SYNONYMS: Record<BuiltinKey, string[]> = {
  // Ordered strongest-first: pass 1 of autoMapColumns tries synonyms in this
  // order, so a "Cue" column of text cue labels ("LX Q1") doesn't beat
  // "Description"/"Segment" just because it sits further left.
  title: ['title', 'cuetitle', 'cuename', 'segment', 'segmentname', 'segmenttitle', 'sessiontitle', 'description', 'agendaitem', 'program', 'programme', 'event', 'eventname', 'activity', 'whatshappening', 'topic', 'session', 'subject', 'content', 'performance', 'song', 'scene', 'itemname', 'item', 'act', 'name', 'what', 'cue'],
  startTime: ['start', 'starttime', 'starts', 'startat', 'begin', 'begins', 'from', 'timein', 'timestart', 'startclock', 'clocktime', 'time', 'times', 'timeslot', 'slot', 'when', 'clock', 'scheduled', 'go', 'gotime', 'in', 'heure', 'debut', 'inicio', 'beginn'],
  endTime: ['end', 'endtime', 'ends', 'endat', 'finish', 'finishes', 'to', 'timeout', 'timeend', 'until', 'stop', 'endclock', 'out', 'fin', 'ende', 'fim'],
  duration: ['duration', 'length', 'dur', 'runtime', 'runningtime', 'trt', 'mins', 'minutes', 'min', 'secs', 'seconds', 'hours', 'hrs', 'timeallotted', 'allotted', 'allottedtime', 'estduration', 'estimatedduration', 'plannedduration', 'segmentlength', 'len', 'dauer', 'duree'],
  offset: ['elapsed', 'elapsedtime', 'tplus', 'offset', 'cumulative', 'cumulativetime', 'runningclock', 'showclock', 'countup', 'fromstart', 'timefromstart'],
};

// Too generic to match as a word inside a longer header ("Time Allotted" is a
// duration, "Cue Number" is not a title) — these only count as exact matches.
const EXACT_ONLY = new Set(['time', 'times', 'cue', 'name', 'go', 'to', 'min', 'len', 'dur', 'act', 'from', 'clock', 'item', 'in', 'out', 'what', 'when', 'slot', 'fin', 'content', 'session', 'subject', 'secs', 'hours', 'hrs', 'trt', 'offset']);

// Extra aliases for the well-known default fields, applied only when the
// project actually has a field with that id ("Speaker" column → Presenter).
const FIELD_SYNONYMS: Record<string, string[]> = {
  presenter: ['speaker', 'speakers', 'host', 'talent', 'mc', 'emcee', 'who', 'performer'],
  location: ['room', 'venue', 'stage', 'place', 'where', 'area'],
  notes: ['note', 'comments', 'comment', 'remarks', 'details'],
  avMedia: ['av', 'media', 'video', 'visuals', 'screen', 'slides', 'playback'],
  audioSource: ['audio', 'sound', 'music', 'mic', 'mics'],
  lighting: ['lights', 'light', 'lx'],
};

// ── Time parsing ─────────────────────────────────────────────────────────────

export interface ParsedTime {
  /** "HH:MM", 24-hour. */
  time: string;
  /**
   * True when the cell didn't say whether it was AM or PM ("6:30", "11:00"),
   * so the hour could be either. buildCues settles these from the order of
   * the sheet; "18:30", "6:30 PM", "06:30:00" and Excel time values are not.
   */
  ambiguous: boolean;
  /** Written the 24-hour way ("18:30", "06:30:00", "1930", "19h30") — evidence the whole sheet is 24-hour. */
  h24?: boolean;
}

export interface TimeParseOptions {
  /**
   * Also read 3–4 digit military times with no separator ("1930", "0715").
   * Only safe inside a column already known to hold times — elsewhere "1930"
   * is as likely a year or a cue number.
   */
  compact?: boolean;
}

// Time-zone tags and hedges people put next to times ("7:00 PM ET",
// "~7:30", "8:00pm*", "approx. 9", "7:00 (EST)").
const TZ = '(?:[ECMPA][SD]?T|GMT|UTC|BST|CES?T|EES?T|AES?T|IST|HST|AKS?T|Z)';
const TZ_SUFFIX = new RegExp(`\\s*(?:\\(\\s*${TZ}\\s*\\)|${TZ})$`, 'i');

/** Strip hedges, time-zone tags, "hrs" and stray punctuation around a time. */
function cleanTimeText(raw: string): string {
  let s = (raw || '').replace(/[   ]/g, ' ').trim().replace(/\s+/g, ' ');
  s = s.replace(/^(?:~|≈|±|@|at\s+|approx\.?\s*|approximately\s+|ca\.?\s+|circa\s+|est\.?\s+|about\s+)/i, '');
  s = s.replace(/\s*(?:\*+|†|\?|\(approx\.?\)|\(est\.?\)|ish|sharp)$/i, '').trim();
  s = s.replace(TZ_SUFFIX, '').trim();
  s = s.replace(/\s*(?:hrs|hours|uhr)\.?$/i, '').trim(); // "1930 hrs", "19:30 Uhr"
  return s;
}

const MERIDIEM = /\s*([ap])\.?\s*(?:m\.?)?$/i;

function to24(h: number, ap: string): number {
  const p = ap.toLowerCase() === 'p';
  if (p && h !== 12) return h + 12;
  if (!p && h === 12) return 0;
  return h;
}

const hhmm = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

/**
 * Parse a cell into a time of day, noting whether its AM/PM was unstated.
 * Returns null when the cell isn't a time.
 */
export function parseTimeDetailed(raw: string, opts: TimeParseOptions = {}): ParsedTime | null {
  let s = cleanTimeText(raw);
  if (!s) return null;

  const lower = s.toLowerCase();
  if (/^(?:12(?::00)?\s*)?(?:noon|midday)$/.test(lower)) return { time: '12:00', ambiguous: false };
  if (/^(?:12(?::00)?\s*)?midnight$/.test(lower)) return { time: '00:00', ambiguous: false };

  // Date + time from Excel or an export ("12/20/2026 6:30 PM",
  // "2026-12-20 18:30:00", "2026-12-20T18:30:00Z") — keep the time part.
  // Exports write 24-hour times, so a bare "06:30" here is 6:30 AM.
  let fromDateTime = false;
  const dt = s.match(/^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})[T ,]+(.+)$/i);
  if (dt) {
    s = dt[1].replace(/(\.\d+)?(z|[+-]\d{2}:?\d{2})?$/i, '').trim();
    fromDateTime = true;
  }

  // "6:30 PM", "06:30:00 pm", "6.30pm", "6:30p", "6:30 p.m."
  let m = s.match(/^(\d{1,2})[:.](\d{2})(?::(\d{2}))?\s*([ap])\.?\s*(?:m\.?)?$/i);
  if (m) {
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h < 1 || h > 12 || min > 59) return null;
    return { time: hhmm(to24(h, m[4]), min), ambiguous: false };
  }

  // "18:30", "6:30", "06:30:00"
  m = s.match(/^(\d{1,2})[:.](\d{2})(?::(\d{2}))?$/);
  if (m) {
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h > 23 || min > 59 || (m[3] && parseInt(m[3], 10) > 59)) return null;
    // A time written with seconds is machine output (Excel, Google Sheets),
    // which is 24-hour; so is anything with a 0 or 13–23 hour.
    const ambiguous = !fromDateTime && !m[3] && h >= 1 && h <= 12;
    return { time: hhmm(h, min), ambiguous, h24: !ambiguous };
  }

  // "6 PM", "12am", "6p", "730pm", "1130 a.m."
  m = s.match(/^(\d{1,4})\s*([ap])\.?\s*(?:m\.?)?$/i);
  if (m) {
    const digits = m[1];
    const h = parseInt(digits.length <= 2 ? digits : digits.slice(0, -2), 10);
    const min = digits.length <= 2 ? 0 : parseInt(digits.slice(-2), 10);
    if (h < 1 || h > 12 || min > 59) return null;
    return { time: hhmm(to24(h, m[2]), min), ambiguous: false };
  }

  // French / European "19h30", "19h", "7h45"
  m = s.match(/^(\d{1,2})\s*h\s*(\d{2})?$/i);
  if (m) {
    const h = parseInt(m[1], 10);
    const min = m[2] ? parseInt(m[2], 10) : 0;
    if (h > 23 || min > 59) return null;
    return { time: hhmm(h, min), ambiguous: false, h24: true };
  }

  // Military "1930", "0715", "730" — only where the column is known to be times.
  if (opts.compact) {
    m = s.match(/^(\d{1,2})(\d{2})$/);
    if (m && s.length >= 3) {
      const h = parseInt(m[1], 10);
      const min = parseInt(m[2], 10);
      if (h > 23 || min > 59) return null;
      return { time: hhmm(h, min), ambiguous: false, h24: true };
    }
  }

  // Excel serial that slipped through as text: a day fraction ("0.775" =
  // 6:36 PM) or a full date-time serial ("46376.770833").
  m = s.match(/^(\d{5})?(\.\d+)$/) || s.match(/^(0)(\.\d+)$/);
  if (m) {
    const secs = Math.round(parseFloat(`0${m[2]}`) * 86400);
    const totalMin = Math.floor(secs / 60) % 1440;
    return { time: hhmm(Math.floor(totalMin / 60), totalMin % 60), ambiguous: false, h24: true };
  }

  return null;
}

/** Parse a cell into "HH:MM" (24h), or null if it isn't a time of day. */
export function parseTimeOfDay(raw: string, opts: TimeParseOptions = {}): string | null {
  return parseTimeDetailed(raw, opts)?.time ?? null;
}

/**
 * Parse a start–end range in a single cell: "6:00 PM - 6:30 PM", "6:00–6:30pm",
 * "18:00 to 18:30". A trailing am/pm on the end time applies to a bare start
 * ("6:00-6:30 PM" → 18:00–18:30).
 */
export function parseTimeRangeDetailed(raw: string): { start: ParsedTime; end: ParsedTime } | null {
  const s = cleanTimeText(raw);
  if (!s) return null;
  const parts = s.split(/\s*(?:–|—|-|\bto\b|\buntil\b|\btil\b|\bthru\b|\bthrough\b)\s*/i).filter(Boolean);
  if (parts.length !== 2) return null;
  // "6-6:30" / "7:15-9": a bare hour on one side is a time when the other
  // side is clearly one.
  const bare = (p: string) => /^\d{1,2}$/.test(p) && parseInt(p, 10) <= 23;
  const clock = (p: string) => /[:.h]\d{2}/i.test(p);
  if (bare(parts[1]) && clock(parts[0])) parts[1] = `${parts[1]}:00`;
  if (bare(parts[0]) && clock(parts[1]) && !MERIDIEM.test(parts[1])) parts[0] = `${parts[0]}:00`;
  const end = parseTimeDetailed(parts[1]);
  if (!end) return null;
  const endSuffix = parts[1].match(MERIDIEM);
  // A bare-hour start only means a time when the end carries am/pm ("6-7 PM");
  // otherwise "1-2" is just numbers.
  const bareHour: ParsedTime | null = endSuffix && /^\d{1,2}$/.test(parts[0]) && parseInt(parts[0], 10) <= 23
    ? { time: hhmm(parseInt(parts[0], 10), 0), ambiguous: true }
    : null;
  let start = parseTimeDetailed(parts[0]) ?? bareHour;
  if (!start) return null;
  const startHasSuffix = MERIDIEM.test(parts[0]);
  if (endSuffix && !startHasSuffix) {
    const withSuffix = parseTimeDetailed(`${parts[0].includes(':') || parts[0].includes('.') ? parts[0] : `${parts[0]}:00`} ${endSuffix[1]}m`);
    // Use the end's am/pm unless that would put the start after the end
    // ("11:30-12:30 PM" is 11:30 AM, not 11:30 PM).
    if (withSuffix && withSuffix.time <= end.time) start = withSuffix;
    else if (withSuffix) start = { time: start.time, ambiguous: false };
  }
  return { start, end };
}

export function parseTimeRange(raw: string): { start: string; end: string } | null {
  const r = parseTimeRangeDetailed(raw);
  return r ? { start: r.start.time, end: r.end.time } : null;
}

/** How a duration column writes its values. */
export interface DurationOptions {
  /** Unit for a bare number ("5"). Default minutes. */
  unit?: 'minutes' | 'seconds' | 'hours';
  /** What "5:30" means: hours:minutes (default) or minutes:seconds. */
  colon?: 'hm' | 'ms';
}

/**
 * Parse a duration cell into whole minutes: "5", "5 min", "1h 30m", "1:30",
 * "00:05:00", "90 sec", "5m 30s", "~10 min", "5–10 min" (the longer end).
 * Anything with seconds rounds to the nearest minute, but never down to 0.
 */
export function parseDuration(raw: string, opts: DurationOptions = {}): number | null {
  let s = (raw || '').replace(/[   ]/g, ' ').trim().toLowerCase();
  s = s.replace(/^(?:~|≈|approx\.?\s*|approximately\s+|ca\.?\s+|about\s+|est\.?\s+)/, '')
    .replace(/\s*(?:\*+|\(approx\.?\)|approx\.?|ish)$/, '').trim();
  if (!s) return null;
  const done = (secs: number) => (secs > 0 ? Math.max(1, Math.round(secs / 60)) : 0);

  // A range ("5-10 min", "5 to 10 minutes"): plan for the longer end.
  const range = s.match(/^(\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?)\s*(.*)$/);
  if (range) return parseDuration(`${range[2]} ${range[3]}`.trim(), opts);

  const unitSecs = opts.unit === 'seconds' ? 1 : opts.unit === 'hours' ? 3600 : 60;
  // Bare number. A long decimal under 1 is an Excel day fraction (0.00347 = 5 min).
  let m = s.match(/^(\d*\.?\d+)$/);
  if (m) {
    const v = parseFloat(m[1]);
    if (v < 1 && /\.\d{4,}$/.test(m[1])) return done(v * 86400);
    return done(v * unitSecs);
  }

  // Unit words, in any combination: "1h 30m", "1 hr 30 min", "5m 30s", "90 sec", "1.5 hrs", "5'", "30\"".
  const unitRe = /(\d*\.?\d+)\s*(hours?|hrs?|h|minutes?|mins?|m|'|’|seconds?|secs?|s|"|”)/g;
  const stripped = s.replace(unitRe, '').replace(/[\s,]+|and/g, '');
  if (!stripped && unitRe.test(s)) {
    unitRe.lastIndex = 0;
    let secs = 0;
    let part: RegExpExecArray | null;
    while ((part = unitRe.exec(s))) {
      const v = parseFloat(part[1]);
      const u = part[2];
      if (/^h/.test(u)) secs += v * 3600;
      else if (/^(s|"|”)/.test(u)) secs += v;
      else secs += v * 60;
    }
    return done(secs);
  }

  m = s.match(/^(\d+)\s*h\s*(\d{1,2})$/); // "1h30"
  if (m) return done(parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60);
  m = s.match(/^(\d{1,3}):(\d{2}):(\d{2})$/); // h:mm:ss
  if (m) return done(parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10));
  m = s.match(/^(\d{1,3}):(\d{2})$/); // h:mm, or m:ss in a column that uses it
  if (m) {
    const a = parseInt(m[1], 10);
    const b = parseInt(m[2], 10);
    if (b > 59) return null;
    return done(opts.colon === 'ms' ? a * 60 + b : a * 3600 + b * 60);
  }
  return null;
}

/** Placeholder text that means "no time yet" ("TBD", "—", "n/a"). Treated as blank. */
export function isPlaceholder(raw: string): boolean {
  return /^(?:tbd|tba|tbc|t\.b\.d\.?|n\/?a|none|pending|varies|-+|–|—|\?+|x|\.+)$/i.test((raw || '').trim());
}

const toMin = (hhmm: string) => parseInt(hhmm.slice(0, 2), 10) * 60 + parseInt(hhmm.slice(3, 5), 10);
const fromMin = (min: number) => {
  const t = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};

/** True when end-before-start is really a cue that runs past midnight (23:30 → 00:15). */
export function crossesMidnight(start: string, end: string): boolean {
  return end < start && toMin(start) - toMin(end) >= 12 * 60;
}

/** Fraction of non-empty cells in a column that parse as times. */
function timeRatio(rows: string[][], col: number): number {
  let nonEmpty = 0;
  let parsed = 0;
  for (const row of rows) {
    const cell = (row[col] || '').trim();
    if (!cell || isPlaceholder(cell)) continue;
    nonEmpty++;
    if (parseTimeOfDay(cell) || parseTimeRange(cell)) parsed++;
  }
  return nonEmpty === 0 ? 0 : parsed / nonEmpty;
}

/** Fraction of non-empty cells matching `test` (placeholders like "TBD" ignored). */
function cellRatio(rows: string[][], col: number, test: (cell: string) => boolean): number {
  let nonEmpty = 0;
  let hits = 0;
  for (const row of rows) {
    const cell = (row[col] || '').trim();
    if (!cell || isPlaceholder(cell)) continue;
    nonEmpty++;
    if (test(cell)) hits++;
  }
  return nonEmpty === 0 ? 0 : hits / nonEmpty;
}

/** "1930", "0715" — military times with no colon. */
const isCompactTime = (cell: string) => /^\d{3,4}$/.test(cell) && parseTimeOfDay(cell, { compact: true }) !== null;

/** "5 min", "90 sec", "1h 30m" — durations that say their unit, so can't be clock times. */
const isUnitDuration = (cell: string) =>
  /\d\s*(?:h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?|'|’|"|”)\b|\d\s*['’"”]/i.test(cell) &&
  !parseTimeOfDay(cell) && !parseTimeRange(cell) && parseDuration(cell) !== null;

/**
 * True when a column counts up from zero ("0:00, 0:05, 0:12…") — elapsed time
 * from the start of the show, not a clock time or a per-cue length.
 */
function isCumulative(rows: string[][], col: number, colon: 'hm' | 'ms' = 'hm'): boolean {
  const vals: number[] = [];
  for (const row of rows) {
    const cell = (row[col] || '').trim();
    if (!cell || isPlaceholder(cell)) continue;
    const v = parseDuration(cell, { colon });
    if (v === null) return false;
    vals.push(v);
  }
  if (vals.length < 3 || vals[0] !== 0) return false;
  for (let i = 1; i < vals.length; i++) if (vals[i] < vals[i - 1]) return false;
  return vals[vals.length - 1] > 0;
}

/** Fraction of non-empty cells that are plain numbers ("1", "2", "1.5", "#3"). */
function numericRatio(rows: string[][], col: number): number {
  let nonEmpty = 0;
  let numeric = 0;
  for (const row of rows) {
    const cell = (row[col] || '').trim();
    if (!cell) continue;
    nonEmpty++;
    if (/^#?\d+(\.\d+)?[a-z]?$/i.test(cell)) numeric++;
  }
  return nonEmpty === 0 ? 0 : numeric / nonEmpty;
}

/** Split a raw header into lowercase words ("StartTime (EST)" → start, time, est). */
function headerTokens(h: string): string[] {
  return h
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// ── Auto-mapping ─────────────────────────────────────────────────────────────

/**
 * Propose a mapping for every column: header synonyms first (exact, then
 * whole-word), then content sniffing for the time columns, then "create new
 * field" for anything left with a header, "skip" otherwise.
 */
export function autoMapColumns(sheet: SheetData, fields: CustomField[]): MapTarget[] {
  const n = sheet.headers.length;
  const targets: MapTarget[] = new Array(n).fill('skip');
  const taken = new Set<string>(); // 'title' | 'startTime' | 'endTime' | 'duration' | field ids

  const norm = sheet.headers.map(normalizeHeader);
  const tokens = sheet.headers.map(headerTokens);

  // A "Cue #" / "No." column full of numbers is the sheet's own numbering —
  // LiveCue numbers cues itself, so never treat it as the title.
  const numericCol = sheet.headers.map((_, col) => numericRatio(sheet.rows, col) >= 0.8);
  // A column whose cells are mostly times is never a title/text field.
  const timeCol = sheet.headers.map((_, col) => timeRatio(sheet.rows, col) >= 0.6);
  // Military times ("1930") look numeric, but a Start/End header vouches for them.
  const compactCol = sheet.headers.map((_, col) => cellRatio(sheet.rows, col, isCompactTime) >= 0.8);
  // "5 min" / "90 sec" cells are lengths even under a "Time" header.
  const durLikeCol = sheet.headers.map((_, col) => cellRatio(sheet.rows, col, isUnitDuration) >= 0.6);

  type Candidate = { key: string; target: MapTarget; names: string[] };
  // Existing-field labels win over the generic built-ins so a project field
  // literally named "Description" doesn't lose its column to the title heuristic.
  const candidates: Candidate[] = [
    ...fields.map((f) => ({
      key: `field:${f.id}`,
      target: { field: f.id } as MapTarget,
      names: [
        normalizeHeader(f.label),
        normalizeHeader(f.id),
        ...(FIELD_SYNONYMS[f.id] || []),
      ].filter(Boolean),
    })),
    { key: 'title', target: 'title', names: BUILTIN_SYNONYMS.title },
    { key: 'duration', target: 'duration', names: BUILTIN_SYNONYMS.duration },
    { key: 'offset', target: 'offset', names: BUILTIN_SYNONYMS.offset },
    { key: 'startTime', target: 'startTime', names: BUILTIN_SYNONYMS.startTime },
    { key: 'endTime', target: 'endTime', names: BUILTIN_SYNONYMS.endTime },
  ];

  const fits = (c: Candidate, col: number): boolean => {
    if (c.key === 'title' && (numericCol[col] || timeCol[col] || durLikeCol[col])) return false;
    if ((c.key === 'startTime' || c.key === 'endTime') && numericCol[col] && !timeCol[col] && !compactCol[col]) return false;
    if ((c.key === 'startTime' || c.key === 'endTime') && durLikeCol[col] && !timeCol[col]) return false;
    // "Start Date" / "End Date" hold calendar dates, not clock times — the
    // whole-word match on "start"/"end" must not claim them.
    if ((c.key === 'startTime' || c.key === 'endTime') && tokens[col].includes('date') && !timeCol[col]) return false;
    return true;
  };

  // Pass 1: exact normalized match. Synonyms are tried in priority order (then
  // columns left to right), so the strongest header wins, not the leftmost.
  for (const c of candidates) {
    if (taken.has(c.key)) continue;
    outer: for (const syn of c.names) {
      for (let col = 0; col < n; col++) {
        if (targets[col] !== 'skip' || !norm[col] || !fits(c, col)) continue;
        if (norm[col] === syn) {
          targets[col] = c.target;
          taken.add(c.key);
          break outer;
        }
      }
    }
  }

  // Pass 2: whole-word match ("Scheduled Start (EST)" → start), or a longer
  // synonym contained in the header ("Speakers" → speaker). Plain substring
  // matching misfired on headers like "Vendor" (end) and "Contact" (act).
  //
  // Round A only accepts the synonym as the header's last word (its head noun,
  // ignoring a "(EST)"-style suffix), so "Session Title" beats an earlier
  // "Event Type" for the title; round B is the looser any-word match.
  const headTokens = sheet.headers.map((h) => headerTokens(h.replace(/\([^)]*\)/g, ' ')));
  for (const round of ['head', 'any'] as const) {
    for (const c of candidates) {
      if (taken.has(c.key)) continue;
      for (let col = 0; col < n; col++) {
        if (targets[col] !== 'skip' || norm[col].length < 2 || !fits(c, col)) continue;
        const hit = c.names.some((syn) => round === 'head'
          ? !EXACT_ONLY.has(syn) && headTokens[col][headTokens[col].length - 1] === syn
          : (!EXACT_ONLY.has(syn) && tokens[col].includes(syn)) ||
            (syn.length >= 6 && norm[col].includes(syn)));
        if (hit) {
          targets[col] = c.target;
          taken.add(c.key);
          break;
        }
      }
    }
  }

  // Pass 3: content sniffing — unmatched columns that are mostly times become
  // start/end (in left-to-right order), since time headers are often junk.
  // A sniffed end column must actually read as ends (mostly at/after the start
  // on the same row), and isn't needed when a duration column already gives
  // the end — otherwise a "Call Time" column next to Start + Duration became
  // the end time and every cue was flagged end-before-start.
  const looksLikeEnds = (col: number): boolean => {
    const startCol = targets.indexOf('startTime');
    if (startCol === -1) return false;
    let compared = 0;
    let ok = 0;
    for (const row of sheet.rows) {
      const s = parseTimeDetailed(row[startCol] || '', { compact: compactCol[startCol] });
      const e = parseTimeDetailed(row[col] || '');
      if (!s || !e) continue;
      compared++;
      // An end is within 12 hours after its start (past midnight included);
      // a time with no AM/PM gets either reading.
      const fwd = (a: number, b: number) => (((b - a) % 1440) + 1440) % 1440;
      const sm = toMin(s.time);
      const em = toMin(e.time);
      if (fwd(sm, em) <= 720 || (e.ambiguous && fwd(sm, em + 720) <= 720) || (s.ambiguous && fwd(sm + 720, em) <= 720)) ok++;
    }
    return compared > 0 && ok / compared >= 0.8;
  };

  // Lengths that say their unit ("5 min") are durations whatever the header.
  if (!taken.has('duration')) {
    const col = targets.findIndex((t, c) => t === 'skip' && durLikeCol[c]);
    if (col !== -1) { targets[col] = 'duration'; taken.add('duration'); }
  }

  // A length column that counts up from zero ("Running Time: 0:00, 0:05,
  // 0:12") is elapsed time from the show start, which gives each cue's start.
  // An explicit start column still wins; the elapsed time then fills gaps.
  if (!taken.has('offset')) {
    // A column plainly headed "Duration" / "Length" / "Mins" is per-cue even
    // if its numbers happen to rise (0, 5, 10, 15).
    const perCue = (c: number) => /duration|length|dur|mins?|minutes|secs?|seconds|allotted/.test(norm[c]);
    const col = targets.findIndex((t, c) => !perCue(c) && (t === 'duration' || (t === 'skip' && timeCol[c] && !taken.has('startTime'))) && isCumulative(sheet.rows, c));
    if (col !== -1) {
      if (targets[col] === 'duration') taken.delete('duration');
      targets[col] = 'offset';
      taken.add('offset');
    }
  }

  if (!taken.has('startTime') || !taken.has('endTime')) {
    for (let col = 0; col < n; col++) {
      if (targets[col] !== 'skip' || !timeCol[col]) continue;
      if (!taken.has('startTime')) {
        targets[col] = 'startTime';
        taken.add('startTime');
      } else if (!taken.has('endTime') && !taken.has('duration')) {
        if (!looksLikeEnds(col)) continue;
        targets[col] = 'endTime';
        taken.add('endTime');
      } else break;
    }
  }

  // Pass 4: leftover columns with a real header → propose a new field, unless
  // it's the sheet's own cue numbering, which LiveCue regenerates.
  for (let col = 0; col < n; col++) {
    if (targets[col] !== 'skip' || !sheet.headers[col].trim()) continue;
    const isNumbering = numericCol[col] && /^(cue|no|num|number|#|cueno|cuenumber|cuenum|item|itemno|row|seq|order|)$/.test(norm[col]);
    if (!isNumbering) targets[col] = { newField: sheet.headers[col].trim() };
  }

  return targets;
}

// ── Reading times the way the sheet meant them ───────────────────────────────

/** Forward distance on the clock from a to b, in minutes (0–1439). */
const fwd = (a: number, b: number) => (((b - a) % 1440) + 1440) % 1440;
/** Distance on the clock either way, in minutes (0–720). */
const near = (a: number, b: number) => Math.min(fwd(a, b), fwd(b, a));

/** The two readings of a time with no AM/PM ("6:30" → 06:30 or 18:30). */
function readings(t: ParsedTime): number[] {
  const m = toMin(t.time);
  return t.ambiguous ? [m, (m + 720) % 1440] : [m];
}

/**
 * Settle times written without AM/PM ("6:00, 6:30 … 12:30, 1:00") from the
 * order of the sheet: each start is read as the half of the day closest to
 * the cue before it, and each end as the first reading at or after its own
 * start. The first cue is read against the first time in the sheet that does
 * say AM/PM, else the show's start, else — for a sheet with no clue at all —
 * 1:00–6:59 is taken as PM (an evening "6:00 Doors", not 6 AM).
 *
 * Sheets written in 24-hour time (any "18:30", "00:15" or Excel time value)
 * are left as they are.
 */
function resolveMeridiem(
  rows: { cue: ParsedCue; start: ParsedTime | null; end: ParsedTime | null }[],
  showStart?: string,
): void {
  const all = rows.flatMap((r) => [r.start, r.end]).filter((t): t is ParsedTime => !!t);
  if (!all.some((t) => t.ambiguous) || all.some((t) => t.h24)) return;

  const pickNear = (t: ParsedTime, to: number) =>
    readings(t).reduce((best, m) => (near(to, m) < near(to, best) ? m : best));
  const pickAfter = (t: ParsedTime, from: number) =>
    readings(t).reduce((best, m) => (fwd(from, m) < fwd(from, best) ? m : best));
  const pickBefore = (t: ParsedTime, to: number) =>
    readings(t).reduce((best, m) => (fwd(m, to) < fwd(best, to) ? m : best));
  const set = (cue: ParsedCue, key: 'startTime' | 'endTime', t: ParsedTime, m: number) => {
    const time = fromMin(m);
    cue[key] = time;
    if (time !== t.time) cue.meridiem = [...(cue.meridiem || []).filter((k) => k !== key), key];
  };

  /** Settle one row against `ref` (the previous cue's start, or the next one's when walking back). */
  const settle = (r: (typeof rows)[number], ref: number | null, backward: boolean): number | null => {
    let startMin: number | null = r.start ? toMin(r.start.time) : null;
    if (r.start?.ambiguous) {
      if (r.end && !r.end.ambiguous) startMin = pickBefore(r.start, toMin(r.end.time)); // "6:00 | 6:30 PM"
      else if (ref !== null) startMin = backward ? pickBefore(r.start, ref) : pickNear(r.start, ref);
      else {
        // No clue anywhere: an evening "6:00 Doors" is likelier than 6 AM.
        const h = Math.floor(toMin(r.start.time) / 60);
        startMin = h >= 1 && h <= 6 ? toMin(r.start.time) + 720 : toMin(r.start.time);
      }
      set(r.cue, 'startTime', r.start, startMin);
    }
    if (r.end?.ambiguous) {
      const from = startMin ?? ref;
      set(r.cue, 'endTime', r.end, from !== null ? pickAfter(r.end, from) : toMin(r.end.time));
    }
    if (startMin !== null) return startMin;
    return HHMM.test(r.cue.endTime) ? toMin(r.cue.endTime) : ref;
  };

  // Rows from the first one that says AM/PM onward read forward from it; the
  // rows above it read backward from it (a day sheet "8:00 … 6:00, 7:00 PM").
  const k = rows.findIndex((r) => (r.start && !r.start.ambiguous) || (r.end && !r.end.ambiguous));
  if (k === -1) {
    let ref: number | null = showStart && HHMM.test(showStart) ? toMin(showStart) : null;
    for (const r of rows) ref = settle(r, ref, false);
    return;
  }
  let ref: number | null = null;
  for (let i = k; i < rows.length; i++) ref = settle(rows[i], ref, false);
  const kr = rows[k];
  ref = kr.start ? toMin(kr.cue.startTime) : toMin(kr.cue.endTime);
  for (let i = k - 1; i >= 0; i--) ref = settle(rows[i], ref, true);
}

/** Duration units a column's header spells out: "Duration (sec)", "Length (mm:ss)", "Hours". */
function headerDurationOptions(header: string): DurationOptions {
  const h = header.toLowerCase();
  const out: DurationOptions = {};
  if (/\bm{1,2}\s*:\s*ss\b|\bmin(?:ute)?s?\s*:\s*sec/.test(h)) out.colon = 'ms';
  else if (/\bh{1,2}\s*:\s*mm\b/.test(h)) out.colon = 'hm';
  const words = headerTokens(header);
  if (words.some((w) => ['sec', 'secs', 'second', 'seconds', 's'].includes(w)) && !out.colon) out.unit = 'seconds';
  else if (words.some((w) => ['hr', 'hrs', 'hour', 'hours', 'h'].includes(w)) && !out.colon) out.unit = 'hours';
  return out;
}

/**
 * How one length column writes "5:30" when its header doesn't say. Read as
 * minutes:seconds if hours:minutes would make a single cue last half a day.
 */
function columnDurationOptions(sheet: SheetData, col: number): DurationOptions {
  const out = headerDurationOptions(sheet.headers[col] || '');
  if (out.colon) return out;
  const colonVals = sheet.rows.map((r) => (r[col] || '').trim()).filter((v) => /^\d{1,3}:\d{2}$/.test(v));
  if (colonVals.some((v) => parseInt(v, 10) >= 12)) out.colon = 'ms';
  return out;
}

/**
 * Duration options for the duration column. When "5:00" could be five hours
 * or five minutes, the sheet's own start times decide: whichever reading
 * matches the gap to the next cue's start more often wins.
 */
function durationOptionsFor(sheet: SheetData, targets: MapTarget[]): DurationOptions {
  const col = targets.indexOf('duration');
  if (col === -1) return {};
  const out = columnDurationOptions(sheet, col);
  if (out.colon) return out;
  const startCol = targets.indexOf('startTime');
  if (startCol === -1) return out;
  let hm = 0;
  let ms = 0;
  for (let i = 0; i + 1 < sheet.rows.length; i++) {
    const v = (sheet.rows[i][col] || '').trim();
    if (!/^\d{1,3}:\d{2}$/.test(v)) continue;
    const a = parseTimeDetailed(sheet.rows[i][startCol] || '', { compact: true });
    const b = parseTimeDetailed(sheet.rows[i + 1][startCol] || '', { compact: true });
    if (!a || !b) continue;
    const gap = near(toMin(a.time), toMin(b.time)) % 720;
    const asHm = parseDuration(v, { colon: 'hm' })!;
    const asMs = parseDuration(v, { colon: 'ms' })!;
    if (Math.abs(asHm - gap) <= 1) hm++;
    else if (Math.abs(asMs - gap) <= 1) ms++;
  }
  if (ms > hm) out.colon = 'ms';
  return out;
}

// ── Building cues from a confirmed mapping ───────────────────────────────────

/** camelCase a label into a field id, unique against `used`. */
export function makeFieldId(label: string, used: Set<string>): string {
  const words = label.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim().split(/\s+/).filter(Boolean);
  let base = words.map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1))).join('') || 'field';
  if (/^\d/.test(base)) base = `field${base}`;
  let id = base;
  let i = 2;
  while (used.has(id)) id = `${base}${i++}`;
  used.add(id);
  return id;
}

export interface BuildResult {
  cues: ParsedCue[];
  newFields: CustomField[];
  issues: RowIssue[];
}

export interface BuildOptions {
  /** "HH:MM" the first cue starts at when the sheet has no start times. */
  defaultStart?: string;
  /** Field ids that must not be reused for new fields (e.g. ones removed in step 1). */
  reservedIds?: string[];
  /** Minutes for a cue whose end can't be worked out from the sheet. */
  defaultDurationMin?: number;
}

const HHMM = /^\d{2}:\d{2}$/;

/** Problems with a single parsed cue (empty array = clean). Used both at build
 *  time and live in the review table as the user edits cells. */
export function cueIssues(cue: ParsedCue): string[] {
  const reasons: string[] = [];
  for (const key of ['startTime', 'endTime'] as const) {
    const label = key === 'startTime' ? 'start' : 'end';
    const v = cue[key].trim();
    if (!v) reasons.push(`Missing ${label} time`);
    else if (!HHMM.test(v) && !parseTimeOfDay(v)) reasons.push(`${label === 'start' ? 'Start' : 'End'} time "${v}" not recognized`);
  }
  const start = parseTimeDetailed(cue.startTime);
  const end = parseTimeDetailed(cue.endTime);
  if (start && end) {
    // An end typed without AM/PM ("7:30" after "7:00 PM") is read as the
    // first matching time after the start, the same way the import saves it.
    const s = toMin(start.time);
    const e = end.ambiguous ? readings(end).reduce((best, m) => (fwd(s, m) < fwd(s, best) ? m : best)) : toMin(end.time);
    const endTime = fromMin(e);
    if (endTime < start.time && !crossesMidnight(start.time, endTime)) reasons.push('End time is before start time');
  }
  return reasons;
}

/** "18:30" → "6:30 PM", for showing times the way the rest of LiveCue does. */
export function formatTime12(hhmm: string): string {
  if (!HHMM.test(hhmm)) return hhmm;
  const h = parseInt(hhmm.slice(0, 2), 10);
  return `${h % 12 === 0 ? 12 : h % 12}:${hhmm.slice(3)} ${h < 12 ? 'AM' : 'PM'}`;
}

/** Minutes from start to end (past midnight counted), or null when either is unreadable. */
export function cueLengthMinutes(cue: ParsedCue): number | null {
  const [c] = normalizeCueTimes([cue]);
  if (!HHMM.test(c.startTime) || !HHMM.test(c.endTime)) return null;
  return fwd(toMin(c.startTime), toMin(c.endTime));
}

/**
 * Turn the review table's times (as built, or as the user retyped them:
 * "6:40 PM", "18:40", "6:40") into 24-hour "HH:MM". A time typed without
 * AM/PM is read like the importer reads the sheet: a start as the half of the
 * day nearest the cue before it, an end as the first reading after its start.
 * Text that isn't a time is left as it is.
 */
export function normalizeCueTimes(cues: ParsedCue[]): ParsedCue[] {
  let prev: number | null = null;
  return cues.map((c) => {
    const st = parseTimeDetailed(c.startTime);
    const en = parseTimeDetailed(c.endTime);
    let s: number | null = st ? toMin(st.time) : null;
    if (st?.ambiguous && prev !== null) {
      const p = prev;
      s = readings(st).reduce((best, m) => (near(p, m) < near(p, best) ? m : best));
    }
    let e: number | null = en ? toMin(en.time) : null;
    if (en?.ambiguous && s !== null) {
      const from = s;
      e = readings(en).reduce((best, m) => (fwd(from, m) < fwd(from, best) ? m : best));
    }
    if (s !== null) prev = s;
    return {
      ...c,
      startTime: s !== null ? fromMin(s) : c.startTime,
      endTime: e !== null ? fromMin(e) : c.endTime,
    };
  });
}

export function buildCues(
  sheet: SheetData,
  targets: MapTarget[],
  existingFields: CustomField[],
  opts: BuildOptions = {},
): BuildResult {
  const defaultDuration = opts.defaultDurationMin ?? 15;

  // Resolve new fields first so every row writes to stable ids. Two columns
  // given the same new-field name share one field instead of duplicating it,
  // and a name matching an existing field reuses that field.
  const usedIds = new Set([...existingFields.map((f) => f.id), ...(opts.reservedIds || [])]);
  const newFields: CustomField[] = [];
  const byLabel = new Map(existingFields.map((f) => [f.label.trim().toLowerCase(), f.id]));
  const colFieldId: (string | null)[] = targets.map((t, c) => {
    if (typeof t === 'object' && 'field' in t) return t.field;
    if (typeof t === 'object' && 'newField' in t) {
      const label = t.newField.trim() || sheet.headers[c].trim() || `Column ${c + 1}`;
      const key = label.toLowerCase();
      const existing = byLabel.get(key);
      if (existing) return existing;
      const id = makeFieldId(label, usedIds);
      newFields.push({ id, label, type: 'text' });
      byLabel.set(key, id);
      return id;
    }
    return null;
  });

  const durOpts = durationOptionsFor(sheet, targets);
  const offsetCol = targets.indexOf('offset');
  const offsetOpts: DurationOptions = offsetCol === -1 ? {} : columnDurationOptions(sheet, offsetCol);
  const norm = sheet.headers.map(normalizeHeader);
  const titleCol = targets.indexOf('title');

  type Row = {
    cue: ParsedCue;
    start: ParsedTime | null;
    end: ParsedTime | null;
    duration: number | null;
    offset: number | null;
  };
  const rows: Row[] = [];

  for (const row of sheet.rows) {
    // Only look at mapped cells when deciding if the row is blank.
    const mappedCells = targets.map((t, c) => (t === 'skip' ? '' : (row[c] || '').trim()));
    if (mappedCells.every((v) => !v)) continue;

    // The header repeated further down (a sheet printed page by page, or one
    // block per day) isn't a cue.
    const headerEchoes = mappedCells.filter((v, c) => v && norm[c] && normalizeHeader(v) === norm[c]).length;
    if (headerEchoes >= 2 || (headerEchoes >= 1 && headerEchoes === mappedCells.filter(Boolean).length)) continue;

    // A "Total" / "Subtotal" footer adds up the durations; it isn't a cue.
    // (Only a row with no clock times: "Total Eclipse of the Heart" at 9:40 is a song.)
    const titleText = titleCol === -1 ? '' : (row[titleCol] || '').trim();
    const hasClock = targets.some((t, c) => (t === 'startTime' || t === 'endTime') && (row[c] || '').trim() && !isPlaceholder(row[c] || ''));
    if (!hasClock && /^(?:grand\s+|sub-?\s*)?totals?\b|^(?:total|overall)\s+(?:run\s*time|duration|time|length)\b/i.test(titleText)) continue;

    const r: Row = { cue: { title: '', startTime: '', endTime: '', fieldValues: {} }, start: null, end: null, duration: null, offset: null };
    const cue = r.cue;

    targets.forEach((t, c) => {
      const raw = (row[c] || '').trim();
      if (t === 'title') cue.title = raw;
      else if (t === 'duration') { if (!isPlaceholder(raw)) r.duration = parseDuration(raw, durOpts); }
      else if (t === 'offset') { if (!isPlaceholder(raw)) r.offset = parseDuration(raw, offsetOpts); }
      else if (t === 'startTime' || t === 'endTime') {
        if (!raw || isPlaceholder(raw)) return;
        const single = parseTimeDetailed(raw, { compact: true });
        // A single "Time" cell holding a range fills both ends.
        const range = single ? null : parseTimeRangeDetailed(raw);
        if (range) {
          if (t === 'startTime' || !r.start) { r.start = range.start; cue.startTime = range.start.time; }
          if (t === 'endTime' || !r.end) { r.end = range.end; cue.endTime = range.end.time; }
        } else if (single) {
          if (t === 'startTime') r.start = single; else r.end = single;
          cue[t] = single.time;
        } else {
          // Keep the raw text when unparseable so the user can see and fix it.
          cue[t] = raw;
        }
      } else if (colFieldId[c]) {
        if (raw) {
          const id = colFieldId[c]!;
          // Two columns into one field (e.g. "Notes" + "Notes 2") are joined.
          // Own-property check: a field id like "constructor" would otherwise
          // pick up Object.prototype's function and join it into the value.
          const prev = Object.prototype.hasOwnProperty.call(cue.fieldValues, id) ? cue.fieldValues[id] : '';
          cue.fieldValues[id] = prev ? `${prev} · ${raw}` : raw;
        }
      }
    });

    rows.push(r);
  }

  resolveMeridiem(rows, opts.defaultStart);

  const cues = rows.map((r) => r.cue);
  const durations = rows.map((r) => r.duration);

  // Fill in missing times the way a run of show reads: a cue starts at its
  // elapsed time from the show start, or when the previous one ends; it runs
  // until the next one starts, or for its listed duration. Filled values are
  // marked so the review step can show them as automatic.
  const valid = (v: string) => HHMM.test(v);
  const mark = (cue: ParsedCue, key: 'startTime' | 'endTime') => {
    cue.inferred = [...(cue.inferred || []).filter((k) => k !== key), key];
  };
  const anchor = opts.defaultStart && valid(opts.defaultStart) ? opts.defaultStart : null;
  if (anchor) {
    rows.forEach((r) => {
      if (!r.cue.startTime && r.offset != null) { r.cue.startTime = fromMin(toMin(anchor) + r.offset); mark(r.cue, 'startTime'); }
    });
  }
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (!cue.startTime) {
      const prevEnd = i > 0 ? cues[i - 1].endTime : '';
      if (valid(prevEnd)) { cue.startTime = prevEnd; mark(cue, 'startTime'); }
      else if (i === 0 && anchor) { cue.startTime = anchor; mark(cue, 'startTime'); }
    }
    if (!cue.endTime && valid(cue.startTime)) {
      const d = durations[i];
      const nextStart = i + 1 < cues.length ? cues[i + 1].startTime : '';
      if (d != null) cue.endTime = fromMin(toMin(cue.startTime) + d);
      else if (valid(nextStart) && (nextStart >= cue.startTime || crossesMidnight(cue.startTime, nextStart))) cue.endTime = nextStart;
      else cue.endTime = fromMin(toMin(cue.startTime) + defaultDuration);
      mark(cue, 'endTime');
    }
  }

  const issues: RowIssue[] = [];
  cues.forEach((cue, row) => {
    const reasons = cueIssues(cue);
    if (reasons.length) issues.push({ row, reasons });
  });

  return { cues, newFields, issues };
}

// ── Raw text (paste / CSV) → grid ────────────────────────────────────────────

/** Split delimited text into rows, honoring "quoted, cells" and quoted newlines. */
export function parseDelimited(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const src = text.replace(/\r\n?/g, '\n');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"' && cell.trim() === '') {
      inQuotes = true;
      cell = '';
    } else if (ch === delim) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  row.push(cell.trim());
  rows.push(row);
  return rows.filter((r) => r.some((c) => c));
}

/** Parse pasted text: tab-separated (straight from Excel/Sheets), comma or semicolon CSV. */
export function parsePastedText(text: string): SheetData | null {
  // Count delimiters over the first few lines, not just the first: a title row
  // above the table ("Run of Show", "Smith Wedding, Dec 20") has none or the
  // wrong ones, which picked comma for a semicolon file.
  const head = text.replace(/\r/g, '').split('\n').filter((l) => l.trim()).slice(0, 10).join('\n');
  const count = (ch: string) => head.split(ch).length - 1;
  const delim = text.includes('\t') ? '\t' : count(';') > count(',') ? ';' : ',';
  return gridToSheet(parseDelimited(text, delim));
}

// Every header word the importer recognizes, used to spot the header row.
const KNOWN_HEADERS = new Set<string>([
  ...Object.values(BUILTIN_SYNONYMS).flat(),
  ...Object.values(FIELD_SYNONYMS).flat(),
  'presenter', 'location', 'avmedia', 'audiosource', 'sidescreens', 'centerscreen', 'lighting', 'ambientlights', 'notes',
]);

/**
 * Normalize a 2-D array from XLSX/CSV into SheetData. The header row is the
 * one among the first 15 that looks most like a header (recognized column
 * names, several filled cells) — so a title or date row above the table
 * ("Smith Wedding | Dec 20") isn't mistaken for it.
 */
export function gridToSheet(grid: string[][]): SheetData | null {
  const cleaned = grid.map((r) => (r || []).map((c) => (c ?? '').toString()));
  let headerIdx = -1;
  let best = -1;
  for (let i = 0; i < Math.min(cleaned.length, 15); i++) {
    const cells = cleaned[i].map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    const known = cells.filter((c) => KNOWN_HEADERS.has(normalizeHeader(c))).length;
    const timeLike = cells.filter((c) => parseTimeOfDay(c)).length; // data rows hold times
    const score = cells.length + known * 3 - timeLike * 2;
    if (score > best) { best = score; headerIdx = i; }
  }
  if (headerIdx === -1) return null;
  const width = Math.max(...cleaned.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...new Array(Math.max(0, width - r.length)).fill('')];
  let header = pad(cleaned[headerIdx]).map((c) => c.trim());
  let dataStart = headerIdx + 1;

  // Two-row headers (a merged "Time" over "Start | End", or "Segment" merged
  // down across both rows): combine them, sub-label first, so neither row's
  // columns go missing and the second header row isn't read as a cue.
  const isKnown = (c: string) => KNOWN_HEADERS.has(normalizeHeader(c.replace(/\([^)]*\)/g, '')));
  const headerish = (r: string[] | undefined) => {
    const cells = (r || []).map((c) => c.trim()).filter(Boolean);
    return cells.length > 0 && !cells.some((c) => parseTimeOfDay(c) || parseTimeRange(c)) &&
      cells.filter(isKnown).length >= Math.max(1, Math.ceil(cells.length / 2));
  };
  if (headerish(cleaned[headerIdx + 1])) {
    const sub = pad(cleaned[headerIdx + 1]).map((c) => c.trim());
    // Only when the second row adds names — not when it repeats the first.
    if (sub.some((c, i) => c && c.toLowerCase() !== header[i].toLowerCase())) {
      header = header.map((top, i) => sub[i] || top);
      dataStart = headerIdx + 2;
    }
  }
  if (headerIdx > 0) {
    const above = pad(cleaned[headerIdx - 1]).map((c) => c.trim());
    header = header.map((h, i) => h || (isKnown(above[i]) ? above[i] : ''));
  }

  const rows = cleaned.slice(dataStart).map(pad).filter((r) => r.some((c) => c.trim()));
  if (rows.length === 0) return null;
  // Drop columns that are empty in the header and every row (stray Excel width).
  const keep = header.map((h, c) => h.trim() !== '' || rows.some((r) => (r[c] || '').trim() !== ''));
  return {
    headers: header.filter((_, c) => keep[c]),
    rows: rows.map((r) => r.filter((_, c) => keep[c])),
  };
}

// ── Scheduling onto the project's day ────────────────────────────────────────

/**
 * Turn parsed HH:MM cues into ISO start/end times on the project's calendar
 * day. A cue whose start jumps far back from the previous one (23:00 → 00:30)
 * rolls onto the next day, and an end before its start runs past midnight.
 */
export function scheduleCues(cues: ParsedCue[], projectDate: Date): { startTime: string; endTime: string }[] {
  const day = projectCalendarDate(projectDate);
  const at = (hhmm: string, offset: number) =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset, toMin(hhmm) / 60 | 0, toMin(hhmm) % 60).toISOString();
  let dayOffset = 0;
  let prevStart: string | null = null;
  return cues.map((c) => {
    const start = parseTimeOfDay(c.startTime) ?? '00:00';
    const end = parseTimeOfDay(c.endTime) ?? start;
    if (prevStart && start < prevStart && crossesMidnight(prevStart, start)) dayOffset++;
    prevStart = start;
    const endOffset = end < start ? dayOffset + 1 : dayOffset;
    return { startTime: at(start, dayOffset), endTime: at(end, endOffset) };
  });
}

/** Combine a cue's HH:MM time with the project's date into an ISO string. */
export function toDateTimeString(projectDate: Date, timeStr: string): string {
  const t = parseTimeOfDay(timeStr);
  const day = projectCalendarDate(projectDate);
  if (!t) return day.toISOString();
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), toMin(t) / 60 | 0, toMin(t) % 60).toISOString();
}

// ── Excel workbooks → grid ───────────────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * The text to use for an Excel cell holding a time or date-time. Excel stores
 * these as day fractions, and the displayed text can hide or garble the time:
 * a date-time shown as "12/20/26" drops it, a "mm:ss" duration of five
 * minutes shows as "05:00", and float error can show 6:30 as 6:29. Reading the
 * value itself avoids all three. Returns null for any other cell.
 */
function excelTimeText(cell: XLSX.CellObject): string | null {
  if (cell.t !== 'n' || typeof cell.v !== 'number' || cell.v < 0) return null;
  const fmt = typeof cell.z === 'string' ? cell.z : '';
  if (!fmt || !XLSX.SSF.is_date(fmt)) return null;
  const v = cell.v;
  // Quoted literals and [Red]/[$-409] codes aside, does the format show a time?
  const bare = fmt.replace(/"[^"]*"/g, '').replace(/\[(?![hms]+\])[^\]]*\]/gi, '');
  const elapsed = /\[[hms]+\]/i.test(bare);
  const showsTime = /[hs]/i.test(bare);
  const secsOf = (x: number) => Math.round(x * 86400);
  if (elapsed) {
    // "[h]:mm" — a length that can pass 24 hours.
    const secs = secsOf(v);
    return `${Math.floor(secs / 3600)}:${pad2(Math.floor(secs / 60) % 60)}:${pad2(secs % 60)}`;
  }
  const frac = v - Math.floor(v);
  if (!showsTime && frac === 0) return null; // a plain date
  const secs = secsOf(frac) % 86400;
  const time = `${pad2(Math.floor(secs / 3600))}:${pad2(Math.floor(secs / 60) % 60)}:${pad2(secs % 60)}`;
  // A date-time shown as just a date keeps its date, with the hidden time added.
  return !showsTime && cell.w ? `${cell.w} ${time}` : time;
}

/**
 * Read a worksheet into rows of text, the way the importer wants it: Excel
 * time values as exact 24-hour "HH:MM:SS" text, and a cell merged down over
 * several rows repeated into each row that has other content (so a "Segment"
 * header merged across a two-row header, or a "Ballroom" merged down a block
 * of cues, reaches every row). Read the workbook with `cellNF: true` so each
 * cell's number format is available.
 */
export function worksheetToGrid(ws: XLSX.WorkSheet): string[][] {
  const copy: XLSX.WorkSheet = { ...ws };
  for (const key of Object.keys(copy)) {
    if (key[0] === '!') continue;
    const cell = copy[key] as XLSX.CellObject;
    const text = excelTimeText(cell);
    if (text !== null) copy[key] = { ...cell, w: text };
  }
  const range = ws['!ref'] ? XLSX.utils.decode_range(ws['!ref']) : null;
  for (const m of ws['!merges'] || []) {
    if (m.s.c !== m.e.c || m.s.r === m.e.r || !range) continue;
    const top = copy[XLSX.utils.encode_cell(m.s)];
    if (!top) continue;
    for (let r = m.s.r + 1; r <= m.e.r; r++) {
      let hasOther = false;
      for (let c = range.s.c; c <= range.e.c && !hasOther; c++) {
        if (c === m.s.c) continue;
        const other = copy[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined;
        if (other && other.v !== undefined && String(other.v).trim() !== '') hasOther = true;
      }
      if (hasOther) copy[XLSX.utils.encode_cell({ r, c: m.s.c })] = { ...top };
    }
  }
  return XLSX.utils.sheet_to_json<string[]>(copy, { header: 1, raw: false, defval: '', blankrows: false });
}
