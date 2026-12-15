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
  | { field: string }              // existing cue-field id
  | { newField: string };          // label for a field to create

export interface ParsedCue {
  title: string;
  startTime: string; // "HH:MM" (or raw text if unparseable — flagged in review)
  endTime: string;
  fieldValues: Record<string, string>;
  /** Times the importer filled in itself (shown as "auto" in the review step). */
  inferred?: ('startTime' | 'endTime')[];
}

export interface RowIssue {
  row: number;            // index into ParsedCue[]
  reasons: string[];
}

// ── Header normalization + synonyms ─────────────────────────────────────────

export function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]/g, '');
}

type BuiltinKey = 'title' | 'startTime' | 'endTime' | 'duration';

const BUILTIN_SYNONYMS: Record<BuiltinKey, string[]> = {
  // Ordered strongest-first: pass 1 of autoMapColumns tries synonyms in this
  // order, so a "Cue" column of text cue labels ("LX Q1") doesn't beat
  // "Description"/"Segment" just because it sits further left.
  title: ['title', 'cuetitle', 'cuename', 'segment', 'description', 'agendaitem', 'program', 'programme', 'event', 'activity', 'whatshappening', 'item', 'act', 'name', 'cue'],
  startTime: ['start', 'starttime', 'begin', 'begins', 'from', 'timein', 'timestart', 'startclock', 'time', 'clock', 'scheduled', 'go', 'gotime'],
  endTime: ['end', 'endtime', 'finish', 'finishes', 'to', 'timeout', 'timeend', 'until', 'stop', 'endclock'],
  duration: ['duration', 'length', 'dur', 'runtime', 'runningtime', 'mins', 'minutes', 'min', 'timeallotted', 'allotted', 'allottedtime', 'len'],
};

// Too generic to match as a word inside a longer header ("Time Allotted" is a
// duration, "Cue Number" is not a title) — these only count as exact matches.
const EXACT_ONLY = new Set(['time', 'cue', 'name', 'go', 'to', 'min', 'len', 'dur', 'act', 'from', 'clock', 'item']);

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

/** Parse a cell into "HH:MM" (24h), or null if it isn't a time of day. */
export function parseTimeOfDay(raw: string): string | null {
  let s = (raw || '').trim().replace(/\s+/g, ' ');
  if (!s) return null;

  const lower = s.toLowerCase();
  if (lower === 'noon' || lower === '12 noon') return '12:00';
  if (lower === 'midnight' || lower === '12 midnight') return '00:00';

  // Date + time from Excel or an export ("12/20/2026 6:30 PM",
  // "2026-12-20 18:30:00", "2026-12-20T18:30:00") — keep the time part.
  const dt = s.match(/^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})[T ,]+(.+)$/i);
  if (dt) s = dt[1].replace(/(\.\d+)?(z|[+-]\d{2}:?\d{2})$/i, '').trim();

  // "6:30 PM", "06:30:00 pm", "6.30pm", "6:30p", "6:30 p.m."
  let m = s.match(/^(\d{1,2})[:.](\d{2})(?::(\d{2}))?\s*([ap])\.?\s*(?:m\.?)?$/i);
  if (m) {
    let h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h < 1 || h > 12 || min > 59) return null;
    if (m[4].toLowerCase() === 'p' && h !== 12) h += 12;
    if (m[4].toLowerCase() === 'a' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  }

  // "18:30", "6:30", "06:30:00"
  m = s.match(/^(\d{1,2})[:.](\d{2})(?::(\d{2}))?$/);
  if (m) {
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h > 23 || min > 59) return null;
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  }

  // "6 PM", "12am", "6p"
  m = s.match(/^(\d{1,2})\s*([ap])\.?\s*(?:m\.?)?$/i);
  if (m) {
    let h = parseInt(m[1], 10);
    if (h < 1 || h > 12) return null;
    if (m[2].toLowerCase() === 'p' && h !== 12) h += 12;
    if (m[2].toLowerCase() === 'a' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:00`;
  }

  // Excel day-fraction serial that slipped through as text ("0.775" = 6:36 PM)
  m = s.match(/^0?\.\d+$/);
  if (m) {
    const f = parseFloat(s);
    const totalMin = Math.round(f * 24 * 60);
    return `${String(Math.floor(totalMin / 60) % 24).padStart(2, '0')}:${String(totalMin % 60).padStart(2, '0')}`;
  }

  return null;
}

/**
 * Parse a start–end range in a single cell: "6:00 PM - 6:30 PM", "6:00–6:30pm",
 * "18:00 to 18:30". A trailing am/pm on the end time applies to a bare start
 * ("6:00-6:30 PM" → 18:00–18:30).
 */
export function parseTimeRange(raw: string): { start: string; end: string } | null {
  const s = (raw || '').trim();
  if (!s) return null;
  const parts = s.split(/\s*(?:–|—|-|\bto\b|\buntil\b|\btil\b)\s*/i).filter(Boolean);
  if (parts.length !== 2) return null;
  const end = parseTimeOfDay(parts[1]);
  if (!end) return null;
  const endSuffix = parts[1].match(/([ap])\.?\s*(?:m\.?)?$/i);
  // A bare-hour start only means a time when the end carries am/pm ("6-7 PM");
  // otherwise "1-2" is just numbers.
  const bareHour = endSuffix && /^\d{1,2}$/.test(parts[0]) && parseInt(parts[0], 10) <= 23 ? `${parts[0].padStart(2, '0')}:00` : null;
  let start = parseTimeOfDay(parts[0]) ?? bareHour;
  if (!start) return null;
  const startHasSuffix = /[ap]\.?\s*(?:m\.?)?$/i.test(parts[0]);
  if (endSuffix && !startHasSuffix) {
    const withSuffix = parseTimeOfDay(`${parts[0]} ${endSuffix[1]}m`);
    // Use the end's am/pm unless that would put the start after the end
    // ("11:30-12:30 PM" is 11:30 AM, not 11:30 PM).
    if (withSuffix && withSuffix <= end) start = withSuffix;
  }
  return { start, end };
}

/** Parse a duration cell into whole minutes: "5", "5 min", "1h 30m", "1:30", "00:05:00". */
export function parseDuration(raw: string): number | null {
  const s = (raw || '').trim().toLowerCase();
  if (!s) return null;
  let m = s.match(/^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes|')?$/);
  if (m) return Math.round(parseFloat(m[1]));
  m = s.match(/^(\d+)\s*(?:h|hr|hrs|hour|hours)\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes)?)?$/);
  if (m) return parseInt(m[1], 10) * 60 + (m[2] ? parseInt(m[2], 10) : 0);
  m = s.match(/^(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)$/);
  if (m) return Math.round(parseFloat(m[1]) * 60);
  m = s.match(/^(\d{1,2}):(\d{2}):(\d{2})$/); // h:mm:ss
  if (m) return parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + Math.round(parseInt(m[3], 10) / 60);
  m = s.match(/^(\d{1,2}):(\d{2})$/); // h:mm
  if (m) return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  return null;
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
    if (!cell) continue;
    nonEmpty++;
    if (parseTimeOfDay(cell) || parseTimeRange(cell)) parsed++;
  }
  return nonEmpty === 0 ? 0 : parsed / nonEmpty;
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
    { key: 'startTime', target: 'startTime', names: BUILTIN_SYNONYMS.startTime },
    { key: 'endTime', target: 'endTime', names: BUILTIN_SYNONYMS.endTime },
  ];

  const fits = (c: Candidate, col: number): boolean => {
    if (c.key === 'title' && (numericCol[col] || timeCol[col])) return false;
    if ((c.key === 'startTime' || c.key === 'endTime') && numericCol[col] && !timeCol[col]) return false;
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
      const s = parseTimeOfDay(row[startCol] || '');
      const e = parseTimeOfDay(row[col] || '');
      if (!s || !e) continue;
      compared++;
      if (e >= s || crossesMidnight(s, e)) ok++;
    }
    return compared > 0 && ok / compared >= 0.8;
  };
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
  const start = HHMM.test(cue.startTime) ? cue.startTime : parseTimeOfDay(cue.startTime);
  const end = HHMM.test(cue.endTime) ? cue.endTime : parseTimeOfDay(cue.endTime);
  if (start && end && end < start && !crossesMidnight(start, end)) {
    reasons.push('End time is before start time');
  }
  return reasons;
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

  const cues: ParsedCue[] = [];
  const durations: (number | null)[] = [];

  for (const row of sheet.rows) {
    // Only look at mapped cells when deciding if the row is blank.
    const mappedCells = targets.map((t, c) => (t === 'skip' ? '' : (row[c] || '').trim()));
    if (mappedCells.every((v) => !v)) continue;

    const cue: ParsedCue = { title: '', startTime: '', endTime: '', fieldValues: {} };
    let duration: number | null = null;

    targets.forEach((t, c) => {
      const raw = (row[c] || '').trim();
      if (t === 'title') cue.title = raw;
      else if (t === 'duration') duration = parseDuration(raw);
      else if (t === 'startTime' || t === 'endTime') {
        if (!raw) return;
        // A single "Time" cell holding a range fills both ends.
        const range = parseTimeOfDay(raw) ? null : parseTimeRange(raw);
        if (range) {
          if (t === 'startTime' || !cue.startTime) cue.startTime = range.start;
          if (t === 'endTime' || !cue.endTime) cue.endTime = range.end;
        } else {
          // Keep the raw text when unparseable so the user can see and fix it.
          cue[t] = parseTimeOfDay(raw) ?? raw;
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

    cues.push(cue);
    durations.push(duration);
  }

  // Fill in missing times the way a run of show reads: a cue runs until the
  // next one starts, or for its listed duration. Filled values are marked so
  // the review step can show them as automatic.
  const valid = (v: string) => HHMM.test(v);
  const mark = (cue: ParsedCue, key: 'startTime' | 'endTime') => {
    cue.inferred = [...(cue.inferred || []).filter((k) => k !== key), key];
  };
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (!cue.startTime) {
      const prevEnd = i > 0 ? cues[i - 1].endTime : '';
      if (valid(prevEnd)) { cue.startTime = prevEnd; mark(cue, 'startTime'); }
      else if (i === 0 && opts.defaultStart && valid(opts.defaultStart)) { cue.startTime = opts.defaultStart; mark(cue, 'startTime'); }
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
  const rows = cleaned.slice(headerIdx + 1).map(pad).filter((r) => r.some((c) => c.trim()));
  if (rows.length === 0) return null;
  // Drop columns that are empty in the header and every row (stray Excel width).
  const header = pad(cleaned[headerIdx]);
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
