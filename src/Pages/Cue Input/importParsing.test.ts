import * as XLSX from 'xlsx';
import {
  autoMapColumns,
  buildCues,
  crossesMidnight,
  cueIssues,
  gridToSheet,
  makeFieldId,
  MapTarget,
  parseDelimited,
  parseDuration,
  parsePastedText,
  parseTimeOfDay,
  parseTimeRange,
  ParsedCue,
  scheduleCues,
  SheetData,
  toDateTimeString,
  worksheetToGrid,
  normalizeCueTimes,
  formatTime12,
  cueLengthMinutes,
} from './importParsing';
import { CustomField, DEFAULT_FIELDS } from '../../Interfaces/CustomField/CustomField';

// ── helpers ──────────────────────────────────────────────────────────────────

type Cell = string | number | { v: number; z: string } | null;

/** Build a real .xlsx in memory and read it back exactly the way ImportWizard does. */
function xlsxRoundTrip(sheets: Record<string, Cell[][]>): { name: string; data: SheetData | null }[] {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of Object.entries(sheets)) {
    const ws: XLSX.WorkSheet = {};
    let maxC = 0;
    aoa.forEach((row, r) => {
      row.forEach((cell, c) => {
        if (cell === null || cell === '') return;
        const addr = XLSX.utils.encode_cell({ r, c });
        if (typeof cell === 'string') ws[addr] = { t: 's', v: cell };
        else if (typeof cell === 'number') ws[addr] = { t: 'n', v: cell };
        else ws[addr] = { t: 'n', v: cell.v, z: cell.z };
        maxC = Math.max(maxC, c);
      });
    });
    ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(aoa.length - 1, 0), c: maxC } });
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  const read = XLSX.read(buf, { type: 'array' });
  return read.SheetNames.map((name) => {
    const grid: string[][] = XLSX.utils.sheet_to_json(read.Sheets[name], { header: 1, raw: false, defval: '', blankrows: false });
    return { name, data: gridToSheet(grid) };
  });
}

/** Same pipeline the wizard uses for an uploaded .csv file. */
function csvFile(text: string): SheetData | null {
  const wb = XLSX.read(text, { type: 'string' });
  const grid: string[][] = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '', blankrows: false });
  return gridToSheet(grid);
}

/** Excel time cell: fraction of a day with a number format. */
const tm = (h: number, m: number, z = 'h:mm AM/PM') => ({ v: (h * 60 + m) / 1440, z });
/** Excel datetime cell on 2026-12-20. Serial for 2026-12-20 is 46376. */
const dtm = (h: number, m: number, z = 'm/d/yy h:mm') => ({ v: 46376 + (h * 60 + m) / 1440, z });

function importSheet(data: SheetData, fields: CustomField[] = DEFAULT_FIELDS, defaultStart?: string) {
  const targets = autoMapColumns(data, fields);
  const result = buildCues(data, targets, fields, { defaultStart });
  return { targets, ...result };
}

const colOf = (data: SheetData, targets: MapTarget[], header: string) => targets[data.headers.indexOf(header)];

const local = (iso: string) => {
  const d = new Date(iso);
  return {
    y: d.getFullYear(),
    mo: d.getMonth() + 1,
    d: d.getDate(),
    hm: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
  };
};

const cue = (startTime: string, endTime: string, title = ''): ParsedCue => ({ title, startTime, endTime, fieldValues: {} });

// ── 1. parseTimeOfDay ────────────────────────────────────────────────────────

describe('parseTimeOfDay', () => {
  it.each([
    ['6:30 PM', '18:30'],
    ['6:30pm', '18:30'],
    ['6:30p', '18:30'],
    ['6:30 p.m.', '18:30'],
    ['6.30 pm', '18:30'],
    ['18:30', '18:30'],
    ['18:30:00', '18:30'],
    ['06:30:00 PM', '18:30'],
    ['6 PM', '18:00'],
    ['6pm', '18:00'],
    ['6p', '18:00'],
    ['noon', '12:00'],
    ['Noon', '12:00'],
    ['12 noon', '12:00'],
    ['midnight', '00:00'],
    ['12:00 AM', '00:00'],
    ['12:00 PM', '12:00'],
    ['12:30 AM', '00:30'],
    ['12:30 PM', '12:30'],
    ['12 AM', '00:00'],
    ['12 PM', '12:00'],
    ['0:00', '00:00'],
    ['00:15', '00:15'],
    ['23:59', '23:59'],
    ['12/20/26 18:30', '18:30'],
    ['12/20/2026 6:30 PM', '18:30'],
    ['2026-12-20 18:30:00', '18:30'],
    ['2026-12-20T18:30:00', '18:30'],
    ['2026-12-20T18:30:00.000Z', '18:30'],
    ['0.5', '12:00'],
    ['.75', '18:00'],
    ['  6:30   PM ', '18:30'],
  ])('%s → %s', (input, expected) => {
    expect(parseTimeOfDay(input)).toBe(expected);
  });

  it.each(['', 'TBD', '13:00 PM', '0:30 AM', '24:00', '6:60', 'Ceremony', '12/20/2026', '5', '#3', '1.5'])(
    'rejects %p', (input) => {
      expect(parseTimeOfDay(input)).toBeNull();
    });
});

// ── 2. parseTimeRange ────────────────────────────────────────────────────────

describe('parseTimeRange', () => {
  it.each([
    ['6:00 PM - 6:30 PM', '18:00', '18:30'],
    ['6:00 PM – 6:30 PM', '18:00', '18:30'],
    ['6:00PM—6:30PM', '18:00', '18:30'],
    ['6:00-6:30 PM', '18:00', '18:30'],
    ['6:00 - 6:30pm', '18:00', '18:30'],
    ['11:30-12:30 PM', '11:30', '12:30'],
    ['12:00-1:00 PM', '12:00', '13:00'],
    ['10:00-11:00 AM', '10:00', '11:00'],
    ['18:00 to 18:30', '18:00', '18:30'],
    ['18:00 until 19:00', '18:00', '19:00'],
    ['11:30 PM - 12:30 AM', '23:30', '00:30'],
    ['6 PM - 7 PM', '18:00', '19:00'],
    ['6-7 PM', '18:00', '19:00'],
    ['10-11 am', '10:00', '11:00'],
    ['11-1 PM', '11:00', '13:00'],
    ['6-7:30pm', '18:00', '19:30'],
    ['9:00 AM - noon', '09:00', '12:00'],
  ])('%s → %s–%s', (input, start, end) => {
    expect(parseTimeRange(input)).toEqual({ start, end });
  });

  it.each(['', '6:00 PM', 'Ceremony - Garden', '6:00 - 7:00 - 8:00', 'TBD - 6 PM', '1-2', '25-7 PM', 'Day 1 - 6 PM'])('rejects %p', (input) => {
    expect(parseTimeRange(input)).toBeNull();
  });
});

// ── 3. parseDuration ─────────────────────────────────────────────────────────

describe('parseDuration', () => {
  it.each([
    ['5', 5],
    ['5 min', 5],
    ['5 mins', 5],
    ['5m', 5],
    ["5'", 5],
    ['15 minutes', 15],
    ['1h 30m', 90],
    ['1 hr 30 min', 90],
    ['1h30', 90],
    ['2 hours', 120],
    ['1.5 hrs', 90],
    ['1:30', 90],
    ['0:05:00', 5],
    ['00:45:00', 45],
    ['1 hour 15 minutes', 75],
  ])('%s → %d', (input, expected) => {
    expect(parseDuration(input)).toBe(expected);
  });

  it.each(['', 'TBD', 'n/a', 'soon'])('rejects %p', (input) => {
    expect(parseDuration(input)).toBeNull();
  });
});

describe('crossesMidnight', () => {
  it('detects 23:30 → 00:15 as a midnight crossing', () => {
    expect(crossesMidnight('23:30', '00:15')).toBe(true);
    expect(crossesMidnight('22:00', '01:00')).toBe(true);
  });
  it('does not treat a small backwards step as a midnight crossing', () => {
    expect(crossesMidnight('19:00', '18:30')).toBe(false);
    expect(crossesMidnight('18:00', '19:00')).toBe(false);
  });
});

// ── 4. Real .xlsx files ──────────────────────────────────────────────────────

describe('real .xlsx workbooks', () => {
  it('reads Excel h:mm AM/PM time cells via raw:false', () => {
    const [{ data }] = xlsxRoundTrip({
      'Run of Show': [
        ['Title', 'Start Time', 'End Time', 'Speaker', 'Room'],
        ['Doors Open', tm(18, 0), tm(18, 30), '', 'Lobby'],
        ['Welcome Remarks', tm(18, 30), tm(18, 45), 'Jane Doe', 'Ballroom'],
        ['Dinner Service', tm(18, 45), tm(20, 0), '', 'Ballroom'],
      ],
    });
    expect(data).not.toBeNull();
    expect(data!.rows[0][1]).toBe('6:00 PM');
    const { cues, issues, targets } = importSheet(data!);
    expect(targets).toEqual(['title', 'startTime', 'endTime', { field: 'presenter' }, { field: 'location' }]);
    expect(cues.map((c) => [c.title, c.startTime, c.endTime])).toEqual([
      ['Doors Open', '18:00', '18:30'],
      ['Welcome Remarks', '18:30', '18:45'],
      ['Dinner Service', '18:45', '20:00'],
    ]);
    expect(cues[1].fieldValues).toEqual({ presenter: 'Jane Doe', location: 'Ballroom' });
    expect(issues).toEqual([]);
  });

  it('reads 24h hh:mm cells and datetime m/d/yy h:mm cells', () => {
    const [{ data }] = xlsxRoundTrip({
      Sheet1: [
        ['Segment', 'Start', 'End'],
        ['Keynote', dtm(9, 0), dtm(9, 45)],
        ['Panel', tm(9, 45, 'hh:mm'), tm(10, 30, 'hh:mm')],
        ['Break', tm(10, 30, 'h:mm:ss AM/PM'), '10:45 AM'],
      ],
    });
    const { cues, issues } = importSheet(data!);
    expect(cues.map((c) => [c.title, c.startTime, c.endTime])).toEqual([
      ['Keynote', '09:00', '09:45'],
      ['Panel', '09:45', '10:30'],
      ['Break', '10:30', '10:45'],
    ]);
    expect(issues).toEqual([]);
  });

  it('wedding timeline: title + date rows above header, Cue # numbering, Time column, Vendor/Contact not grabbed', () => {
    const [{ data }] = xlsxRoundTrip({
      Timeline: [
        ['Smith–Jones Wedding — Day-of Timeline'],
        ['Saturday, December 20, 2026', '', 'The Grand Hall'],
        [],
        ['Cue #', 'Time', 'Event', 'Vendor', 'Contact', 'Notes'],
        [1, tm(15, 30), 'Ceremony Seating', 'Venue', 'Ann 555-0101', ''],
        [2, tm(16, 0), 'Ceremony', 'Officiant', 'Rev. Lee', 'Unplugged'],
        [3, tm(16, 30), 'Cocktail Hour', 'Caterer', 'Bob 555-0102', ''],
        [4, tm(17, 30), 'Grand Entrance', 'DJ', 'DJ Max', 'Song: TBD'],
      ],
    });
    expect(data!.headers).toEqual(['Cue #', 'Time', 'Event', 'Vendor', 'Contact', 'Notes']);
    const { cues, targets, newFields, issues } = importSheet(data!);
    expect(targets[0]).toBe('skip'); // numbering column
    expect(targets[1]).toBe('startTime');
    expect(targets[2]).toBe('title');
    expect(targets[3]).toEqual({ newField: 'Vendor' });
    expect(targets[4]).toEqual({ newField: 'Contact' });
    expect(targets[5]).toEqual({ field: 'notes' });
    expect(newFields.map((f) => f.id)).toEqual(['vendor', 'contact']);
    expect(cues.map((c) => [c.title, c.startTime, c.endTime])).toEqual([
      ['Ceremony Seating', '15:30', '16:00'],
      ['Ceremony', '16:00', '16:30'],
      ['Cocktail Hour', '16:30', '17:30'],
      ['Grand Entrance', '17:30', '17:45'],
    ]);
    expect(cues[0].inferred).toEqual(['endTime']);
    expect(cues[3].inferred).toEqual(['endTime']);
    expect(cues[1].fieldValues).toEqual({ vendor: 'Officiant', contact: 'Rev. Lee', notes: 'Unplugged' });
    expect(issues).toEqual([]);
  });

  it('extra sheets: picks the sheet with times, ignores a cover sheet, keeps blank columns out', () => {
    const sheets = xlsxRoundTrip({
      Cover: [['Acme Summit 2026'], ['Producer', 'Kim'], ['Version', '3']],
      Agenda: [
        ['Session', '', 'Time In', 'Time Out', 'Presenter', 'Attendees'],
        ['Opening Video', '', tm(9, 0), tm(9, 5), '', 300],
        ['CEO Keynote', '', tm(9, 5), tm(9, 50), 'Pat CEO', 300],
      ],
      Contacts: [['Name', 'Phone'], ['Kim', '555']],
    });
    const fields = DEFAULT_FIELDS;
    const pick = sheets.filter((s) => s.data).find((s) => autoMapColumns(s.data!, fields).includes('startTime'));
    expect(pick!.name).toBe('Agenda');
    const data = pick!.data!;
    expect(data.headers).toEqual(['Session', 'Time In', 'Time Out', 'Presenter', 'Attendees']);
    const { targets, cues, issues } = importSheet(data);
    expect(colOf(data, targets, 'Time In')).toBe('startTime');
    expect(colOf(data, targets, 'Time Out')).toBe('endTime');
    expect(colOf(data, targets, 'Presenter')).toEqual({ field: 'presenter' });
    expect(colOf(data, targets, 'Attendees')).toEqual({ newField: 'Attendees' });
    // "Session" isn't a known title synonym — it's left as a new field rather than guessed.
    expect(cues.map((c) => [c.startTime, c.endTime])).toEqual([['09:00', '09:05'], ['09:05', '09:50']]);
    expect(issues).toEqual([]);
  });

  it('Duration / Length / Mins columns fill the end time', () => {
    for (const header of ['Duration', 'Length', 'Mins']) {
      const [{ data }] = xlsxRoundTrip({
        S: [
          ['Cue', 'Description', 'Start', header],
          [1, 'Walk-in music', tm(19, 0), 10],
          [2, 'Host intro', tm(19, 10), '5 min'],
          [3, 'Band set', '', '45'],
        ],
      });
      const { targets, cues, issues } = importSheet(data!);
      expect(targets).toEqual(['skip', 'title', 'startTime', 'duration']);
      expect(cues.map((c) => [c.title, c.startTime, c.endTime])).toEqual([
        ['Walk-in music', '19:00', '19:10'],
        ['Host intro', '19:10', '19:15'],
        ['Band set', '19:15', '20:00'],
      ]);
      expect(cues[2].inferred).toEqual(['startTime', 'endTime']);
      expect(issues).toEqual([]);
    }
  });

  it('Excel [h]:mm:ss duration cells', () => {
    const [{ data }] = xlsxRoundTrip({
      S: [
        ['Segment', 'Start', 'Duration'],
        ['Video', tm(20, 0), { v: 5 / 1440, z: '[h]:mm:ss' }],
        ['Toast', '', { v: 3 / 1440, z: '[h]:mm:ss' }],
      ],
    });
    const { cues } = importSheet(data!);
    expect(cues.map((c) => [c.startTime, c.endTime])).toEqual([['20:00', '20:05'], ['20:05', '20:08']]);
  });

  it('a single Time column holding ranges fills both start and end', () => {
    const [{ data }] = xlsxRoundTrip({
      S: [
        ['Time', 'Agenda Item', 'Speaker'],
        ['8:00-9:00 AM', 'Registration & Breakfast', ''],
        ['9:00 AM - 9:15 AM', 'Welcome', 'MC'],
        ['11:30-12:30 PM', 'Lunch', ''],
        ['12:30 PM to 1:15 PM', 'Fireside Chat', 'Guest'],
      ],
    });
    const { targets, cues, issues } = importSheet(data!);
    expect(targets).toEqual(['startTime', 'title', { field: 'presenter' }]);
    expect(cues.map((c) => [c.startTime, c.endTime])).toEqual([
      ['08:00', '09:00'], ['09:00', '09:15'], ['11:30', '12:30'], ['12:30', '13:15'],
    ]);
    expect(cues.every((c) => !c.inferred)).toBe(true);
    expect(issues).toEqual([]);
  });

  it('"Event Type" / "Vendor" / "Agenda" headers are not taken as the title or end time', () => {
    const [{ data }] = xlsxRoundTrip({
      S: [
        ['Event Type', 'Session Title', 'Start', 'Vendor', 'Agenda'],
        ['Plenary', 'Opening', tm(9, 0), 'AV Co', 'Day 1'],
        ['Breakout', 'Workshop A', tm(10, 0), '', 'Day 1'],
      ],
    });
    const { targets } = importSheet(data!);
    expect(colOf(data!, targets, 'Session Title')).toBe('title');
    expect(colOf(data!, targets, 'Event Type')).toEqual({ newField: 'Event Type' });
    expect(colOf(data!, targets, 'Vendor')).toEqual({ newField: 'Vendor' });
    expect(colOf(data!, targets, 'Agenda')).toEqual({ newField: 'Agenda' });
    expect(targets.filter((t) => t === 'endTime')).toEqual([]);
  });

  it('stage-manager sheet: a text "Cue" column (LX Q1…) does not steal the title from "Description"', () => {
    const [{ data }] = xlsxRoundTrip({
      S: [
        ['Cue', 'Description', 'Time'],
        ['LX Q1', 'House to half', tm(19, 30)],
        ['SQ A', 'Preshow music out', tm(19, 31)],
        ['LX Q2', 'Blackout', tm(19, 32)],
      ],
    });
    const { targets, cues } = importSheet(data!);
    expect(targets[1]).toBe('title');
    expect(targets[0]).toEqual({ newField: 'Cue' });
    expect(cues[0].title).toBe('House to half');
  });

  it('cross-midnight gala imported from xlsx lands post-midnight cues on the next day', () => {
    const [{ data }] = xlsxRoundTrip({
      S: [
        ['Cue', 'Segment', 'Start'],
        [1, 'Band Set 2', tm(22, 0)],
        [2, 'Countdown', tm(23, 30)],
        [3, 'Late Night Snack', tm(0, 15)],
        [4, 'Last Call', tm(1, 0)],
      ],
    });
    const { cues, issues } = importSheet(data!);
    expect(cues.map((c) => [c.startTime, c.endTime])).toEqual([
      ['22:00', '23:30'], ['23:30', '00:15'], ['00:15', '01:00'], ['01:00', '01:15'],
    ]);
    expect(issues).toEqual([]);
    const times = scheduleCues(cues, new Date('2026-12-20'));
    expect(times.map((t) => [local(t.startTime).d, local(t.startTime).hm, local(t.endTime).d, local(t.endTime).hm])).toEqual([
      [20, '22:00', 20, '23:30'],
      [20, '23:30', 21, '00:15'],
      [21, '00:15', 21, '01:00'],
      [21, '01:00', 21, '01:15'],
    ]);
  });

  it('midnight cell formatted h:mm AM/PM ("12:00 AM") after 23:30 rolls to next day', () => {
    const [{ data }] = xlsxRoundTrip({
      S: [['Segment', 'Start', 'End'], ['Countdown', tm(23, 30), tm(0, 0)], ['Fireworks', tm(0, 0), tm(0, 10)]],
    });
    expect(data!.rows[0][2]).toBe('12:00 AM');
    const { cues, issues } = importSheet(data!);
    expect(cues.map((c) => [c.startTime, c.endTime])).toEqual([['23:30', '00:00'], ['00:00', '00:10']]);
    expect(issues).toEqual([]);
    const t = scheduleCues(cues, new Date('2026-12-20'));
    expect(local(t[0].endTime)).toMatchObject({ d: 21, hm: '00:00' });
    expect(local(t[1].startTime)).toMatchObject({ d: 21, hm: '00:00' });
  });
});

// ── 5. CSV files ─────────────────────────────────────────────────────────────

describe('CSV files and pasted text', () => {
  const csv = [
    'Acme Conference Run of Show,,,,',
    'Day 1 - Dec 20 2026,,,,',
    'Start,End,Title,Speaker,Notes',
    '8:00 AM,8:30 AM,Registration,,"Badges, lanyards"',
    '8:30 AM,9:00 AM,Welcome,"Smith, John","Walk-on: ""Eye of the Tiger"""',
    '9:00 AM,,Keynote,"Doe, Jane",',
  ].join('\r\n');

  it('reads a .csv file with title rows and quoted commas', () => {
    const data = csvFile(csv)!;
    expect(data.headers).toEqual(['Start', 'End', 'Title', 'Speaker', 'Notes']);
    const { cues, issues } = importSheet(data);
    expect(cues.map((c) => [c.title, c.startTime, c.endTime, c.fieldValues.presenter ?? ''])).toEqual([
      ['Registration', '08:00', '08:30', ''],
      ['Welcome', '08:30', '09:00', 'Smith, John'],
      ['Keynote', '09:00', '09:15', 'Doe, Jane'],
    ]);
    expect(cues[0].fieldValues.notes).toBe('Badges, lanyards');
    expect(cues[1].fieldValues.notes).toBe('Walk-on: "Eye of the Tiger"');
    expect(issues).toEqual([]);
  });

  it('parses the same CSV pasted as text', () => {
    const data = parsePastedText(csv)!;
    expect(data.headers).toEqual(['Start', 'End', 'Title', 'Speaker', 'Notes']);
    expect(data.rows[1][3]).toBe('Smith, John');
    expect(data.rows[1][4]).toBe('Walk-on: "Eye of the Tiger"');
  });

  it('TSV pasted from Excel, with quoted cells containing tabs and newlines', () => {
    const tsv = [
      'Time\tSegment\tPresenter\tNotes',
      '6:00 PM\tCocktails\t\t"Passed apps\nBar opens"',
      '7:00 PM\tDinner\tChef Ann\t"Course 1\tCourse 2"',
      '8:15 PM\tSpeeches\t"Best Man, Maid of Honor"\t',
      '',
    ].join('\r\n');
    const data = parsePastedText(tsv)!;
    expect(data.headers).toEqual(['Time', 'Segment', 'Presenter', 'Notes']);
    expect(data.rows).toHaveLength(3);
    expect(data.rows[0][3]).toBe('Passed apps\nBar opens');
    expect(data.rows[1][3]).toBe('Course 1\tCourse 2');
    const { cues, issues } = importSheet(data);
    expect(cues.map((c) => [c.title, c.startTime, c.endTime])).toEqual([
      ['Cocktails', '18:00', '19:00'], ['Dinner', '19:00', '20:15'], ['Speeches', '20:15', '20:30'],
    ]);
    expect(cues[2].fieldValues.presenter).toBe('Best Man, Maid of Honor');
    expect(issues).toEqual([]);
  });

  it('semicolon CSV (European Excel export)', () => {
    const text = 'Beginn;Ende;Titel\nStart;End;Title\n18:00;18:30;Empfang\n18:30;19:00;"Rede; Bürgermeister"';
    const data = parsePastedText(text)!;
    expect(data.headers).toEqual(['Start', 'End', 'Title']);
    expect(data.rows[1]).toEqual(['18:30', '19:00', 'Rede; Bürgermeister']);
  });

  it('semicolon CSV whose times use decimals and titles have commas', () => {
    const text = 'Start;End;Title\n18.00;18.30;Dinner, Wine\n18.30;19.00;Toast';
    const data = parsePastedText(text)!;
    const { cues } = importSheet(data);
    expect(cues.map((c) => [c.title, c.startTime, c.endTime])).toEqual([
      ['Dinner, Wine', '18:00', '18:30'], ['Toast', '18:30', '19:00'],
    ]);
  });

  it('semicolon CSV with an un-padded title row above the table', () => {
    const text = 'Run of Show\nSmith Wedding, Dec 20\nStart;End;Title\n18:00;18:30;Dinner, Wine\n18:30;19:00;Toast';
    const data = parsePastedText(text)!;
    expect(data.headers).toEqual(['Start', 'End', 'Title']);
    expect(data.rows[0]).toEqual(['18:00', '18:30', 'Dinner, Wine']);
  });

  it('times with no-break / narrow no-break spaces (Numbers, web copy) parse', () => {
    expect(parseTimeOfDay('6:30\u00a0PM')).toBe('18:30');
    expect(parseTimeOfDay('6:30\u202fPM')).toBe('18:30');
  });

  it('a .csv with datetime text keeps its time when read with raw:true (wizard bug: default read drops it)', () => {
    const text = 'Start,End,Title\n12/20/2026 18:30,2026-12-20 19:00,Dinner\n';
    const bytes = Uint8Array.from(Buffer.from(text, 'utf8'));
    const viaWizard = XLSX.read(bytes, { type: 'array' });
    const wizardGrid: string[][] = XLSX.utils.sheet_to_json(viaWizard.Sheets[viaWizard.SheetNames[0]], { header: 1, raw: false, defval: '', blankrows: false });
    // Documented current wizard behavior: SheetJS turns the cell into a date and
    // renders it date-only, so the time is lost before the engine sees it.
    expect(wizardGrid[1][0]).toBe('12/20/26');
    const fixed = XLSX.read(bytes, { type: 'array', raw: true });
    const grid: string[][] = XLSX.utils.sheet_to_json(fixed.Sheets[fixed.SheetNames[0]], { header: 1, raw: false, defval: '', blankrows: false });
    const { cues } = importSheet(gridToSheet(grid)!);
    expect([cues[0].startTime, cues[0].endTime]).toEqual(['18:30', '19:00']);
  });

  it('parseDelimited keeps a quote that appears mid-cell literally', () => {
    expect(parseDelimited('a,6" riser,c', ',')).toEqual([['a', '6" riser', 'c']]);
  });

  it('returns null for a header with no data rows', () => {
    expect(parsePastedText('Title\tStart\tEnd\n')).toBeNull();
    expect(parsePastedText('')).toBeNull();
  });
});

// ── 6. Header variations ─────────────────────────────────────────────────────

describe('autoMapColumns header variations', () => {
  const rows = (n: number, f: (i: number) => string[]) => Array.from({ length: n }, (_, i) => f(i));

  it('Start/End with "(EST)" suffixes', () => {
    const data: SheetData = {
      headers: ['Scheduled Start (EST)', 'Scheduled End (EST)', 'Item Description'],
      rows: rows(3, (i) => [`${9 + i}:00 AM`, `${9 + i}:45 AM`, `Talk ${i}`]),
    };
    expect(autoMapColumns(data, DEFAULT_FIELDS)).toEqual(['startTime', 'endTime', 'title']);
  });

  it('Speaker → presenter, Room → location only when those fields exist', () => {
    const data: SheetData = { headers: ['Title', 'Start', 'Speaker', 'Room'], rows: [['A', '9:00', 'X', 'Y']] };
    expect(autoMapColumns(data, DEFAULT_FIELDS)).toEqual(['title', 'startTime', { field: 'presenter' }, { field: 'location' }]);
    expect(autoMapColumns(data, [])).toEqual(['title', 'startTime', { newField: 'Speaker' }, { newField: 'Room' }]);
  });

  it('a "Time" column of plain cue numbers is not a start time', () => {
    const data: SheetData = { headers: ['#', 'Cue', 'Start'], rows: [['1', 'Intro', '9:00'], ['2', 'Talk', '9:10']] };
    expect(autoMapColumns(data, DEFAULT_FIELDS)).toEqual(['skip', 'title', 'startTime']);
  });

  it('headerless time columns are sniffed from content', () => {
    const data: SheetData = {
      headers: ['What', '', ''],
      rows: [['Intro', '6:00 PM', '6:10 PM'], ['Talk', '6:10 PM', '6:40 PM']],
    };
    expect(autoMapColumns(data, DEFAULT_FIELDS)).toEqual(['title', 'startTime', 'endTime']);
  });

  it('"Start Date" / "End Date" columns are not taken as times', () => {
    const data: SheetData = {
      headers: ['Title', 'Start Date', 'End Date', 'Time'],
      rows: [['Gala', '12/20/2026', '12/20/2026', '6:00 PM'], ['Dinner', '12/20/2026', '12/20/2026', '7:00 PM']],
    };
    expect(autoMapColumns(data, DEFAULT_FIELDS)).toEqual([
      'title', { newField: 'Start Date' }, { newField: 'End Date' }, 'startTime',
    ]);
  });

  it('a "Call Time" column is not sniffed as the end when a duration column exists', () => {
    const data: SheetData = {
      headers: ['Segment', 'Start', 'Duration', 'Call Time'],
      rows: [['Band', '8:00 PM', '45', '6:00 PM'], ['DJ', '8:45 PM', '60', '7:30 PM']],
    };
    const targets = autoMapColumns(data, DEFAULT_FIELDS);
    expect(targets).toEqual(['title', 'startTime', 'duration', { newField: 'Call Time' }]);
    expect(buildCues(data, targets, DEFAULT_FIELDS).issues).toEqual([]);
  });

  it('a time column that is mostly before the start is not sniffed as the end', () => {
    const data: SheetData = {
      headers: ['Segment', 'Time', 'Call Time'],
      rows: [['Band', '8:00 PM', '6:00 PM'], ['DJ', '9:00 PM', '7:30 PM']],
    };
    expect(autoMapColumns(data, DEFAULT_FIELDS)).toEqual(['title', 'startTime', { newField: 'Call Time' }]);
  });

  it('sniffs an unlabeled end column that really holds ends, including past midnight', () => {
    const data: SheetData = {
      headers: ['Segment', 'Time', 'Until?'],
      rows: [['Band', '10:00 PM', '11:30 PM'], ['DJ', '11:30 PM', '1:00 AM']],
    };
    expect(autoMapColumns(data, DEFAULT_FIELDS)).toEqual(['title', 'startTime', 'endTime']);
  });

  it('a project field literally named "Description" keeps its column', () => {
    const fields: CustomField[] = [{ id: 'description', label: 'Description', type: 'text' }];
    const data: SheetData = { headers: ['Segment', 'Description', 'Start'], rows: [['A', 'long text', '9:00']] };
    expect(autoMapColumns(data, fields)).toEqual(['title', { field: 'description' }, 'startTime']);
  });

  it('"Time" + "End" sheet, plus "Attendees" and "Contact" stay new fields', () => {
    const data: SheetData = {
      headers: ['Time', 'End', 'Activity', 'Attendees', 'Contact'],
      rows: [['10:00', '10:30', 'Brunch', '40', 'Sam']],
    };
    expect(autoMapColumns(data, DEFAULT_FIELDS)).toEqual([
      'startTime', 'endTime', 'title', { newField: 'Attendees' }, { newField: 'Contact' },
    ]);
  });
});

// ── 7. Inference ─────────────────────────────────────────────────────────────

describe('buildCues inference', () => {
  const T: MapTarget[] = ['title', 'startTime', 'endTime'];
  const sheet = (rows: string[][]): SheetData => ({ headers: ['Title', 'Start', 'End'], rows });

  it('missing end → next start; last cue → 15-minute default', () => {
    const { cues } = buildCues(sheet([['A', '9:00', ''], ['B', '9:20', ''], ['C', '9:45', '']]), T, []);
    expect(cues.map((c) => c.endTime)).toEqual(['09:20', '09:45', '10:00']);
    expect(cues.map((c) => c.inferred)).toEqual([['endTime'], ['endTime'], ['endTime']]);
  });

  it('honours defaultDurationMin', () => {
    const { cues } = buildCues(sheet([['A', '9:00', '']]), T, [], { defaultDurationMin: 30 });
    expect(cues[0].endTime).toBe('09:30');
  });

  it('missing start → previous end; first cue → defaultStart', () => {
    const { cues, issues } = buildCues(sheet([['A', '', '9:30'], ['B', '', '10:00'], ['C', '', '']]), T, [], { defaultStart: '09:00' });
    expect(cues.map((c) => [c.startTime, c.endTime])).toEqual([['09:00', '09:30'], ['09:30', '10:00'], ['10:00', '10:15']]);
    expect(cues[0].inferred).toEqual(['startTime']);
    expect(cues[2].inferred).toEqual(['startTime', 'endTime']);
    expect(issues).toEqual([]);
  });

  it('no start column at all: cues run back to back from defaultStart using durations', () => {
    const data: SheetData = { headers: ['Segment', 'Mins'], rows: [['A', '10'], ['B', '20'], ['C', '']] };
    const targets = autoMapColumns(data, []);
    expect(targets).toEqual(['title', 'duration']);
    const { cues, issues } = buildCues(data, targets, [], { defaultStart: '19:00' });
    expect(cues.map((c) => [c.startTime, c.endTime])).toEqual([['19:00', '19:10'], ['19:10', '19:30'], ['19:30', '19:45']]);
    expect(issues).toEqual([]);
  });

  it('first cue with no start and no defaultStart is flagged, not invented', () => {
    const { cues, issues } = buildCues(sheet([['A', '', '']]), T, []);
    expect(cues[0].startTime).toBe('');
    expect(issues[0].reasons).toContain('Missing start time');
  });

  it('an explicit end beats a duration; duration beats next start', () => {
    const data: SheetData = { headers: ['Title', 'Start', 'End', 'Duration'], rows: [['A', '9:00', '9:10', '30'], ['B', '9:10', '', '5'], ['C', '9:30', '', '']] };
    const { cues } = buildCues(data, ['title', 'startTime', 'endTime', 'duration'], []);
    expect(cues.map((c) => c.endTime)).toEqual(['09:10', '09:15', '09:45']);
    expect(cues[0].inferred).toBeUndefined();
  });

  it('does not use an earlier next-start as the end (out-of-order row)', () => {
    const { cues } = buildCues(sheet([['A', '19:00', ''], ['B', '18:30', '']]), T, []);
    expect(cues[0].endTime).toBe('19:15');
  });

  it('missing end crossing midnight uses next start', () => {
    const { cues, issues } = buildCues(sheet([['A', '11:45 PM', ''], ['B', '12:15 AM', '']]), T, []);
    expect(cues.map((c) => [c.startTime, c.endTime])).toEqual([['23:45', '00:15'], ['00:15', '00:30']]);
    expect(issues).toEqual([]);
  });

  it('duration past midnight wraps', () => {
    const data: SheetData = { headers: ['Title', 'Start', 'Length'], rows: [['Afterparty', '11:00 PM', '2 hours']] };
    const { cues, issues } = buildCues(data, ['title', 'startTime', 'duration'], []);
    expect(cues[0].endTime).toBe('01:00');
    expect(issues).toEqual([]);
  });

  it('unparseable times are kept raw and flagged', () => {
    const { cues, issues } = buildCues(sheet([['A', 'soon', '9:00'], ['B', '9:00', 'after speeches']]), T, []);
    expect(cues[0].startTime).toBe('soon');
    expect(cues[1].endTime).toBe('after speeches');
    expect(issues.map((i) => i.row)).toEqual([0, 1]);
    expect(issues[0].reasons).toEqual(['Start time "soon" not recognized']);
  });

  it('blank rows and rows with only skipped columns are dropped', () => {
    const data: SheetData = { headers: ['#', 'Title', 'Start'], rows: [['1', 'A', '9:00'], ['2', '', ''], ['', '', '']] };
    const { cues } = buildCues(data, ['skip', 'title', 'startTime'], []);
    expect(cues).toHaveLength(1);
  });
});

// ── 8. cueIssues ─────────────────────────────────────────────────────────────

describe('cueIssues', () => {
  it('flags end-before-start that is not a midnight crossing', () => {
    expect(cueIssues(cue('19:00', '18:30'))).toEqual(['End time is before start time']);
    expect(cueIssues(cue('7:00 PM', '6:30 PM'))).toEqual(['End time is before start time']);
  });
  it('accepts a cue running past midnight', () => {
    expect(cueIssues(cue('23:30', '00:15'))).toEqual([]);
    expect(cueIssues(cue('11:30 PM', '12:15 AM'))).toEqual([]);
  });
  it('accepts hand-edited 12h times in the review table', () => {
    expect(cueIssues(cue('6:40 PM', '7 pm'))).toEqual([]);
  });
  it('reports missing times', () => {
    expect(cueIssues(cue('', ''))).toEqual(['Missing start time', 'Missing end time']);
  });
});

// ── 9. Scheduling / project date ─────────────────────────────────────────────

describe('scheduleCues / toDateTimeString with a UTC-midnight project date', () => {
  const projectDate = new Date('2026-12-20'); // as stored: midnight UTC

  it('puts cues on Dec 20 local time', () => {
    const times = scheduleCues([cue('00:30', '01:00'), cue('09:00', '09:30'), cue('18:00', '18:30')], projectDate);
    // 00:30 first cue: no previous cue, so it is the morning of Dec 20.
    for (const t of times) {
      expect(local(t.startTime)).toMatchObject({ y: 2026, mo: 12, d: 20 });
    }
    expect(times.map((t) => local(t.startTime).hm)).toEqual(['00:30', '09:00', '18:00']);
  });

  it('toDateTimeString puts the time on Dec 20 local', () => {
    expect(local(toDateTimeString(projectDate, '18:30'))).toEqual({ y: 2026, mo: 12, d: 20, hm: '18:30' });
    expect(local(toDateTimeString(projectDate, '6:30 PM'))).toEqual({ y: 2026, mo: 12, d: 20, hm: '18:30' });
    expect(local(toDateTimeString(projectDate, '00:05'))).toEqual({ y: 2026, mo: 12, d: 20, hm: '00:05' });
    expect(local(toDateTimeString(projectDate, 'garbage'))).toEqual({ y: 2026, mo: 12, d: 20, hm: '00:00' });
  });

  it('also accepts a project date already at local midnight', () => {
    const t = scheduleCues([cue('18:00', '18:30')], new Date(2026, 11, 20));
    expect(local(t[0].startTime)).toMatchObject({ d: 20, hm: '18:00' });
  });

  it('a cue ending before its start (midnight crossing) ends the next day', () => {
    const t = scheduleCues([cue('23:30', '00:15')], projectDate);
    expect(local(t[0].startTime)).toMatchObject({ d: 20, hm: '23:30' });
    expect(local(t[0].endTime)).toMatchObject({ d: 21, hm: '00:15' });
  });

  it('crosses month/year boundaries (New Year\'s Eve)', () => {
    const t = scheduleCues([cue('23:00', '23:59'), cue('00:00', '00:30')], new Date('2026-12-31'));
    expect(local(t[1].startTime)).toEqual({ y: 2027, mo: 1, d: 1, hm: '00:00' });
  });

  it('a show crossing midnight twice in a multi-day overnight stays monotonic', () => {
    const t = scheduleCues([cue('20:00', '23:00'), cue('23:00', '02:00'), cue('02:00', '04:00')], projectDate);
    const ms = t.flatMap((x) => [new Date(x.startTime).getTime(), new Date(x.endTime).getTime()]);
    for (let i = 1; i < ms.length; i++) expect(ms[i]).toBeGreaterThanOrEqual(ms[i - 1]);
  });

  it('handles the DST-change day in New York without shifting wall-clock times', () => {
    const t = scheduleCues([cue('01:00', '01:30'), cue('09:00', '10:00')], new Date('2026-03-08'));
    expect(t.map((x) => local(x.startTime).hm)).toEqual(['01:00', '09:00']);
    expect(local(t[1].startTime).d).toBe(8);
  });
});

// ── 10. New fields ───────────────────────────────────────────────────────────

describe('new fields', () => {
  const VALID_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;

  it('duplicate new-field names share one field and join values', () => {
    const data: SheetData = { headers: ['Title', 'Mic', 'mic '], rows: [['A', 'HH1', 'Lav 2']] };
    const { newFields, cues } = buildCues(data, ['title', { newField: 'Mic' }, { newField: 'mic ' }], []);
    expect(newFields).toEqual([{ id: 'mic', label: 'Mic', type: 'text' }]);
    expect(cues[0].fieldValues).toEqual({ mic: 'HH1 · Lav 2' });
  });

  it('a new-field name equal to an existing field label reuses that field', () => {
    const data: SheetData = { headers: ['Title', 'Speaker Notes'], rows: [['A', 'Bring clicker']] };
    const { newFields, cues } = buildCues(data, ['title', { newField: 'notes' }], DEFAULT_FIELDS);
    expect(newFields).toEqual([]);
    expect(cues[0].fieldValues).toEqual({ notes: 'Bring clicker' });
  });

  it('a new-field label colliding with an existing id (different label) gets a fresh id', () => {
    const fields: CustomField[] = [{ id: 'notes', label: 'Show Notes', type: 'text' }];
    const data: SheetData = { headers: ['Title', 'Notes'], rows: [['A', 'x']] };
    const { newFields } = buildCues(data, ['title', { newField: 'Notes' }], fields);
    expect(newFields).toEqual([{ id: 'notes2', label: 'Notes', type: 'text' }]);
  });

  it('empty new-field name falls back to the header, then "Column N"', () => {
    const data: SheetData = { headers: ['Title', 'Wardrobe', ''], rows: [['A', 'Gown', 'x']] };
    const { newFields } = buildCues(data, ['title', { newField: '   ' }, { newField: '' }], []);
    expect(newFields.map((f) => [f.id, f.label])).toEqual([['wardrobe', 'Wardrobe'], ['column3', 'Column 3']]);
  });

  it.each([
    ['2nd Mic', 'field2ndMic'],
    ['1', 'field1'],
    ['#', 'field'],
    ['Mic #', 'mic'],
    ['A/V Cue', 'aVCue'],
    ['日本語', 'field'],
    ['Café Order', 'cafOrder'],
    ['__proto__', 'proto'],
    ['Light Cue (LX)', 'lightCueLx'],
  ])('makeFieldId(%p) → %p and matches the Firestore-safe pattern', (label, expected) => {
    const id = makeFieldId(label, new Set());
    expect(id).toBe(expected);
    expect(id).toMatch(VALID_ID);
  });

  it('every new-field id from a messy sheet is unique and Firestore-safe', () => {
    const headers = ['Title', '2nd Mic', '2nd mic!', '#', '!!', 'Notes 2', 'Notes-2', 'Constructor', 'toString', 'hasOwnProperty'];
    const data: SheetData = { headers, rows: [headers.map((_, i) => `v${i}`)] };
    const targets: MapTarget[] = headers.map((h, i) => (i === 0 ? 'title' : { newField: h }));
    const { newFields, cues } = buildCues(data, targets, DEFAULT_FIELDS);
    const ids = newFields.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(VALID_ID);
      expect(DEFAULT_FIELDS.some((f) => f.id === id)).toBe(false);
    }
    // Each column's value lands in its own field untouched.
    expect(Object.keys(cues[0].fieldValues).sort()).toEqual([...ids].sort());
  });

  it('a column whose field id is an Object.prototype name ("constructor") stores just the cell value', () => {
    const data: SheetData = { headers: ['Title', 'Constructor', 'Value Of'], rows: [['Stage build', 'Acme Staging', 'x']] };
    const { cues, newFields } = buildCues(data, ['title', { newField: 'Constructor' }, { newField: 'valueOf' }], []);
    expect(newFields.map((f) => f.id)).toEqual(['constructor', 'valueof']);
    expect(cues[0].fieldValues.constructor).toBe('Acme Staging');
    expect(cues[0].fieldValues.valueof).toBe('x');
  });

  it('new field ids do not collide with step-1 working fields passed as existing', () => {
    const fields: CustomField[] = [...DEFAULT_FIELDS, { id: 'wardrobe', label: 'Wardrobe Notes', type: 'text' }];
    const data: SheetData = { headers: ['Title', 'Wardrobe'], rows: [['A', 'x']] };
    const { newFields } = buildCues(data, ['title', { newField: 'Wardrobe' }], fields);
    expect(newFields[0].id).toBe('wardrobe2');
  });
});

// ── 11. gridToSheet ──────────────────────────────────────────────────────────

describe('gridToSheet', () => {
  it('skips a title row and a two-cell date row above the header', () => {
    const data = gridToSheet([
      ['Annual Gala'],
      ['December 20, 2026', 'Ballroom'],
      ['Start', 'End', 'Segment', 'Notes'],
      ['6:00 PM', '6:30 PM', 'Cocktails', ''],
    ])!;
    expect(data.headers).toEqual(['Start', 'End', 'Segment', 'Notes']);
    expect(data.rows).toHaveLength(1);
  });

  it('prefers the real header even when an info row has more cells', () => {
    const data = gridToSheet([
      ['Client: Acme', 'Producer: Kim', 'Venue: Hall A', 'Date: 12/20/2026', 'Rev 3'],
      ['Time', 'Segment', 'Presenter'],
      ['9:00 AM', 'Open', 'Kim'],
    ])!;
    expect(data.headers).toEqual(['Time', 'Segment', 'Presenter']);
  });

  it('pads ragged rows and drops wholly empty columns', () => {
    const data = gridToSheet([
      ['Title', '', 'Start'],
      ['A', '', '9:00', ''],
      ['B'],
    ])!;
    expect(data.headers).toEqual(['Title', 'Start']);
    expect(data.rows).toEqual([['A', '9:00'], ['B', '']]);
  });

  it('returns null for an empty or header-only grid', () => {
    expect(gridToSheet([])).toBeNull();
    expect(gridToSheet([['Title', 'Start']])).toBeNull();
  });
});

// ── Overhaul: realistic run-of-show sheets ───────────────────────────────────

/** Paste/CSV text → cues the way the wizard does it, with the show start as the anchor. */
function importText(text: string, defaultStart = '19:00', fields: CustomField[] = DEFAULT_FIELDS) {
  const data = parsePastedText(text)!;
  const targets = autoMapColumns(data, fields);
  const result = buildCues(data, targets, fields, { defaultStart });
  return { data, targets, ...result, times: result.cues.map((c) => `${c.startTime}-${c.endTime}`) };
}

/** A real .xlsx read the way the wizard now reads it (cellNF + worksheetToGrid). */
function xlsxSheet(aoa: Cell[][], merges: XLSX.Range[] = []): SheetData | null {
  const ws: XLSX.WorkSheet = {};
  let maxC = 0;
  aoa.forEach((row, r) => row.forEach((cell, c) => {
    if (cell === null || cell === '') return;
    const addr = XLSX.utils.encode_cell({ r, c });
    if (typeof cell === 'string') ws[addr] = { t: 's', v: cell };
    else if (typeof cell === 'number') ws[addr] = { t: 'n', v: cell };
    else ws[addr] = { t: 'n', v: cell.v, z: cell.z };
    maxC = Math.max(maxC, c);
  }));
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: aoa.length - 1, c: maxC } });
  if (merges.length) ws['!merges'] = merges;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const read = XLSX.read(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }), { type: 'array', cellNF: true });
  return gridToSheet(worksheetToGrid(read.Sheets.Sheet1));
}

describe('times written without AM/PM', () => {
  it('an evening sheet in 12-hour time with no AM/PM reads as PM and runs past midnight', () => {
    const r = importText('Segment,Start,End\nDoors,6:00,6:30\nWelcome,6:30,6:45\nDinner,6:45,8:00\nToasts,8:00,8:30\nDancing,8:30,11:30\nLast dance,11:30,12:30\nClose,12:30,1:00');
    expect(r.issues).toEqual([]);
    expect(r.times).toEqual(['18:00-18:30', '18:30-18:45', '18:45-20:00', '20:00-20:30', '20:30-23:30', '23:30-00:30', '00:30-01:00']);
    expect(r.cues[0].meridiem).toEqual(['startTime', 'endTime']);
    const times = scheduleCues(r.cues, new Date('2026-12-20T00:00:00.000Z')).map((t) => [local(t.startTime), local(t.endTime)]);
    expect(times[6][0]).toMatchObject({ d: 21, hm: '00:30' });
    expect(times[5][1]).toMatchObject({ d: 21, hm: '00:30' });
  });

  it('a morning conference rolls from 11:30 into the afternoon', () => {
    const r = importText('Session,Start,End\nRegistration,8:00,9:00\nKeynote,9:00,10:00\nPanel,10:00,11:30\nLunch,11:30,12:30\nWorkshop,12:30,2:00\nWrap,2:00,2:30', '08:00');
    expect(r.issues).toEqual([]);
    expect(r.times).toEqual(['08:00-09:00', '09:00-10:00', '10:00-11:30', '11:30-12:30', '12:30-14:00', '14:00-14:30']);
  });

  it('an end with no AM/PM follows its start ("6:00 PM" → "6:30")', () => {
    const r = importText('Segment,Start,End\nDoors,6:00 PM,6:30\nWelcome,6:30 PM,7:00\nDinner,7:00 PM,8:15');
    expect(r.issues).toEqual([]);
    expect(r.times).toEqual(['18:00-18:30', '18:30-19:00', '19:00-20:15']);
  });

  it('one row with AM/PM sets the half of the day for the rows around it', () => {
    const r = importText('Segment,Start\nCall,5:30\nDoors,7:00 PM\nShow,7:30\nBows,9:45', '09:00');
    expect(r.cues.map((c) => c.startTime)).toEqual(['17:30', '19:00', '19:30', '21:45']);
  });

  it('with no AM/PM anywhere, the show start decides the first cue', () => {
    expect(importText('Segment,Start\nA,7:00\nB,7:30', '19:00').cues.map((c) => c.startTime)).toEqual(['19:00', '19:30']);
    expect(importText('Segment,Start\nA,7:00\nB,7:30', '07:00').cues.map((c) => c.startTime)).toEqual(['07:00', '07:30']);
  });

  it('a 24-hour sheet is left exactly as written', () => {
    const r = importText('Segment,Start,End\nBreakfast,07:00,08:00\nTalks,08:00,12:00\nLunch,12:00,13:00', '19:00');
    expect(r.times).toEqual(['07:00-08:00', '08:00-12:00', '12:00-13:00']);
    expect(r.cues.some((c) => c.meridiem)).toBe(false);
  });

  it('time ranges with no AM/PM in a single column', () => {
    const r = importText('Time,Item\n6-6:30,Cocktails\n6:30-7:15,Dinner\n7:15-9,Dancing', '18:00');
    expect(r.times).toEqual(['18:00-18:30', '18:30-19:15', '19:15-21:00']);
  });
});

describe('time cell formats', () => {
  it.each([
    ['7:00 PM ET', '19:00'], ['7:00pm (EST)', '19:00'], ['19:00 CET', '19:00'], ['~7:30pm', '19:30'],
    ['8:00pm*', '20:00'], ['approx. 9:15 PM', '21:15'], ['@ 7pm', '19:00'], ['730pm', '19:30'],
    ['1130 a.m.', '11:30'], ['19h30', '19:30'], ['7h45', '07:45'], ['19h', '19:00'], ['19:30 Uhr', '19:30'],
    ['46376.770833333', '18:30'], ['midday', '12:00'],
  ])('%s → %s', (input, expected) => {
    expect(parseTimeOfDay(input)).toBe(expected);
  });

  it('military times only parse where the column is known to hold times', () => {
    expect(parseTimeOfDay('1930')).toBeNull();
    expect(parseTimeOfDay('1930', { compact: true })).toBe('19:30');
    expect(parseTimeOfDay('0715', { compact: true })).toBe('07:15');
    expect(parseTimeOfDay('2460', { compact: true })).toBeNull();
    const r = importText('Segment,Start,End\nA,1900,1930\nB,1930,2015');
    expect(r.targets).toEqual(['title', 'startTime', 'endTime']);
    expect(r.times).toEqual(['19:00-19:30', '19:30-20:15']);
  });

  it('a "Cue #" column of 3-digit numbers is still not a time', () => {
    const r = importText('Cue,Segment,Start\n101,A,7:00 PM\n102,B,7:30 PM');
    expect(r.targets[0]).toBe('skip');
  });

  it('TBD / — placeholders are filled in like blanks instead of blocking the import', () => {
    const r = importText('Segment,Start,End\nA,7:00 PM,7:30 PM\nB,TBD,—\nC,8:00 PM,8:30 PM');
    expect(r.issues).toEqual([]);
    expect(r.times[1]).toBe('19:30-20:00');
    expect(r.cues[1].inferred).toEqual(['startTime', 'endTime']);
  });

  it('French headers (Début / Fin) are read as start and end', () => {
    expect(importText('Segment,Début,Fin\nA,19h00,19h30\nB,19h30,20h').times).toEqual(['19:00-19:30', '19:30-20:00']);
  });
});

describe('durations', () => {
  it.each([
    ['30 sec', 1], ['90 sec', 2], ['5m 30s', 6], ['1 hr 30 min', 90], ['~5 min', 5], ['5-10 min', 10],
    ['5 to 10 minutes', 10], ['45"', 1], ["3'", 3], ['0.003472222', 5], ['1.5 hrs', 90], ['2h', 120],
  ])('%s → %d', (input, expected) => {
    expect(parseDuration(input)).toBe(expected);
  });

  it('a duration header can give its unit', () => {
    const r = importText('Segment,Start,Duration (sec)\nVideo,7:00 PM,90\nWalk-on,7:02 PM,30');
    expect(r.times).toEqual(['19:00-19:02', '19:02-19:03']);
    expect(importText('Segment,Start,Length (mm:ss)\nA,7:00 PM,3:30\nB,7:04 PM,2:00').times).toEqual(['19:00-19:04', '19:04-19:06']);
    expect(importText('Segment,Start,Hours\nA,9:00 AM,1.5\nB,10:30 AM,2').times).toEqual(['09:00-10:30', '10:30-12:30']);
  });

  it('"5:00" durations are read as minutes:seconds when the start times say so', () => {
    const r = importText('Segment,Start,Duration\nA,7:00 PM,05:00\nB,7:05 PM,03:30\nC,7:09 PM,10:00');
    expect(r.times).toEqual(['19:00-19:05', '19:05-19:09', '19:09-19:19']);
  });

  it('"0:30" durations stay hours:minutes when the start times say so', () => {
    const r = importText('Segment,Start,Duration\nA,7:00 PM,0:30\nB,7:30 PM,1:15\nC,8:45 PM,0:15');
    expect(r.times).toEqual(['19:00-19:30', '19:30-20:45', '20:45-21:00']);
  });

  it('a "Time" column of "5 min" lengths is the duration, not the start', () => {
    const r = importText('Item,Time,Notes\nWelcome,5 min,x\nVideo,10 min,y', '19:00');
    expect(r.targets).toEqual(['title', 'duration', { field: 'notes' }]);
    expect(r.times).toEqual(['19:00-19:05', '19:05-19:15']);
  });

  it('a running-time column that counts up from 0:00 places cues from the show start', () => {
    const r = importText('Segment,Running Time\nOpen,0:00\nHost,0:05\nAward 1,0:12\nBand,0:30', '20:00');
    expect(r.targets[1]).toBe('offset');
    expect(r.times).toEqual(['20:00-20:05', '20:05-20:12', '20:12-20:30', '20:30-20:45']);
  });

  it('an "Elapsed" column next to real starts only fills the gaps', () => {
    const r = importText('Segment,Start,Elapsed\nA,8:00 PM,0:00\nB,,0:10\nC,8:30 PM,0:30', '20:00');
    expect(r.cues.map((c) => c.startTime)).toEqual(['20:00', '20:10', '20:30']);
  });
});

describe('rows that are not cues', () => {
  it('a Total footer is dropped', () => {
    const r = importText('Segment,Start,Duration\nA,7:00 PM,10\nB,7:10 PM,20\nTotal,,30\nGrand total run time,,0:30');
    expect(r.cues.map((c) => c.title)).toEqual(['A', 'B']);
  });

  it('a header repeated further down is dropped', () => {
    const r = importText('Segment,Start,End\nA,7:00 PM,7:30 PM\nSegment,Start,End\nB,7:30 PM,8:00 PM');
    expect(r.cues.map((c) => c.title)).toEqual(['A', 'B']);
    expect(r.issues).toEqual([]);
  });

  it('a section row with only a title sits between its neighbours', () => {
    const r = importText('Segment,Start,End\nDoors,7:00 PM,7:30 PM\nACT ONE,,\nOverture,7:30 PM,7:40 PM');
    expect(r.times).toEqual(['19:00-19:30', '19:30-19:30', '19:30-19:40']);
    expect(r.issues).toEqual([]);
  });
});

describe('headers', () => {
  it('Topic / Time Slot / Speaker sheet', () => {
    const r = importText('Topic,Time Slot,Speaker\nKeynote,9:00-10:00 AM,Ann\nPanel,10:00-11:00 AM,Bob', '09:00');
    expect(r.targets).toEqual(['title', 'startTime', { field: 'presenter' }]);
    expect(r.times).toEqual(['09:00-10:00', '10:00-11:00']);
  });

  it('a two-row header ("Time" over "Start | End") keeps every column', () => {
    const sheet = gridToSheet([
      ['Smith Wedding', '', '', ''],
      ['Segment', 'Time', '', 'Who'],
      ['', 'Start', 'End', ''],
      ['Ceremony', '5:00 PM', '5:30 PM', 'Officiant'],
    ])!;
    expect(sheet.headers).toEqual(['Segment', 'Start', 'End', 'Who']);
    expect(sheet.rows).toEqual([['Ceremony', '5:00 PM', '5:30 PM', 'Officiant']]);
  });

  it('a second header row that just repeats the first is not merged twice', () => {
    const sheet = gridToSheet([['Segment', 'Start'], ['Segment', 'Start'], ['A', '7:00 PM']])!;
    expect(sheet.headers).toEqual(['Segment', 'Start']);
  });
});

describe('real .xlsx cells read by value', () => {
  it('a date-time cell formatted to show only the date keeps its time', () => {
    const data = xlsxSheet([['Segment', 'Start'], ['Doors', dtm(18, 30, 'm/d/yy')]])!;
    expect(importSheet(data).cues[0].startTime).toBe('18:30');
  });

  it('a 5-minute duration formatted mm:ss ("05:00") is 5 minutes, not 5 hours', () => {
    const data = xlsxSheet([['Segment', 'Start', 'Duration'], ['Video', tm(19, 0), tm(0, 5, 'mm:ss')], ['Host', tm(19, 5), tm(0, 2, 'mm:ss')]])!;
    const r = importSheet(data);
    expect(r.cues.map((c) => `${c.startTime}-${c.endTime}`)).toEqual(['19:00-19:05', '19:05-19:07']);
  });

  it('Excel float error does not turn 6:30 into 6:29', () => {
    const data = xlsxSheet([['Segment', 'Start'], ['Doors', { v: 0.7708333, z: 'h:mm AM/PM' }]])!;
    expect(importSheet(data).cues[0].startTime).toBe('18:30');
  });

  it('Excel morning times in a 24-hour format are not flipped to PM by the show start', () => {
    const data = xlsxSheet([['Session', 'Start', 'End'], ['Breakfast', tm(8, 0, 'h:mm'), tm(9, 0, 'h:mm')], ['Keynote', tm(9, 0, 'h:mm'), tm(10, 0, 'h:mm')]])!;
    const r = buildCues(data, autoMapColumns(data, DEFAULT_FIELDS), DEFAULT_FIELDS, { defaultStart: '19:00' });
    expect(r.cues.map((c) => `${c.startTime}-${c.endTime}`)).toEqual(['08:00-09:00', '09:00-10:00']);
  });

  it('a title merged down a two-row header, and a room merged down a block of cues', () => {
    const data = xlsxSheet([
      ['Segment', 'Time', '', 'Room'],
      ['', 'Start', 'End', ''],
      ['Keynote', tm(9, 0), tm(10, 0), 'Ballroom'],
      ['Panel', tm(10, 0), tm(11, 0), ''],
      ['Lunch', tm(11, 0), tm(12, 0), 'Terrace'],
    ], [
      { s: { r: 0, c: 0 }, e: { r: 1, c: 0 } },
      { s: { r: 0, c: 1 }, e: { r: 0, c: 2 } },
      { s: { r: 0, c: 3 }, e: { r: 1, c: 3 } },
      { s: { r: 2, c: 3 }, e: { r: 3, c: 3 } },
    ])!;
    expect(data.headers).toEqual(['Segment', 'Start', 'End', 'Room']);
    const r = importSheet(data);
    expect(r.cues.map((c) => c.title)).toEqual(['Keynote', 'Panel', 'Lunch']);
    expect(r.cues.map((c) => c.fieldValues.location)).toEqual(['Ballroom', 'Ballroom', 'Terrace']);
    expect(r.cues.map((c) => `${c.startTime}-${c.endTime}`)).toEqual(['09:00-10:00', '10:00-11:00', '11:00-12:00']);
  });

  it('a section title merged across the row is not copied into the time cells', () => {
    const data = xlsxSheet([
      ['Segment', 'Start', 'End'],
      ['ACT ONE', '', ''],
      ['Overture', tm(19, 30), tm(19, 40)],
    ], [{ s: { r: 1, c: 0 }, e: { r: 1, c: 2 } }])!;
    const r = importSheet(data, DEFAULT_FIELDS, '19:00');
    expect(r.issues).toEqual([]);
    expect(r.cues[0].title).toBe('ACT ONE');
  });
});

describe('second round', () => {
  it('a full-day sheet that only says PM on its last row reads the morning as AM', () => {
    const r = importText('Item,Start\nLoad-in,8:00\nSound check,10:00\nLunch,12:00\nRehearsal,1:00\nBreak,5:00\nShow,7:00 PM', '19:00');
    expect(r.cues.map((c) => c.startTime)).toEqual(['08:00', '10:00', '12:00', '13:00', '17:00', '19:00']);
  });

  it('a song called "Total Eclipse…" with a time is a cue, not a total row', () => {
    const r = importText('Song,Start,Duration\nOpener,9:30 PM,4\nTotal Eclipse of the Heart,9:34 PM,5\nTotal,,9');
    expect(r.cues.map((c) => c.title)).toEqual(['Opener', 'Total Eclipse of the Heart']);
  });

  it('a Duration column that happens to rise from 0 stays a duration', () => {
    const r = importText('Segment,Start,Duration\nPreset,7:00 PM,0\nWelcome,7:00 PM,5\nVideo,7:05 PM,10\nKeynote,7:15 PM,30');
    expect(r.targets[2]).toBe('duration');
    expect(r.times[3]).toBe('19:15-19:45');
  });

  it.each([['12:00 noon', '12:00'], ['12 Noon', '12:00'], ['12:00 midnight', '00:00']])('%s → %s', (input, expected) => {
    expect(parseTimeOfDay(input)).toBe(expected);
  });

  it('review-table edits without AM/PM are read from the rows around them', () => {
    const out = normalizeCueTimes([cue('6:00 PM', '6:30 PM'), cue('6:30', '7:15'), cue('18:00', '6:00 PM'), cue('soon', '')]);
    expect(out.map((c) => `${c.startTime}-${c.endTime}`)).toEqual(['18:00-18:30', '18:30-19:15', '18:00-18:00', 'soon-']);
  });

  it('the review table does not flag an end typed without AM/PM after a PM start', () => {
    expect(cueIssues(cue('7:00 PM', '7:30'))).toEqual([]);
    expect(cueIssues(cue('7:00 PM', '6:30 PM'))).toEqual(['End time is before start time']);
  });

  it('formatTime12 and cueLengthMinutes', () => {
    expect(['00:05', '09:30', '12:00', '18:45'].map(formatTime12)).toEqual(['12:05 AM', '9:30 AM', '12:00 PM', '6:45 PM']);
    expect(cueLengthMinutes(cue('11:30 PM', '12:15 AM'))).toBe(45);
    expect(cueLengthMinutes(cue('7:00 PM', '7:30'))).toBe(30);
    expect(cueLengthMinutes(cue('soon', '7:30'))).toBeNull();
  });

  it('every built cue reproduces the sheet: start, end and length match each row', () => {
    // A messy but complete sheet: mixed formats, a title row, TBD, ranges.
    const text = [
      'Gala Run of Show,,,',
      'Item,Time,End,Notes',
      'Doors,6:00 PM,6:45 PM,',
      'Welcome,6:45,7:00,no am/pm',
      'Dinner service,7:00pm - 8:15pm,,range',
      'Awards,8:15 PM,9:00 PM,',
      'Band,9:00 PM,11:45 PM,',
      'Last call,11:45 PM,12:15 AM,past midnight',
    ].join('\n');
    const r = importText(text, '18:00');
    expect(r.issues).toEqual([]);
    expect(r.times).toEqual(['18:00-18:45', '18:45-19:00', '19:00-20:15', '20:15-21:00', '21:00-23:45', '23:45-00:15']);
    const sched = scheduleCues(r.cues, new Date('2026-12-20T00:00:00.000Z'));
    const mins = sched.map((t) => (new Date(t.endTime).getTime() - new Date(t.startTime).getTime()) / 60000);
    expect(mins).toEqual([45, 15, 75, 45, 165, 30]);
    for (let i = 1; i < sched.length; i++) expect(sched[i].startTime).toBe(sched[i - 1].endTime);
  });
});
