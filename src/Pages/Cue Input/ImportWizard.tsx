import { useEffect, useMemo, useRef, useState } from 'react';
import { IconX, IconUpload, IconChevronLeft, IconCheck, IconDownload, IconTrash } from '../../Components/Icons/Icons';
import * as XLSX from 'xlsx';
import { CustomField } from '../../Interfaces/CustomField/CustomField';
import {
  SheetData, MapTarget, ParsedCue,
  autoMapColumns, buildCues, cueIssues, cueLengthMinutes, formatTime12, gridToSheet, makeFieldId,
  normalizeCueTimes, parsePastedText, worksheetToGrid,
} from './importParsing';
import { formatDuration } from './cueTiming';

// Spreadsheet-import wizard: confirm cue fields → upload → map columns →
// review → import. Entirely deterministic — headers are auto-matched to cue
// fields by synonym and content sniffing, and the user confirms the mapping
// before anything is written. Nothing (fields or cues) persists until the
// final Import click, so closing the wizard never changes the project.

interface ImportWizardProps {
  projectId: string;
  projectDate: Date;
  /** The show's start time; the first cue starts here when a sheet has no times. */
  projectStartTime?: Date;
  /** Where cues without a start time begin: right after the sheet's last cue. Overrides projectStartTime. */
  defaultStartTime?: Date;
  fields: CustomField[];
  existingCueCount: number;
  onClose: () => void;
  onImport: (cues: ParsedCue[], newFields: CustomField[], removedFieldIds: string[]) => Promise<void>;
}

type Stage = 'fields' | 'upload' | 'map' | 'review' | 'importing' | 'done';

// <select> values are strings; encode/decode the MapTarget union.
function encodeTarget(t: MapTarget): string {
  if (typeof t === 'string') return t;
  if ('field' in t) return `field:${t.field}`;
  return 'new';
}

const UNIQUE_TARGETS = new Set(['title', 'startTime', 'endTime', 'duration', 'offset']);

const pad2 = (n: number) => String(n).padStart(2, '0');

export function ImportWizard({
  projectStartTime,
  fields,
  existingCueCount,
  defaultStartTime,
  onClose,
  onImport,
}: ImportWizardProps) {
  const [stage, setStage] = useState<Stage>('fields');
  const [error, setError] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [sheet, setSheet] = useState<SheetData | null>(null);
  const [targets, setTargets] = useState<MapTarget[]>([]);
  const [parsedCues, setParsedCues] = useState<ParsedCue[]>([]);
  const [newFields, setNewFields] = useState<CustomField[]>([]); // created in the map step
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Every sheet in an uploaded workbook, so the user can switch if we picked
  // the wrong one (e.g. a cover/instructions tab first).
  const [workbookSheets, setWorkbookSheets] = useState<{ name: string; data: SheetData }[]>([]);
  const [sheetName, setSheetName] = useState('');
  const [fileName, setFileName] = useState('');

  // Step 1 edits this working copy; the project's fields only change when the
  // import is confirmed.
  const [workingFields, setWorkingFields] = useState<CustomField[]>(fields);
  const [addFieldName, setAddFieldName] = useState('');

  const addedFields = workingFields.filter((f) => !fields.some((pf) => pf.id === f.id));
  const removedFieldIds = fields.filter((pf) => !workingFields.some((f) => f.id === pf.id)).map((f) => f.id);

  const addWorkingField = () => {
    const label = addFieldName.trim();
    if (!label) return;
    // Re-adding a just-removed field restores it (same id keeps existing cue
    // values); otherwise mint a fresh unique id.
    const removed = fields.find((pf) => removedFieldIds.includes(pf.id) && pf.label.toLowerCase() === label.toLowerCase());
    const next = removed ?? {
      id: makeFieldId(label, new Set([...fields, ...workingFields].map((f) => f.id))),
      label,
      type: 'text' as const,
    };
    setWorkingFields((prev) => [...prev, next]);
    setAddFieldName('');
  };

  const removeWorkingField = (id: string) => {
    setWorkingFields((prev) => prev.filter((f) => f.id !== id));
  };

  const allFields = [...workingFields, ...newFields];

  // Live validation in the review table (recomputed as cells are edited).
  const rowIssues = useMemo(() => parsedCues.map(cueIssues), [parsedCues]);
  const issueCount = rowIssues.filter((r) => r.length > 0).length;

  // ── Upload ────────────────────────────────────────────────────────────────

  const startMapping = (data: SheetData) => {
    setSheet(data);
    setTargets(autoMapColumns(data, workingFields));
    setError('');
    setStage('map');
  };

  const processFile = async (file: File) => {
    setError('');
    try {
      if (/\.csv$/i.test(file.name)) {
        // Read CSV as text: SheetJS would turn "12/20/2026 18:30" into a date
        // and drop the time before we ever see it.
        const data = parsePastedText(await file.text());
        if (!data) {
          setError('Couldn’t find a header row and data in that file. Make sure the first rows are column names (like Title, Start, End) with cues below.');
          return;
        }
        setWorkbookSheets([]);
        setFileName(file.name);
        startMapping(data);
        return;
      }
      const buffer = await file.arrayBuffer();
      // cellNF keeps each cell's number format, so time cells can be read
      // from their exact value rather than their (sometimes misleading) text.
      const workbook = XLSX.read(buffer, { type: 'array', cellNF: true });
      const sheets = workbook.SheetNames.map((name) => {
        const grid = worksheetToGrid(workbook.Sheets[name]);
        return { name, data: gridToSheet(grid) };
      }).filter((x): x is { name: string; data: SheetData } => x.data !== null);
      if (sheets.length === 0) {
        setError('Couldn’t find a header row and data in that file. Make sure the first rows of the sheet are column names (like Title, Start, End) with cues below.');
        return;
      }
      // Prefer the first sheet that has a time column; else the first with data.
      const pick = sheets.find((x) => autoMapColumns(x.data, workingFields).includes('startTime')) ?? sheets[0];
      setWorkbookSheets(sheets);
      setSheetName(pick.name);
      setFileName(file.name);
      startMapping(pick.data);
    } catch {
      setError('Couldn’t read that file. Make sure it’s a valid .xlsx, .xls, or .csv.');
    }
  };

  const handleFile = (file: File | undefined) => {
    if (!file) return;
    if (!file.name.match(/\.(xlsx|xls|csv)$/i)) {
      setError('Please upload an .xlsx, .xls, or .csv file.');
      return;
    }
    processFile(file);
  };

  const handlePasteSubmit = () => {
    const data = parsePastedText(pasteText);
    if (!data) {
      setError('Paste at least a header row and one data row.');
      return;
    }
    setWorkbookSheets([]);
    setFileName('');
    startMapping(data);
  };

  const switchSheet = (name: string) => {
    const found = workbookSheets.find((x) => x.name === name);
    if (!found) return;
    setSheetName(name);
    startMapping(found.data);
  };

  const downloadTemplate = () => {
    const headers = ['Title', 'Start Time', 'End Time', ...workingFields.map((f) => f.label)];
    const example = ['Doors Open', '6:00 PM', '6:30 PM', ...workingFields.map(() => '')];
    const ws = XLSX.utils.aoa_to_sheet([headers, example]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Cue Sheet');
    XLSX.writeFile(wb, 'LiveCue-Import-Template.xlsx');
  };

  // ── Mapping ───────────────────────────────────────────────────────────────

  const setColumnTarget = (col: number, value: string) => {
    setTargets((prev) => {
      const next = [...prev];
      let t: MapTarget;
      if (value === 'new') {
        t = { newField: sheet?.headers[col].trim() || `Column ${col + 1}` };
      } else if (value.startsWith('field:')) {
        t = { field: value.slice(6) };
      } else {
        t = value as MapTarget;
      }
      // Unique targets (title/start/end/an existing field) can only be held by
      // one column — selecting one steals it from any other column.
      const key = encodeTarget(t);
      if (UNIQUE_TARGETS.has(key) || key.startsWith('field:')) {
        for (let i = 0; i < next.length; i++) {
          if (i !== col && encodeTarget(next[i]) === key) next[i] = 'skip';
        }
      }
      next[col] = t;
      return next;
    });
  };

  const renameNewField = (col: number, label: string) => {
    setTargets((prev) => prev.map((t, i) => (i === col ? { newField: label } : t)));
  };

  const startMapped = targets.some((t) => t === 'startTime' || t === 'offset');
  const endMapped = targets.some((t) => t === 'endTime' || t === 'duration');

  const startAnchor = defaultStartTime ?? projectStartTime;
  const defaultStart = startAnchor && !isNaN(new Date(startAnchor).getTime())
    ? `${pad2(new Date(startAnchor).getHours())}:${pad2(new Date(startAnchor).getMinutes())}`
    : undefined;

  const continueToReview = () => {
    if (!sheet) return;
    // Ids of fields removed in step 1 stay reserved, so a same-named new
    // column doesn't revive the removed field's old values.
    const result = buildCues(sheet, targets, workingFields, { defaultStart, reservedIds: fields.map((f) => f.id) });
    if (result.cues.length === 0) {
      setError('No data rows found with the current mapping.');
      return;
    }
    // Show times the way the rest of LiveCue does ("6:30 PM"), so a wrong
    // AM/PM is easy to spot before importing.
    setParsedCues(result.cues.map((c) => ({ ...c, startTime: formatTime12(c.startTime), endTime: formatTime12(c.endTime) })));
    setNewFields(result.newFields);
    setError('');
    setStage('review');
  };

  // ── Review (same editing surface as before) ───────────────────────────────

  const handleCellEdit = (cueIdx: number, field: string, value: string) => {
    setParsedCues((prev) => {
      const updated = [...prev];
      const cue = { ...updated[cueIdx] };
      if (field === 'title') {
        cue.title = value;
      } else if (field === 'startTime' || field === 'endTime') {
        cue[field] = value;
        cue.inferred = (cue.inferred || []).filter((k) => k !== field);
        cue.meridiem = (cue.meridiem || []).filter((k) => k !== field);
      } else {
        cue.fieldValues = { ...cue.fieldValues, [field]: value };
      }
      updated[cueIdx] = cue;
      return updated;
    });
  };

  const handleDeleteRow = (cueIdx: number) => {
    setParsedCues((prev) => prev.filter((_, i) => i !== cueIdx));
  };

  const handleAddRow = () => {
    setParsedCues((prev) => [...prev, { title: '', startTime: '', endTime: '', fieldValues: {} }]);
  };

  const removeProblemRows = () => {
    setParsedCues((prev) => prev.filter((c) => cueIssues(c).length === 0));
  };

  // Work in progress (a mapped sheet or reviewed rows) isn't thrown away by a
  // stray click outside the dialog or Escape without asking first.
  const hasWork = stage === 'map' || stage === 'review';
  const requestClose = () => {
    if (stage === 'importing') return;
    if (hasWork && !window.confirm('Discard this import? Nothing has been added to your cue sheet yet.')) return;
    onClose();
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') requestCloseRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const handleConfirmImport = async () => {
    if (issueCount > 0 || parsedCues.length === 0) return;
    setStage('importing');
    try {
      // Back to 24-hour "HH:MM" ("6:40 PM" → "18:40"); a hand-typed time
      // without AM/PM is read from the cues around it.
      const normalized = normalizeCueTimes(parsedCues);
      // Fields added in step 1 + fields created in the map step, plus any
      // step-1 removals — all applied together with the cues.
      await onImport(normalized, [...addedFields, ...newFields], removedFieldIds);
      setStage('done');
    } catch (err: any) {
      setError(err.message || 'Import failed. Please try again.');
      setStage('review');
    }
  };

  const sampleRows = sheet ? sheet.rows.slice(0, 3) : [];

  return (
    <div className="ai-import-overlay" onClick={(e) => { if (e.target === e.currentTarget) requestClose(); }}>
      <div className="ai-import-modal" role="dialog" aria-modal="true" aria-label="Import from spreadsheet">

        {/* Header */}
        <div className="ai-import-header">
          <div>
            <h3 className="inter-bold">Import from Spreadsheet</h3>
            <p className="inter-regular" style={{ fontSize: 13, color: 'rgba(255,246,238,0.5)', margin: 0 }}>
              {stage === 'fields'
                ? 'Step 1 of 3 — confirm the cue fields for this sheet'
                : stage === 'upload'
                  ? 'Step 2 of 3 — upload a file or paste rows'
                  : stage === 'map'
                    ? 'Step 2 of 3 — match each spreadsheet column to a cue field'
                    : stage === 'review'
                      ? 'Step 3 of 3 — double-check everything before importing'
                      : 'Import cues from a spreadsheet'}
            </p>
          </div>
          <button className="ai-import-close" onClick={requestClose} aria-label="Close import" disabled={stage === 'importing'}><IconX size={18} /></button>
        </div>

        {/* Error */}
        {error && <div className="ai-import-error">{error}</div>}

        {/* ── Step 1: Confirm cue fields ── */}
        {stage === 'fields' && (
          <div className="imp-fields-step">
            <p className="imp-fields-desc">
              These are the columns your cue sheet will have (plus Title, Start, and End).
              Add the ones your spreadsheet needs and remove the ones you don&rsquo;t use —
              you&rsquo;ll map spreadsheet columns to these in the next step.
            </p>

            <div className="imp-fields-list">
              {workingFields.map((f) => (
                <div className="imp-field-row" key={f.id}>
                  <span className="imp-field-label">{f.label}</span>
                  {addedFields.some((a) => a.id === f.id) && <span className="ai-new-tag">new</span>}
                  <button
                    className="imp-field-remove"
                    onClick={() => removeWorkingField(f.id)}
                    title="Remove field"
                    aria-label={`Remove ${f.label}`}
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              ))}
              {workingFields.length === 0 && (
                <p className="imp-fields-empty">No custom fields — cues will just have a title, start, and end time.</p>
              )}
            </div>

            <div className="imp-field-add">
              <input
                className="imp-newfield-input imp-field-add-input"
                placeholder="Add a field (e.g. Camera, Mic)…"
                value={addFieldName}
                onChange={(e) => setAddFieldName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addWorkingField(); } }}
              />
              <button className="ai-btn-secondary" onClick={addWorkingField} disabled={!addFieldName.trim()}>
                Add field
              </button>
            </div>

            {removedFieldIds.length > 0 && (
              <p className="imp-fields-note">
                Removing a field deletes that column from this cue sheet when you finish the import.
              </p>
            )}

            <div className="imp-fields-actions">
              <button className="ai-btn-primary" onClick={() => { setError(''); setStage('upload'); }}>
                Continue
              </button>
            </div>
          </div>
        )}

        {/* ── Step 2: Upload ── */}
        {stage === 'upload' && (
          <>
            <div
              className={`ai-drop-zone ${dragOver ? 'drag-over' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); handleFile(e.dataTransfer.files[0]); }}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInputRef.current?.click(); } }}
              role="button"
              tabIndex={0}
              aria-label="Upload a spreadsheet file"
            >
              <div className="ai-drop-icon"><IconUpload size={40} /></div>
              <p className="inter-semibold" style={{ fontSize: 16, color: '#fff6ee', marginBottom: 6 }}>
                Drop your file here or click to browse
              </p>
              <p className="inter-regular" style={{ fontSize: 13, color: 'rgba(255,246,238,0.45)' }}>
                Supports .xlsx, .xls, .csv
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                style={{ display: 'none' }}
                onChange={(e) => { handleFile(e.target.files?.[0]); e.target.value = ''; }}
              />
            </div>

            <div className="imp-upload-alt">
              <button className="ai-btn-secondary" onClick={() => setStage('fields')}>
                <IconChevronLeft size={14} /> Back to fields
              </button>
              <button className="ai-btn-secondary" onClick={() => setShowPaste((p) => !p)}>
                Paste from Excel / Sheets
              </button>
              <button className="ai-btn-secondary" onClick={downloadTemplate}>
                <IconDownload size={14} /> Download template
              </button>
            </div>

            {showPaste && (
              <div className="imp-paste-block">
                <textarea
                  className="imp-paste-input"
                  placeholder={'Copy rows in Excel or Google Sheets (including the header row), then paste here…'}
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  rows={6}
                />
                <button className="ai-btn-primary" onClick={handlePasteSubmit} disabled={!pasteText.trim()}>
                  Continue
                </button>
              </div>
            )}
          </>
        )}

        {/* ── Step 2: Map columns ── */}
        {stage === 'map' && sheet && (
          <>
            <div className="ai-preview-bar">
              <div className="imp-map-status">
                <span className="inter-medium" style={{ fontSize: 13, color: 'rgba(255,246,238,0.6)' }}>
                  {sheet.rows.length} row{sheet.rows.length !== 1 ? 's' : ''} found{fileName ? ` in ${fileName}` : ''}
                </span>
                {workbookSheets.length > 1 && (
                  <select
                    className="imp-target-select imp-sheet-select"
                    value={sheetName}
                    aria-label="Sheet to import"
                    onChange={(e) => switchSheet(e.target.value)}
                  >
                    {workbookSheets.map((x) => <option key={x.name} value={x.name}>Sheet: {x.name}</option>)}
                  </select>
                )}
                {!startMapped && (
                  <span className="imp-warn-chip">
                    No start time column — cues will run back to back{defaultStart ? ` from the show start` : ''}
                  </span>
                )}
                {startMapped && !endMapped && (
                  <span className="imp-hint-chip">
                    No end time column — each cue will end when the next one starts
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', gap: 10 }}>
                <button className="ai-btn-secondary" onClick={() => setStage('upload')}><IconChevronLeft size={14} /> Back</button>
                <button className="ai-btn-primary" onClick={continueToReview}>Continue</button>
              </div>
            </div>

            <div className="ai-preview-table-wrapper">
              <table className="ai-preview-table imp-map-table">
                <thead>
                  <tr>
                    <th>Spreadsheet column</th>
                    <th>Sample data</th>
                    <th>Imports as</th>
                  </tr>
                </thead>
                <tbody>
                  {sheet.headers.map((h, col) => {
                    const t = targets[col];
                    const encoded = encodeTarget(t);
                    return (
                      <tr key={col} className={encoded === 'skip' ? 'imp-row-skipped' : ''}>
                        <td className="imp-col-header">{h.trim() || <span className="imp-col-unnamed">Column {col + 1}</span>}</td>
                        <td className="imp-col-samples">
                          {sampleRows.map((r) => (r[col] || '').trim()).filter(Boolean).slice(0, 3).join('  ·  ') || '—'}
                        </td>
                        <td className="imp-col-target">
                          <select
                            className="imp-target-select"
                            value={encoded}
                            aria-label={`Map column ${h.trim() || col + 1}`}
                            onChange={(e) => setColumnTarget(col, e.target.value)}
                          >
                            <option value="skip">Don&rsquo;t import</option>
                            <option value="title">Title</option>
                            <option value="startTime">Start time</option>
                            <option value="endTime">End time</option>
                            <option value="duration">Duration</option>
                            <option value="offset">Time from show start</option>
                            {workingFields.map((f) => (
                              <option key={f.id} value={`field:${f.id}`}>{f.label}</option>
                            ))}
                            <option value="new">New field&hellip;</option>
                          </select>
                          {typeof t === 'object' && 'newField' in t && (
                            <input
                              className="imp-newfield-input"
                              value={t.newField}
                              aria-label="New field name"
                              placeholder="Field name"
                              onChange={(e) => renameNewField(col, e.target.value)}
                            />
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}

        {/* ── Step 3: Review ── */}
        {stage === 'review' && (
          <>
            <div className="ai-preview-bar">
              <div>
                <span className="inter-medium" style={{ fontSize: 13, color: 'rgba(255,246,238,0.6)' }}>
                  {parsedCues.length} cue{parsedCues.length !== 1 ? 's' : ''} ready
                </span>
                {issueCount > 0 && (
                  <>
                    <span className="imp-warn-chip">
                      {issueCount} row{issueCount !== 1 ? 's' : ''} need{issueCount === 1 ? 's' : ''} a fix before importing (highlighted in red)
                    </span>
                    <button className="imp-link-btn" onClick={removeProblemRows}>Remove {issueCount === 1 ? 'that row' : 'those rows'}</button>
                  </>
                )}
                {parsedCues.some((c) => c.inferred?.length || c.meridiem?.length) && (
                  <span className="imp-hint-chip">Times in italics were filled in or read as AM/PM automatically — hover one to see why</span>
                )}
                {newFields.length > 0 && (
                  <span className="ai-new-fields-badge">
                    +{newFields.length} new field{newFields.length !== 1 ? 's' : ''}: {newFields.map((f) => f.label).join(', ')}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', gap: 10 }}>
                <button className="ai-btn-secondary" onClick={() => setStage('map')}><IconChevronLeft size={14} /> Back to mapping</button>
                <button
                  className="ai-btn-primary"
                  onClick={handleConfirmImport}
                  disabled={issueCount > 0 || parsedCues.length === 0}
                  title={issueCount > 0 ? 'Fix or remove the highlighted rows first' : undefined}
                >
                  Import {parsedCues.length} Cue{parsedCues.length !== 1 ? 's' : ''}
                </button>
              </div>
            </div>

            {issueCount > 0 && (
              <ul className="imp-issue-list" aria-label="Rows that need a fix">
                {rowIssues.map((r, i) => r.length > 0 && (
                  <li key={i}>Cue {existingCueCount + i + 1}{parsedCues[i].title ? ` (${parsedCues[i].title})` : ''}: {r.join('; ')}</li>
                )).filter(Boolean).slice(0, 6)}
                {issueCount > 6 && <li>…and {issueCount - 6} more</li>}
              </ul>
            )}

            <div className="ai-preview-table-wrapper">
              <table className="ai-preview-table">
                <thead>
                  <tr>
                    <th style={{ width: 32 }} />
                    <th>#</th>
                    <th>Title</th>
                    <th>Start</th>
                    <th>End</th>
                    <th>Length</th>
                    {allFields.map((f) => <th key={f.id}>{f.label}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {parsedCues.map((cue, i) => (
                    <tr key={i} className={rowIssues[i].length ? 'imp-row-issue' : ''} title={rowIssues[i].join('\n') || undefined}>
                      <td>
                        <button className="ai-delete-row-btn" title="Delete row" onClick={() => handleDeleteRow(i)}><IconX size={14} /></button>
                      </td>
                      <td style={{ color: 'rgba(255,246,238,0.35)', fontSize: 12 }}>{existingCueCount + i + 1}</td>
                      <td>
                        <input className="ai-cell-input" value={cue.title} aria-label={`Row ${i + 1} title`} placeholder="Untitled cue"
                          onChange={(e) => handleCellEdit(i, 'title', e.target.value)} />
                      </td>
                      {(['startTime', 'endTime'] as const).map((key) => {
                        const word = key === 'startTime' ? 'start' : 'end';
                        const auto = cue.inferred?.includes(key) || cue.meridiem?.includes(key);
                        const why = cue.inferred?.includes(key)
                          ? (key === 'startTime' ? 'Filled in from the previous cue’s end or the time from show start' : 'Filled in from the next cue’s start or the duration')
                          : cue.meridiem?.includes(key) ? 'The sheet didn’t say AM or PM — read from the times around it' : undefined;
                        return (
                          <td key={key}>
                            <input className={`ai-cell-input ai-cell-time${rowIssues[i].some((r) => r.toLowerCase().includes(word)) ? ' imp-cell-bad' : ''}${auto ? ' imp-cell-auto' : ''}`}
                              value={cue[key]} placeholder={key === 'startTime' ? 'e.g. 6:30 PM' : 'e.g. 6:45 PM'} aria-label={`Row ${i + 1} ${word} time`}
                              title={why}
                              onChange={(e) => handleCellEdit(i, key, e.target.value)} />
                          </td>
                        );
                      })}
                      <td className="imp-cell-length">
                        {(() => { const m = cueLengthMinutes(cue); return m === null ? '—' : formatDuration(m); })()}
                      </td>
                      {allFields.map((f) => (
                        <td key={f.id}>
                          <input className="ai-cell-input" value={cue.fieldValues[f.id] || ''}
                            onChange={(e) => handleCellEdit(i, f.id, e.target.value)} />
                        </td>
                      ))}
                    </tr>
                  ))}
                  <tr>
                    <td colSpan={5 + allFields.length} style={{ paddingTop: 8 }}>
                      <button className="ai-add-row-btn" onClick={handleAddRow}>+ Add Row</button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </>
        )}

        {/* ── Importing ── */}
        {stage === 'importing' && (
          <div className="ai-parsing-state">
            <div className="ai-spinner" />
            <p className="inter-medium" style={{ color: '#578493', marginTop: 20, fontSize: 15 }}>
              Creating {parsedCues.length} cues...
            </p>
          </div>
        )}

        {/* ── Done ── */}
        {stage === 'done' && (
          <div className="ai-done-state">
            <div style={{ marginBottom: 12, color: '#4ea88c' }}><IconCheck size={48} /></div>
            <p className="inter-bold" style={{ fontSize: 18, color: '#fff6ee', marginBottom: 8 }}>
              {parsedCues.length} cue{parsedCues.length !== 1 ? 's' : ''} imported!
            </p>
            {addedFields.length + newFields.length > 0 && (
              <p className="inter-regular" style={{ fontSize: 13, color: 'rgba(255,246,238,0.5)', marginBottom: 8 }}>
                {addedFields.length + newFields.length} new field{addedFields.length + newFields.length !== 1 ? 's' : ''} added to this project.
              </p>
            )}
            <p className="inter-regular" style={{ fontSize: 14, color: 'rgba(255,246,238,0.5)', marginBottom: 24 }}>
              Your cue sheet has been updated.
            </p>
            <button className="ai-btn-primary" onClick={onClose}>Close</button>
          </div>
        )}

      </div>
    </div>
  );
}

export type { ParsedCue };
export { toDateTimeString } from './importParsing';
