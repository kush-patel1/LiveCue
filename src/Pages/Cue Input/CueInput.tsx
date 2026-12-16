import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IconMessage, IconX, IconSettings, IconUpload, IconPrinter, IconDownload, IconHistory, IconSave, IconEye, IconRefresh, IconBroadcast } from '../../Components/Icons/Icons';
import { usePageTitle } from '../../Hooks/usePageTitle';
import { useParams, useNavigate } from 'react-router-dom';
import { LoadingScreen } from '../../Components/LoadingScreen/LoadingScreen';
import './CueInput.css';
import logo from '../../Assets/Logo/LIVECUE-Logo.png';
import { Project } from '../../Interfaces/Project/Project';
import { Cue } from '../../Interfaces/Cue/Cue';
import { CustomField, DEFAULT_FIELDS } from '../../Interfaces/CustomField/CustomField';
import { ImportWizard, ParsedCue } from './ImportWizard';
import { scheduleCues } from './importParsing';
import { projectCalendarDate } from '../../utils/projectDate';
import { PrintableCueSheet } from '../../Components/PrintableCueSheet/PrintableCueSheet';
import { exportCuesToCsv } from '../../utils/exportCsv';
import { usePlan } from '../../Hooks/usePlan';
import { UpgradeModal, UpgradeFeature } from '../../Components/UpgradeModal/UpgradeModal';
import dayjs from 'dayjs';
import { db, collection, addDoc, query, where, doc, updateDoc, deleteDoc, onSnapshot, writeBatch, auth } from '../../Backend/firebase';
import { CueComment } from '../../Interfaces/Comment/CueComment';
import { ProjectSnapshot, SnapshotCue } from '../../Interfaces/Snapshot/ProjectSnapshot';
import {
  DndContext, closestCenter, PointerSensor, KeyboardSensor, useSensor, useSensors, DragEndEvent, DragOverEvent, Modifier,
} from '@dnd-kit/core';
import {
  SortableContext, verticalListSortingStrategy, horizontalListSortingStrategy, useSortable, arrayMove, sortableKeyboardCoordinates,
} from '@dnd-kit/sortable';
import { DurationPicker } from './DurationPicker';
import {
  reflowAfterMove, rippleAfterEdit, removeAt, moveTo, shiftBy, retimedIds,
  projectTimesPatch, projectRuntimeMinutes, formatDuration,
} from './cueTiming';
import { CSS } from '@dnd-kit/utilities';

// Rows only move up and down while dragging.
const lockToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });

interface CueInputProps { projects: Project[]; }

const toTimeInput = (iso: string): string => {
  try { return dayjs(iso).format('HH:mm'); } catch { return ''; }
};

const fromTimeInput = (timeStr: string, existingISO: string): string => {
  if (!timeStr) return existingISO;
  const [h, m] = timeStr.split(':').map(Number);
  return dayjs(existingISO).hour(h).minute(m).second(0).millisecond(0).toISOString();
};

// Firestore update paths for one cue, merged per cue while a save is pending.
type CuePatch = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Field ids become Firestore paths ("fieldValues.presenter"), so only plain
// identifiers are written that way; anything else rewrites the whole map.
const SAFE_FIELD_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;

const LEGACY_FIELD_KEYS = ['presenter', 'location', 'avMedia', 'audioSource', 'sideScreens', 'centerScreen', 'lighting', 'ambientLights', 'notes'];

const SAVE_DELAY_MS = 800;

function describeSaveError(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  if (code === 'permission-denied') return 'You don’t have permission to edit this cue sheet anymore. Ask the project owner to check your access.';
  if (code === 'unavailable' || code === 'deadline-exceeded') return 'Can’t reach the server right now. Your changes are kept here — retry when you’re back online.';
  if (code === 'resource-exhausted') return 'The server is busy. Wait a moment, then retry.';
  return 'Some changes couldn’t be saved.';
}

// <input type="time"> fires onChange for every complete value while typing
// ("07:00" → "07:15" → "19:15" for 0715PM), and each one used to save and shift
// the next cue. This keeps the typed value local and commits on blur/Enter.
function TimeField({ value, onCommit, ariaLabel, onBlur, disabled }: {
  value: string; onCommit: (v: string) => void; ariaLabel: string; onBlur?: () => void; disabled?: boolean;
}) {
  // Uncontrolled on purpose: a controlled time input gets reset by React
  // mid-typing (partial entries report ""), so the browser owns the value
  // while focused and we sync it from props only when it isn't.
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current && document.activeElement !== ref.current) ref.current.value = value;
  }, [value]);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCommitted = useRef(value);
  useEffect(() => { lastCommitted.current = value; }, [value]);
  useEffect(() => () => { if (idleTimer.current) clearTimeout(idleTimer.current); }, []);
  const commitValue = () => {
    const v = ref.current?.value ?? '';
    if (v !== lastCommitted.current) { lastCommitted.current = v; onCommit(v); }
  };
  const commit = () => {
    if (idleTimer.current) clearTimeout(idleTimer.current);
    commitValue();
    onBlur?.();
  };
  // Tab moves between the hour/minute/AM-PM parts without leaving the input,
  // so a complete time also commits after a short pause in typing.
  const onInput = () => {
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => { if (ref.current?.value) commitValue(); }, 1200);
  };
  return (
    <input
      ref={ref}
      className="ci-time-input"
      type="time"
      aria-label={ariaLabel}
      defaultValue={value}
      disabled={disabled}
      onInput={onInput}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape' && ref.current) { ref.current.value = value; ref.current.blur(); }
      }}
    />
  );
}

function AutoTextarea({ value, onChange, placeholder, className, ariaLabel, onBlur, readOnly }: {
  value: string; onChange: (v: string) => void; placeholder?: string; className?: string; ariaLabel?: string;
  onBlur?: () => void; readOnly?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (ref.current) {
      ref.current.style.height = 'auto';
      ref.current.style.height = ref.current.scrollHeight + 'px';
    }
  }, [value]);
  return (
    <textarea
      ref={ref}
      className={className}
      placeholder={placeholder}
      aria-label={ariaLabel}
      value={value}
      rows={1}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur}
    />
  );
}

function SortableFieldHeader({ field, onRemove, editable }: {
  field: CustomField;
  onRemove: (id: string) => void;
  editable: boolean;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: field.id });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.5 : 1 }}
      className="ci-col-field ci-th"
    >
      {editable && <div className="ci-col-drag-handle" {...attributes} {...listeners} title="Drag to reorder column">⠿</div>}
      <span>{field.label}</span>
      {editable && <button className="ci-th-remove" onClick={() => onRemove(field.id)} title={`Remove ${field.label}`} aria-label={`Remove ${field.label} column`}>×</button>}
    </div>
  );
}

function SortableCueRow({
  cue, index, fields, isLast, dragEnabled, editable, previewStart, onFieldBlur, onInputChange, onTimeChange, onDurationChange, onDelete, onOpenComments, commentCount,
}: {
  cue: Cue; index: number; fields: CustomField[]; isLast: boolean; dragEnabled: boolean; editable: boolean;
  previewStart?: string; // where this cue would start if the row being dragged were dropped now
  onFieldBlur: (id: string) => void;
  onInputChange: (index: number, fieldId: string, value: string) => void;
  onTimeChange: (index: number, field: 'startTime' | 'endTime', timeStr: string) => void;
  onDurationChange: (index: number, minutes: number) => void;
  onDelete: (id: string) => void;
  onOpenComments: (id: string) => void;
  commentCount: number;
}) {
  // Strip seconds/ms from both ends before diffing so partial minutes don't skew the display
  const durationMinutes = Math.max(0, Math.round(
    (dayjs(cue.endTime).startOf('minute').valueOf() - dayjs(cue.startTime).startOf('minute').valueOf()) / 60000
  ));
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: cue.id });

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`ci-row${cue.isLive ? ' ci-row-live' : ''}${isDragging ? ' ci-row--dragging' : ''}`}
    >
      {/* Timeline spine — sticky left:0 */}
      <div className="ci-col-spine">
        <span
          className={`ci-spine-time${previewStart && previewStart !== cue.startTime ? ' ci-spine-time--preview' : ''}`}
          title={previewStart && previewStart !== cue.startTime ? `Will start at ${dayjs(previewStart).format('h:mm A')}` : undefined}
        >{dayjs(previewStart ?? cue.startTime).format('h:mm')}</span>
        <div className="ci-spine-track">
          <div className={`ci-dot${cue.isLive ? ' ci-dot-live' : ''}`} />
          {!isLast && <div className="ci-spine-connector" />}
        </div>
      </div>

      {/* Title — sticky left:72px */}
      <div className={`ci-col-title${cue.isLive ? ' ci-col-title-live' : ''}`}>
        <div
          className={`ci-drag${dragEnabled ? '' : ' ci-drag--locked'}`}
          title={dragEnabled ? "Drag to reorder — times update for the cues that move" : "Upgrade to Pro to reorder cues"}
          aria-label={dragEnabled ? `Reorder cue ${cue.cueNumber}` : undefined}
          {...(dragEnabled ? { ...attributes, ...listeners } : {})}
        >⠿</div>
        <div className="ci-num">{cue.cueNumber}</div>
        <AutoTextarea
          className="ci-title-input"
          placeholder="Untitled cue"
          ariaLabel={`Cue ${cue.cueNumber} title`}
          value={cue.title}
          readOnly={!editable}
          onBlur={() => onFieldBlur(cue.id)}
          onChange={(v) => onInputChange(index, 'title', v)}
        />
      </div>

      {/* Start time */}
      <div className="ci-col-field">
        <TimeField
          ariaLabel={`Cue ${cue.cueNumber} start time`}
          value={toTimeInput(cue.startTime)}
          onCommit={(v) => onTimeChange(index, 'startTime', v)}
          onBlur={() => onFieldBlur(cue.id)}
          disabled={!editable}
        />
      </div>

      {/* End time */}
      <div className="ci-col-field">
        <TimeField
          ariaLabel={`Cue ${cue.cueNumber} end time`}
          value={toTimeInput(cue.endTime)}
          onCommit={(v) => onTimeChange(index, 'endTime', v)}
          onBlur={() => onFieldBlur(cue.id)}
          disabled={!editable}
        />
      </div>

      {/* Duration */}
      <div className="ci-col-duration">
        <DurationPicker
          minutes={durationMinutes}
          startISO={cue.startTime}
          ariaLabel={`Cue ${cue.cueNumber} duration`}
          disabled={!editable}
          onCommit={(m) => onDurationChange(index, m)}
        />
      </div>

      {/* Dynamic fields */}
      {fields.map((field) => (
        <div key={field.id} className="ci-col-field">
          {field.type === 'time' ? (
            <TimeField
              ariaLabel={`${field.label} for cue ${cue.cueNumber}`}
              value={cue.fieldValues[field.id] ? toTimeInput(cue.fieldValues[field.id]) : ''}
              // Clearing the time clears the value instead of being ignored.
              onCommit={(v) => onInputChange(index, field.id, v ? fromTimeInput(v, cue.startTime) : '')}
              onBlur={() => onFieldBlur(cue.id)}
              disabled={!editable}
            />
          ) : (
            <AutoTextarea
              className="ci-field-input"
              placeholder="—"
              ariaLabel={`${field.label} for cue ${cue.cueNumber}`}
              value={cue.fieldValues[field.id] || ''}
              readOnly={!editable}
              onBlur={() => onFieldBlur(cue.id)}
              onChange={(v) => onInputChange(index, field.id, v)}
            />
          )}
        </div>
      ))}

      <div className="ci-col-del">
        <button
          className={`ci-cmt-btn${commentCount > 0 ? ' ci-cmt-btn--has' : ''}`}
          onClick={() => onOpenComments(cue.id)}
          title="Comments"
          aria-label={`Comments on cue ${cue.cueNumber}`}
        ><IconMessage size={15} />{commentCount > 0 ? <span className="ci-cmt-count">{commentCount}</span> : null}</button>
        {editable && <button className="ci-del-btn" onClick={() => onDelete(cue.id)} title="Delete cue" aria-label={`Delete cue ${cue.cueNumber}`}><IconX size={15} /></button>}
      </div>
    </div>
  );
}

function CueInput({ projects }: CueInputProps) {
  const navigate = useNavigate();
  const { projectId } = useParams();
  const [cues, setCues] = useState<Cue[]>([]);
  const [project, setProject] = useState<Project | null>(null);
  const [comments, setComments] = useState<CueComment[]>([]);
  const [commentsCueId, setCommentsCueId] = useState<string | null>(null);
  const [commentText, setCommentText] = useState('');
  const [autoTiming, setAutoTiming] = useState(false);
  const [snapshots, setSnapshots] = useState<ProjectSnapshot[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [restoring, setRestoring] = useState(false);
  usePageTitle(project ? project.title : "Cue Editor");
  const [fields, setFields] = useState<CustomField[]>(DEFAULT_FIELDS);
  const [showFieldModal, setShowFieldModal] = useState(false);
  const [showAIImport, setShowAIImport] = useState(false);
  const [upgradeFeature, setUpgradeFeature] = useState<UpgradeFeature | null>(null);

  // usePlan follows Firebase Auth itself; CURRENT_USER in sessionStorage is
  // missing in any tab where the session was restored rather than typed in.
  const { plan, canAddCue, canUseCustomFields, canDragReorder, canUseAIImport, canEdit, teamRole } = usePlan(auth.currentUser?.uid);
  const [newFieldLabel, setNewFieldLabel] = useState('');
  const [newFieldType, setNewFieldType] = useState<'text' | 'time'>('text');
  const [deleteCueId, setDeleteCueId] = useState<string | null>(null);
  const cueToDelete = cues.find(c => c.id === deleteCueId);
  const [loading, setLoading] = useState(true);
  const [projectMissing, setProjectMissing] = useState(false);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'error'>('saved');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [addingCue, setAddingCue] = useState(false);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  // While a row is dragged: where each cue would start if it were dropped now.
  const [dragPreview, setDragPreview] = useState<Map<string, string> | null>(null);

  // Cue IDs the local user is actively editing — protected from being clobbered
  // by incoming real-time updates from collaborators (see the cues listener).
  const pendingRef = useRef<Set<string>>(new Set());

  // ── Per-cue save queue ──────────────────────────────────────────────────
  // Each cue gets its own debounce timer and its own merged patch. (A single
  // shared debounce used to drop every edit but the last one when two cues
  // were edited within 800ms — e.g. typing a title, then tabbing into the
  // next cue — while the header still said "Saved".) Failed patches are kept
  // and re-sent on Retry or with the cue's next edit, never silently lost.
  const patchesRef = useRef<Map<string, CuePatch>>(new Map());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const failedRef = useRef<Map<string, CuePatch>>(new Map());
  const inflightRef = useRef(0);

  // Edits still unsaved when the tab is closed or reloaded are parked in
  // localStorage (synchronously — network writes can't finish during unload)
  // and re-sent the next time this project is opened.
  const unsavedKey = `lc_unsaved_${projectId}`;
  const stashUnsaved = () => {
    const all: Record<string, CuePatch> = {};
    failedRef.current.forEach((patch, id) => { all[id] = { ...patch }; });
    patchesRef.current.forEach((patch, id) => { all[id] = { ...(all[id] || {}), ...patch }; });
    try {
      if (Object.keys(all).length) localStorage.setItem(unsavedKey, JSON.stringify({ at: Date.now(), patches: all }));
    } catch { /* storage full or blocked — nothing more we can do during unload */ }
  };

  const refreshSaveStatus = () => {
    if (failedRef.current.size > 0) setSaveStatus('error');
    else if (patchesRef.current.size > 0 || inflightRef.current > 0) setSaveStatus('saving');
    else {
      setSaveStatus('saved');
      setSaveError(null);
      try { localStorage.removeItem(unsavedKey); } catch { /* ignore */ }
    }
  };

  const releaseIfIdle = (id: string) => {
    if (!patchesRef.current.has(id) && !failedRef.current.has(id) && !timersRef.current.has(id)) {
      pendingRef.current.delete(id);
    }
  };

  const flushCue = async (id: string) => {
    const timer = timersRef.current.get(id);
    if (timer) { clearTimeout(timer); timersRef.current.delete(id); }
    const patch = patchesRef.current.get(id);
    if (!patch) return;
    patchesRef.current.delete(id);
    inflightRef.current++;
    try {
      await updateDoc(doc(db, 'cues', id), patch);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'not-found') {
        // The cue was deleted (by a collaborator, or the free-plan limit) —
        // nothing left to save.
      } else {
        console.error('Error updating cue:', err);
        // Keep the failed edit; anything typed since then wins over it.
        failedRef.current.set(id, { ...patch, ...(patchesRef.current.get(id) || {}) });
        patchesRef.current.delete(id);
        setSaveError(describeSaveError(err));
      }
    } finally {
      inflightRef.current--;
      releaseIfIdle(id);
      refreshSaveStatus();
    }
  };

  const queueCuePatch = (id: string, patch: CuePatch) => {
    const failed = failedRef.current.get(id);
    failedRef.current.delete(id);
    patchesRef.current.set(id, { ...(failed || {}), ...(patchesRef.current.get(id) || {}), ...patch });
    pendingRef.current.add(id);
    const existing = timersRef.current.get(id);
    if (existing) clearTimeout(existing);
    timersRef.current.set(id, setTimeout(() => { timersRef.current.delete(id); flushCue(id); }, SAVE_DELAY_MS));
    refreshSaveStatus();
  };

  // Reorders and deletes write new times in one batch. A time edit still
  // waiting in the save queue for one of those cues must carry the new times,
  // or it would land afterwards and put the old ones back.
  const overrideQueuedTimes = (c: Cue) => {
    [patchesRef.current, failedRef.current].forEach((m) => {
      const p = m.get(c.id);
      if (p && ('startTime' in p || 'endTime' in p)) m.set(c.id, { ...p, startTime: c.startTime, endTime: c.endTime });
    });
  };

  const flushAll = () => { Array.from(patchesRef.current.keys()).forEach((id) => { flushCue(id); }); };

  const retryFailed = () => {
    const failed = Array.from(failedRef.current.entries());
    failedRef.current.clear();
    failed.forEach(([id, patch]) => {
      patchesRef.current.set(id, { ...patch, ...(patchesRef.current.get(id) || {}) });
      flushCue(id);
    });
    setSaveError(null);
    refreshSaveStatus();
  };

  // Generic error reporting for the one-shot writes (add/delete/reorder/fields).
  const reportError = (err: unknown, fallback: string) => {
    console.error(fallback, err);
    const msg = describeSaveError(err);
    setSaveError(msg === 'Some changes couldn’t be saved.' ? fallback : msg);
  };

  // Flush pending writes before the component unmounts (e.g. navigating away),
  // and warn before closing the tab while changes are still unsaved.
  const flushAllRef = useRef(flushAll);
  flushAllRef.current = flushAll;
  const stashUnsavedRef = useRef(stashUnsaved);
  stashUnsavedRef.current = stashUnsaved;
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (patchesRef.current.size === 0 && inflightRef.current === 0 && failedRef.current.size === 0) return;
      stashUnsavedRef.current();
      flushAllRef.current();
      e.preventDefault();
      e.returnValue = '';
    };
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      flushAllRef.current();
    };
  }, []);

  // Project metadata (title, date, fields, auto-timing). Seeded from the list
  // the home page loaded, then kept live from Firestore — so a page refresh, a
  // trip to Go Live and back, or a collaborator adding a column never leaves
  // the editor on stale (or default) fields that a later edit would write back.
  useEffect(() => {
    if (!projectId) return;
    const found = projects.find((p) => p.firebaseID === projectId);
    if (found) {
      setProject((prev) => prev ?? { ...found, date: projectCalendarDate(found.date) });
      setFields((prev) => (prev === DEFAULT_FIELDS && found.fields?.length ? found.fields : prev));
    }
  }, [projectId, projects]);

  useEffect(() => {
    if (!projectId) return;
    return onSnapshot(doc(db, 'projects', projectId), (snap) => {
      if (!snap.exists()) { setProjectMissing(true); return; }
      const data = snap.data();
      const toDate = (v: any): Date => (v?.toDate ? v.toDate() : new Date(v ?? Date.now()));
      setProjectMissing(false);
      setProject((prev) => ({
        ...(prev || {} as Project),
        firebaseID: snap.id,
        projectID: data.projectID,
        title: data.title ?? '',
        date: projectCalendarDate(toDate(data.date)),
        startTime: toDate(data.startTime),
        endTime: toDate(data.endTime),
        duration: toDate(data.duration),
        cues: prev?.cues ?? [],
        cueAmount: data.cueAmount ?? 0,
        owner: data.owner,
        teamId: data.teamId,
        fields: data.fields?.length ? data.fields : DEFAULT_FIELDS,
        shareEnabled: data.shareEnabled,
        autoTiming: data.autoTiming ?? false,
        folderId: data.folderId ?? null,
      }));
      setFields(data.fields?.length ? data.fields : DEFAULT_FIELDS);
      setAutoTiming(data.autoTiming ?? false);
    }, (err) => {
      console.error('Error loading project:', err);
      if ((err as { code?: string }).code === 'permission-denied') setProjectMissing(true);
    });
  }, [projectId]);

  const toggleAutoTiming = async () => {
    if (!canEdit || !projectId) return;
    const next = !autoTiming;
    setAutoTiming(next);
    try { await updateDoc(doc(db, 'projects', projectId), { autoTiming: next }); }
    catch (err) { setAutoTiming(!next); reportError(err, 'Couldn’t change auto-timing.'); }
  };

  // Real-time cues — live multi-user sync. A cue the local user is mid-edit on
  // (in pendingRef) keeps its local text and times so remote updates don't
  // overwrite in-progress typing, but still takes live state and numbering
  // from Firestore (the operator may advance the show meanwhile).
  useEffect(() => {
    if (!projectId) return;
    const q = query(collection(db, 'cues'), where('projectRef', '==', projectId));
    const unsub = onSnapshot(q, (snap) => {
      const remote: Cue[] = snap.docs.map((d) => {
        const data = d.data();
        // Older cues stored field values at the top level. Merge them under any
        // newer fieldValues so a first edit doesn't hide the other legacy values.
        const fieldValues: Record<string, string> = {};
        LEGACY_FIELD_KEYS.forEach((k) => { if (typeof data[k] === 'string' && data[k]) fieldValues[k] = data[k]; });
        Object.assign(fieldValues, data.fieldValues || {});
        return {
          id: d.id,
          cueNumber: data.cueNumber,
          title: data.title || '',
          startTime: data.startTime?.toDate ? data.startTime.toDate().toISOString() : (data.startTime || new Date().toISOString()),
          endTime: data.endTime?.toDate ? data.endTime.toDate().toISOString() : (data.endTime || new Date().toISOString()),
          projectRef: data.projectRef,
          isLive: data.isLive ?? false,
          fieldValues,
          ...(data.actualStartTime ? { actualStartTime: data.actualStartTime } : {}),
        } as Cue;
      }).sort((a, b) => a.cueNumber - b.cueNumber);

      setCues((prev) => {
        const prevById = new Map(prev.map((c) => [c.id, c]));
        return remote.map((r) => {
          const local = prevById.get(r.id);
          if (!local || !pendingRef.current.has(r.id)) return r;
          // Overlay only what this user has typed but not yet saved, so a
          // collaborator's change to another field of the same cue still shows.
          const keys = Object.keys({ ...(failedRef.current.get(r.id) || {}), ...(patchesRef.current.get(r.id) || {}) });
          const merged: Cue = { ...r, fieldValues: { ...r.fieldValues } };
          keys.forEach((k) => {
            if (k === 'title' || k === 'startTime' || k === 'endTime') merged[k] = local[k];
            else if (k === 'fieldValues') merged.fieldValues = local.fieldValues;
            else if (k.startsWith('fieldValues.')) {
              const f = k.slice('fieldValues.'.length);
              merged.fieldValues[f] = local.fieldValues[f] ?? '';
            }
          });
          return merged;
        });
      });
      setLoading(false);
    }, (err) => {
      console.error('Error syncing cues:', err);
      setSaveError('Couldn’t load the latest cues. Check your connection and refresh the page.');
      setLoading(false);
    });
    return unsub;
  }, [projectId]);

  // Re-send edits parked by a previous visit's unload (see stashUnsaved),
  // once the cues have loaded — only for cues that still exist, and only if
  // they're recent (a week-old stash would overwrite newer work).
  const replayedRef = useRef(false);
  useEffect(() => {
    if (loading || replayedRef.current || !canEdit) return;
    replayedRef.current = true;
    let stash: { at: number; patches: Record<string, CuePatch> } | null = null;
    try { stash = JSON.parse(localStorage.getItem(unsavedKey) || 'null'); } catch { stash = null; }
    try { localStorage.removeItem(unsavedKey); } catch { /* ignore */ }
    if (!stash?.patches || Date.now() - stash.at > 24 * 60 * 60 * 1000) return;
    const ids = new Set(cues.map((c) => c.id));
    setCues((prev) => prev.map((c) => {
      const patch = stash!.patches[c.id];
      if (!patch) return c;
      const next: Cue = { ...c, fieldValues: { ...c.fieldValues } };
      Object.entries(patch).forEach(([k, v]) => {
        if (k === 'title' || k === 'startTime' || k === 'endTime') next[k] = v;
        else if (k === 'fieldValues') next.fieldValues = v;
        else if (k.startsWith('fieldValues.')) next.fieldValues[k.slice(12)] = v;
      });
      return next;
    }));
    Object.entries(stash.patches).forEach(([id, patch]) => { if (ids.has(id)) queueCuePatch(id, patch); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, canEdit]);

  // Real-time comments for the whole project (drives per-cue counts + the panel)
  useEffect(() => {
    if (!projectId) return;
    const q = query(collection(db, 'comments'), where('projectRef', '==', projectId));
    return onSnapshot(q, (snap) => {
      setComments(snap.docs.map((d) => ({ id: d.id, ...d.data() } as CueComment))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    }, () => {});
  }, [projectId]);

  const addComment = async () => {
    const text = commentText.trim();
    if (!text || !commentsCueId || !projectId || !auth.currentUser) return;
    const authorName = auth.currentUser.displayName || auth.currentUser.email || 'Someone';
    setCommentText('');
    try {
      await addDoc(collection(db, 'comments'), {
        projectRef: projectId,
        cueId: commentsCueId,
        uid: auth.currentUser.uid,
        authorName,
        text,
        createdAt: new Date().toISOString(),
      });
    } catch (err) { setCommentText(text); reportError(err, 'Couldn’t post your comment.'); }
  };

  const deleteComment = async (id: string) => {
    try { await deleteDoc(doc(db, 'comments', id)); }
    catch (err) { reportError(err, 'Couldn’t delete that comment.'); }
  };

  // Saved versions (revision history)
  useEffect(() => {
    if (!projectId) return;
    const q = query(collection(db, 'snapshots'), where('projectRef', '==', projectId));
    return onSnapshot(q, (snap) => {
      setSnapshots(snap.docs.map((d) => ({ id: d.id, ...d.data() } as ProjectSnapshot))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    }, () => {});
  }, [projectId]);

  const saveVersion = async () => {
    if (!canEdit || !projectId || !auth.currentUser) return;
    const suggested = `Version ${new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
    const label = window.prompt('Name this version:', suggested);
    if (label === null) return;
    flushAll();
    const authorName = auth.currentUser.displayName || auth.currentUser.email || 'Someone';
    const snapCues: SnapshotCue[] = [...cues].sort((a, b) => a.cueNumber - b.cueNumber).map((c) => ({
      cueNumber: c.cueNumber, title: c.title, startTime: c.startTime, endTime: c.endTime,
      isLive: c.isLive, fieldValues: c.fieldValues || {},
    }));
    try {
      await addDoc(collection(db, 'snapshots'), {
        projectRef: projectId, authorName, label: label.trim() || 'Untitled version',
        createdAt: new Date().toISOString(), cues: snapCues,
      });
    } catch (err) { reportError(err, 'Couldn’t save this version.'); }
  };

  const restoreVersion = async (snap: ProjectSnapshot) => {
    if (!canEdit || !projectId) return;
    if (!window.confirm(`Restore "${snap.label}"? This replaces all current cues with that version.`)) return;
    setRestoring(true);
    // Drop unsaved edits to cues that are about to be replaced.
    timersRef.current.forEach((t) => clearTimeout(t));
    timersRef.current.clear();
    patchesRef.current.clear();
    failedRef.current.clear();
    try {
      // One atomic batch, so a failure can't leave the sheet half-deleted.
      const batch = writeBatch(db);
      cues.forEach((c) => batch.delete(doc(db, 'cues', c.id)));
      const restored = [...snap.cues].sort((a, b) => a.cueNumber - b.cueNumber);
      restored.forEach((sc, i) => batch.set(doc(collection(db, 'cues')), {
        cueNumber: i + 1, title: sc.title, startTime: sc.startTime, endTime: sc.endTime,
        projectRef: projectId, isLive: i === 0, fieldValues: sc.fieldValues || {},
      }));
      batch.update(doc(db, 'projects', projectId), {
        cueAmount: restored.length,
        ...(restored.length > 0 && showTimesFor(new Date(restored[0].startTime))),
      });
      await batch.commit();
      setShowHistory(false);
    } catch (err) { reportError(err, 'Couldn’t restore that version.'); }
    finally { setRestoring(false); refreshSaveStatus(); }
  };

  const deleteVersion = async (id: string) => {
    try { await deleteDoc(doc(db, 'snapshots', id)); }
    catch (err) { reportError(err, 'Couldn’t delete that version.'); }
  };

  // Escape closes whichever drawer/modal is open (keyboard accessibility).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (commentsCueId) setCommentsCueId(null);
      else if (showHistory) setShowHistory(false);
      else if (showFieldModal) setShowFieldModal(false);
      else if (deleteCueId) setDeleteCueId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [commentsCueId, showHistory, showFieldModal, deleteCueId]);

  // ── Show start / end (the project card on the home page) ────────────────
  // The project doc's startTime, endTime and duration are what the home page
  // card shows; every change to them goes through here so the three agree.
  // A new start that passes the current end keeps the show's runtime.
  const showTimesFor = (start: Date, end?: Date) => {
    let nextEnd = end;
    if (!nextEnd) {
      const curStart = project?.startTime ? new Date(project.startTime) : start;
      const curEnd = project?.endTime ? new Date(project.endTime) : new Date(start.getTime() + 60 * 60000);
      const runtime = projectRuntimeMinutes(curStart, curEnd);
      nextEnd = curEnd.getTime() > start.getTime() ? curEnd : new Date(start.getTime() + runtime * 60000);
    }
    return projectTimesPatch(start, nextEnd);
  };

  const writeShowTimes = (times: { startTime: Date; endTime: Date; duration: Date }) => {
    if (!projectId) return;
    setProject((prev) => (prev ? { ...prev, ...times } : prev));
    updateDoc(doc(db, 'projects', projectId), times)
      .catch((err) => reportError(err, 'Couldn’t save the show’s start and end time.'));
  };

  // Writes the cue count (and, when the first cue's start was set on purpose,
  // the show's start) back to the project doc so the home page card matches.
  // Reorders and deletes pass updateStart: false — they never move the show.
  const syncProjectMeta = (updatedCues: Cue[], { updateStart = true, end }: { updateStart?: boolean; end?: Date } = {}) => {
    if (!projectId) return;
    const times = updateStart && updatedCues.length > 0 ? showTimesFor(new Date(updatedCues[0].startTime), end) : null;
    if (times) setProject((prev) => (prev ? { ...prev, ...times } : prev));
    updateDoc(doc(db, 'projects', projectId), {
      cueAmount: updatedCues.length,
      ...(times || {}),
    }).catch(err => console.error('Error syncing project meta:', err));
  };

  // Moving the show's start slides every cue by the same amount, so the run
  // of show keeps its shape (and the first cue still opens the show).
  const handleShowStartChange = (timeStr: string) => {
    if (!canEdit || !project || !timeStr) return;
    const oldStart = new Date(project.startTime);
    const newStart = new Date(fromTimeInput(timeStr, oldStart.toISOString()));
    const delta = newStart.getTime() - oldStart.getTime();
    if (!delta || isNaN(delta)) return;
    writeShowTimes(showTimesFor(newStart));
    if (cues.length === 0) return;
    const shifted = cues.map((c) => shiftBy(c, delta));
    setCues(shifted);
    shifted.forEach((c) => queueCuePatch(c.id, { startTime: c.startTime, endTime: c.endTime }));
  };

  const handleShowEndChange = (timeStr: string) => {
    if (!canEdit || !project || !timeStr) return;
    const start = new Date(project.startTime);
    // The first time on that clock after the start, so a show can run past midnight.
    writeShowTimes(projectTimesPatch(start, new Date(fromTimeInput(timeStr, start.toISOString()))));
  };

  const matchEndToLastCue = () => {
    if (!canEdit || !project || cues.length === 0) return;
    const lastEnd = Math.max(...cues.map((c) => new Date(c.endTime).getTime()));
    writeShowTimes(projectTimesPatch(new Date(project.startTime), new Date(lastEnd)));
  };

  const handleInputChange = (index: number, fieldId: string, value: string) => {
    if (!canEdit) return;
    const updated = [...cues];
    const cue = updated[index];
    if (!cue) return;
    let patch: CuePatch;
    if (fieldId === 'title') {
      updated[index] = { ...cue, title: value };
      patch = { title: value };
    } else {
      const fieldValues = { ...cue.fieldValues, [fieldId]: value };
      updated[index] = { ...cue, fieldValues };
      // Write just this field, so two people editing different columns of the
      // same cue don't overwrite each other.
      patch = SAFE_FIELD_ID.test(fieldId) ? { [`fieldValues.${fieldId}`]: value } : { fieldValues };
    }
    setCues(updated);
    queueCuePatch(cue.id, patch);
  };

  // Applies new start/end times to one cue, then keeps the later cues in
  // step: with auto-timing they all slide by the same amount; without it they
  // only move if they'd overlap. No other cue's length ever changes.
  const applyCueTimes = (index: number, startISO: string, endISO: string) => {
    const before = cues;
    const edited = { ...before[index], startTime: startISO, endTime: endISO };
    const updated = rippleAfterEdit(
      before.map((c, i) => (i === index ? edited : c)), index, before[index].endTime, autoTiming ? 'shift' : 'push',
    );
    setCues(updated);
    queueCuePatch(edited.id, { startTime: startISO, endTime: endISO });
    retimedIds(before, updated).forEach((id) => {
      if (id === edited.id) return;
      const c = updated.find((u) => u.id === id)!;
      queueCuePatch(id, { startTime: c.startTime, endTime: c.endTime });
    });
    if (index === 0 && startISO !== before[0].startTime) syncProjectMeta(updated);
  };

  const handleTimeChange = (index: number, field: 'startTime' | 'endTime', timeStr: string) => {
    if (!canEdit || !timeStr) return;
    const cue = cues[index];
    if (!cue) return;
    const start = new Date(cue.startTime).getTime();
    if (field === 'startTime') {
      // Pick the day for this clock time that lands closest to where the cue
      // sits in the show (the previous cue's end, or its current start). Using
      // the cue's own date moved a past-midnight cue a whole day later.
      const anchor = index > 0 ? new Date(cues[index - 1].endTime).getTime() : start;
      const sameDay = dayjs(fromTimeInput(timeStr, cue.startTime));
      const newStart = [sameDay.subtract(1, 'day'), sameDay, sameDay.add(1, 'day')]
        .map((d) => d.toDate())
        .reduce((best, d) => (Math.abs(d.getTime() - anchor) < Math.abs(best.getTime() - anchor) ? d : best));
      // A new start moves the cue and keeps its length; change the end or the
      // duration to make it longer or shorter.
      const moved = moveTo(cue, newStart.getTime());
      applyCueTimes(index, moved.startTime, moved.endTime);
    } else {
      // An end time is always the first occurrence of that clock time at or
      // after the start — so 11:30 PM → 12:15 AM runs past midnight correctly.
      let newEnd = new Date(fromTimeInput(timeStr, cue.startTime));
      if (newEnd.getTime() < start) newEnd = dayjs(newEnd).add(1, 'day').toDate();
      applyCueTimes(index, cue.startTime, newEnd.toISOString());
    }
  };

  const handleDurationChange = (index: number, minutes: number) => {
    if (!canEdit) return;
    const cue = cues[index];
    if (!cue) return;
    applyCueTimes(index, cue.startTime, dayjs(cue.startTime).add(minutes, 'minute').toISOString());
  };

  // Renumbering after a move/delete keeps the live cue where it is — the
  // operator may be mid-show. Only if the live cue itself is gone does the
  // cue now in its place become live.
  const renumber = (list: Cue[], removedLiveIndex = -1): Cue[] => {
    const hasLive = list.some((c) => c.isLive);
    const fallbackLive = hasLive ? -1 : (removedLiveIndex >= 0 ? Math.min(removedLiveIndex, list.length - 1) : 0);
    return list.map((c, i) => ({ ...c, cueNumber: i + 1, isLive: hasLive ? c.isLive : i === fallbackLive }));
  };

  // Retimes the rows a drop would move (see reflowAfterMove): the dragged cue
  // and the cues it passes swap slots, each keeping its own length.
  const reorderedTimes = (activeId: string, overId: string): Cue[] | null => {
    const oldIndex = cues.findIndex((c) => c.id === activeId);
    const newIndex = cues.findIndex((c) => c.id === overId);
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return null;
    return reflowAfterMove(cues, arrayMove(cues, oldIndex, newIndex));
  };

  const handleDragOver = (event: DragOverEvent) => {
    const { active, over } = event;
    const next = over ? reorderedTimes(String(active.id), String(over.id)) : null;
    setDragPreview(next ? new Map(next.map((c) => [c.id, c.startTime])) : null);
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    setDragPreview(null);
    if (!canEdit) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const moved = reorderedTimes(String(active.id), String(over.id));
    if (!moved) return;
    const previous = cues;
    const reordered = renumber(moved);
    const retimed = retimedIds(previous, reordered);
    setCues(reordered);
    reordered.forEach((c) => { if (retimed.has(c.id)) overrideQueuedTimes(c); });
    try {
      const batch = writeBatch(db);
      reordered.forEach((c) => {
        const before = previous.find((p) => p.id === c.id);
        const timesChanged = retimed.has(c.id);
        if (timesChanged || c.cueNumber !== before?.cueNumber || c.isLive !== before?.isLive) {
          batch.update(doc(db, 'cues', c.id), {
            cueNumber: c.cueNumber, isLive: c.isLive,
            ...(timesChanged && { startTime: c.startTime, endTime: c.endTime }),
          });
        }
      });
      await batch.commit();
      syncProjectMeta(reordered, { updateStart: false });
    } catch (err) {
      setCues(previous);
      reportError(err, 'Couldn’t save the new cue order.');
    }
  };

  const handleColDragEnd = async (event: DragEndEvent) => {
    if (!canEdit) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = fields.findIndex(f => f.id === active.id);
    const newIndex = fields.findIndex(f => f.id === over.id);
    const reordered = arrayMove(fields, oldIndex, newIndex);
    setFields(reordered);
    await persistFields(reordered);
  };

  // Where a new cue starts: right after the last cue, or for the first cue,
  // at the show's start time on the show's date (not "now" — that put first
  // cues on today's date and moved the project's start time to today).
  const firstCueStart = (): Date => {
    if (project?.startTime && !isNaN(new Date(project.startTime).getTime())) return new Date(project.startTime);
    const day = project ? projectCalendarDate(project.date) : new Date();
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9, 0);
  };

  const addCue = async () => {
    if (!canEdit || addingCue) return;
    if (!canAddCue(cues.length)) { setUpgradeFeature('cues'); return; }
    if (!projectId) return;
    const isFirst = cues.length === 0;
    const start = isFirst ? firstCueStart() : new Date(cues[cues.length - 1].endTime);
    const newCue: Omit<Cue, 'id'> = {
      cueNumber: cues.length + 1, title: '',
      startTime: start.toISOString(),
      endTime: new Date(start.getTime() + 30 * 60000).toISOString(),
      projectRef: projectId, isLive: isFirst, fieldValues: {},
    };
    setAddingCue(true);
    try {
      const ref = await addDoc(collection(db, 'cues'), newCue);
      const next = [...cues.filter((c) => c.id !== ref.id), { ...newCue, id: ref.id }];
      setCues(next);
      syncProjectMeta(next);
      // Put the cursor in the new cue's title so typing can start right away.
      setTimeout(() => {
        const inputs = document.querySelectorAll<HTMLTextAreaElement>('.ci-title-input');
        inputs[inputs.length - 1]?.focus();
      }, 50);
    } catch (err) { reportError(err, 'Couldn’t add a cue. Please try again.'); }
    finally { setAddingCue(false); }
  };

  const addField = async () => {
    if (!canEdit) return;
    if (!canUseCustomFields()) { setUpgradeFeature('customFields'); return; }
    if (!newFieldLabel.trim() || !projectId) return;
    const newField: CustomField = {
      id: `field_${Date.now()}`, label: newFieldLabel.trim(), type: newFieldType,
    };
    const updated = [...fields, newField];
    setFields(updated);
    setNewFieldLabel('');
    setNewFieldType('text');
    setShowFieldModal(false);
    await persistFields(updated);
  };

  const removeField = async (id: string) => {
    if (!canEdit) return;
    // Free plans can't add columns back, so they can't remove them either.
    if (!canUseCustomFields()) { setUpgradeFeature('customFields'); return; }
    const field = fields.find((f) => f.id === id);
    const used = cues.filter((c) => (c.fieldValues[id] || '').trim()).length;
    if (used > 0 && !window.confirm(`Remove the "${field?.label}" column? ${used} cue${used !== 1 ? 's have' : ' has'} a value in it, which will be hidden.`)) return;
    const updated = fields.filter((f) => f.id !== id);
    setFields(updated);
    await persistFields(updated);
  };

  const persistFields = async (updated: CustomField[]) => {
    if (!projectId) return;
    try { await updateDoc(doc(db, 'projects', projectId), { fields: updated }); }
    catch (err) { reportError(err, 'Couldn’t save the column changes.'); }
  };

  const handleDeleteCue = async () => {
    if (!canEdit) { setDeleteCueId(null); return; }
    if (!deleteCueId) return;
    const id = deleteCueId;
    const removedIndex = cues.findIndex((c) => c.id === id);
    const wasLive = cues[removedIndex]?.isLive ?? false;
    // Any unsaved edit to the deleted cue is moot.
    const t = timersRef.current.get(id);
    if (t) clearTimeout(t);
    timersRef.current.delete(id);
    patchesRef.current.delete(id);
    failedRef.current.delete(id);
    const previous = cues;
    // With auto-timing the cues after it move up to close the gap.
    const remaining = renumber(removeAt(cues, removedIndex, autoTiming), wasLive ? removedIndex : -1);
    const retimed = retimedIds(previous, remaining);
    remaining.forEach((c) => { if (retimed.has(c.id)) overrideQueuedTimes(c); });
    setCues(remaining);
    setDeleteCueId(null);
    try {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'cues', id));
      remaining.forEach((c) => {
        const before = previous.find((p) => p.id === c.id);
        const timesChanged = retimed.has(c.id);
        if (before && (timesChanged || before.cueNumber !== c.cueNumber || before.isLive !== c.isLive)) {
          batch.update(doc(db, 'cues', c.id), {
            cueNumber: c.cueNumber, isLive: c.isLive,
            ...(timesChanged && { startTime: c.startTime, endTime: c.endTime }),
          });
        }
      });
      await batch.commit();
      syncProjectMeta(remaining, { updateStart: false });
    } catch (err) {
      setCues(previous);
      reportError(err, 'Couldn’t delete that cue.');
    } finally {
      releaseIfIdle(id);
      refreshSaveStatus();
    }
  };

  const handleImport = async (parsedCues: ParsedCue[], newFields: CustomField[], removedFieldIds: string[] = []) => {
    if (!projectId || !project) throw new Error('This project is still loading. Close the import and try again.');
    if (newFields.length > 0 || removedFieldIds.length > 0) {
      const updatedFields = [...fields.filter((f) => !removedFieldIds.includes(f.id)), ...newFields];
      // Fields first, and stop if they fail — otherwise cues would land with
      // values in columns the sheet doesn't show.
      await updateDoc(doc(db, 'projects', projectId), { fields: updatedFields });
      setFields(updatedFields);
    }
    const times = scheduleCues(parsedCues, project.date);
    const startCueNumber = cues.length + 1;
    const noLiveCue = !cues.some((c) => c.isLive);
    const created: Cue[] = parsedCues.map((p, i) => ({
      id: '',
      cueNumber: startCueNumber + i,
      title: p.title,
      startTime: times[i].startTime,
      endTime: times[i].endTime,
      projectRef: projectId,
      isLive: noLiveCue && i === 0,
      fieldValues: p.fieldValues,
    }));
    // Batched writes: one round trip per 450 cues instead of one per cue, and
    // each batch lands all-or-nothing — a failure can't leave half a sheet
    // that a retry would then duplicate.
    for (let i = 0; i < created.length; i += 450) {
      const batch = writeBatch(db);
      created.slice(i, i + 450).forEach((c) => {
        const ref = doc(collection(db, 'cues'));
        c.id = ref.id;
        const { id: _omit, ...data } = c;
        batch.set(ref, data);
      });
      await batch.commit();
    }
    const all = [...cues, ...created];
    setCues(all);
    // A sheet imported into an empty project sets the show's start and end
    // to the sheet's first start and last end, so they match what was imported.
    const lastEnd = created.length > 0 ? new Date(Math.max(...created.map((c) => new Date(c.endTime).getTime()))) : undefined;
    syncProjectMeta(all, { updateStart: cues.length === 0, end: cues.length === 0 ? lastEnd : undefined });
  };

  if (projectMissing) {
    return (
      <div className="ci-shell" style={{ alignItems: 'center', justifyContent: 'center', gap: 16 }}>
        <p className="inter-medium" style={{ color: 'var(--text-primary)' }}>This project doesn’t exist or you don’t have access to it.</p>
        <button className="ci-btn-ghost" onClick={() => navigate('/HomePage')}>Back to projects</button>
      </div>
    );
  }

  if (loading) return <LoadingScreen />;

  // Show schedule strip: the project's start/end (what the home page card
  // shows) next to where the cues actually begin and end.
  const showTimes = project?.startTime && project?.endTime
    ? projectTimesPatch(new Date(project.startTime), new Date(project.endTime)) : null;
  const cueSpan = cues.length > 0 ? {
    start: new Date(Math.min(...cues.map((c) => new Date(c.startTime).getTime()))),
    end: new Date(Math.max(...cues.map((c) => new Date(c.endTime).getTime()))),
  } : null;
  const overrunMin = showTimes && cueSpan ? Math.round((cueSpan.end.getTime() - showTimes.endTime.getTime()) / 60000) : 0;

  return (
    <div className="ci-shell">

      {/* ── Topbar ── */}
      <header className="ci-topbar">
        <div className="ci-topbar-left">
          <img src={logo} className="ci-logo" alt="LiveCue" onClick={() => navigate('/HomePage')} />
          <div className="ci-topbar-divider" />
          <div>
            <div className="ci-proj-name">{project?.title}</div>
            <div className="ci-proj-date">
              {project?.date && projectCalendarDate(project.date).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}
            </div>
          </div>
        </div>
        <div className="ci-topbar-right">
          <span className={`ci-save-status ci-save-${!online && saveStatus !== 'error' ? 'offline' : saveStatus}`} role="status" aria-live="polite">
            {!online && saveStatus !== 'error' && '● Offline — will save when reconnected'}
            {online && saveStatus === 'saving' && '● Saving…'}
            {online && saveStatus === 'saved'  && '✓ All changes saved'}
            {saveStatus === 'error'  && <button className="ci-save-retry" onClick={retryFailed} title="Retry saving">⚠ Not saved — retry</button>}
          </span>
          <span className="ci-count-badge">{cues.length} cue{cues.length !== 1 ? 's' : ''}</span>
          {canEdit && <button className="ci-btn-ghost" onClick={() => canUseCustomFields() ? setShowFieldModal(true) : setUpgradeFeature('customFields')}><IconSettings size={15} /> Fields</button>}
          {canEdit && <button className="ci-btn-ghost" onClick={() => canUseAIImport(0) ? setShowAIImport(true) : setUpgradeFeature('aiImport')} disabled={!project}><IconUpload size={15} /> Import</button>}
          <button
            className={`ci-btn-ghost${autoTiming ? ' ci-btn-ghost--on' : ''}`}
            onClick={toggleAutoTiming}
            title="On: changing a cue's time or duration slides every later cue by the same amount, and deleting a cue closes its gap. Off: later cues only move if they'd overlap."
          ><IconRefresh size={15} /> Auto-time: {autoTiming ? 'On' : 'Off'}</button>
          <button className="ci-btn-ghost" onClick={() => window.print()}><IconPrinter size={15} /> Print / PDF</button>
          <button className="ci-btn-ghost" onClick={() => project && exportCuesToCsv(project.title, cues, fields)}><IconDownload size={15} /> CSV</button>
          <button className="ci-btn-ghost" onClick={() => setShowHistory(true)}><IconHistory size={15} /> History</button>
          <button className="ci-btn-live" onClick={() => navigate(`/AdminPage/${projectId}`)}><IconBroadcast size={15} /> Go Live</button>
        </div>
      </header>

      {showTimes && (
        <div className="ci-schedule" aria-label="Show schedule">
          <label className="ci-sched-field" title="Changing the show's start moves every cue by the same amount">
            <span className="ci-sched-label">Show start</span>
            <TimeField
              ariaLabel="Show start time"
              value={toTimeInput(showTimes.startTime.toISOString())}
              onCommit={handleShowStartChange}
              disabled={!canEdit}
            />
          </label>
          <span className="ci-sched-arrow" aria-hidden="true">→</span>
          <label className="ci-sched-field">
            <span className="ci-sched-label">Show end</span>
            <TimeField
              ariaLabel="Show end time"
              value={toTimeInput(showTimes.endTime.toISOString())}
              onCommit={handleShowEndChange}
              disabled={!canEdit}
            />
          </label>
          <span className="ci-sched-meta">
            {formatDuration((showTimes.endTime.getTime() - showTimes.startTime.getTime()) / 60000)} show
          </span>
          {cueSpan && (
            <span className="ci-sched-meta">
              Cues {dayjs(cueSpan.start).format('h:mm A')} – {dayjs(cueSpan.end).format('h:mm A')}
            </span>
          )}
          {cueSpan && overrunMin !== 0 && (
            <span className={`ci-sched-flag ci-sched-flag--${overrunMin > 0 ? 'over' : 'under'}`}>
              {overrunMin > 0
                ? `Cues run ${formatDuration(overrunMin)} past the show end`
                : `Cues finish ${formatDuration(-overrunMin)} before the show end`}
              {canEdit && (
                <button className="ci-sched-fix" onClick={matchEndToLastCue}>
                  Set end to {dayjs(cueSpan.end).format('h:mm A')}
                </button>
              )}
            </span>
          )}
        </div>
      )}

      {saveError && (
        <div className="ci-error-banner" role="alert">
          <span>⚠ {saveError}</span>
          {failedRef.current.size > 0
            ? <button onClick={retryFailed}>Retry</button>
            : <button className="ci-error-dismiss" onClick={() => setSaveError(null)} aria-label="Dismiss">×</button>}
        </div>
      )}

      {!canEdit && (
        <div className="ci-readonly-banner">
          <IconEye size={15} /> View only — your role ({teamRole}) can't edit this cue sheet.
          {teamRole === 'operator' && ' You can run the show from Go Live.'}
        </div>
      )}

      {/* ── Table (scrolls both axes) ── */}
      <div className="ci-table-wrap">
        <div className="ci-table-inner">

          {/* Column headers — sticky top */}
          <div className="ci-header-row">
            <div className="ci-col-spine ci-th-corner" />
            <div className="ci-col-title ci-th">Title</div>
            <div className="ci-col-field ci-th">Start</div>
            <div className="ci-col-field ci-th">End</div>
            <div className="ci-col-duration ci-th">Duration</div>
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleColDragEnd}>
              <SortableContext items={fields.map(f => f.id)} strategy={horizontalListSortingStrategy}>
                {fields.map(f => (
                  <SortableFieldHeader key={f.id} field={f} onRemove={removeField} editable={canEdit && canUseCustomFields()} />
                ))}
              </SortableContext>
            </DndContext>
            <div className="ci-col-del ci-th" />
          </div>

          {/* Cue rows */}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[lockToVerticalAxis]}
            onDragOver={handleDragOver}
            onDragEnd={handleDragEnd}
            onDragCancel={() => setDragPreview(null)}
          >
            <SortableContext items={cues.map(c => c.id)} strategy={verticalListSortingStrategy}>
              {cues.map((cue, index) => (
                <SortableCueRow
                  key={cue.id}
                  cue={cue}
                  index={index}
                  fields={fields}
                  isLast={index === cues.length - 1}
                  dragEnabled={canDragReorder() && canEdit}
                  editable={canEdit}
                  previewStart={dragPreview?.get(cue.id)}
                  onFieldBlur={flushCue}
                  onInputChange={handleInputChange}
                  onTimeChange={handleTimeChange}
                  onDurationChange={handleDurationChange}
                  onDelete={setDeleteCueId}
                  onOpenComments={setCommentsCueId}
                  commentCount={comments.filter((c) => c.cueId === cue.id).length}
                />
              ))}
            </SortableContext>
          </DndContext>

          {/* Add cue row */}
          {canEdit && (
            <div
              className="ci-add-row"
              onClick={addCue}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); addCue(); } }}
              role="button"
              tabIndex={0}
              aria-disabled={addingCue}
            >
              <div className="ci-col-spine ci-add-spine" />
              <div className="ci-add-label">{addingCue ? 'Adding…' : cues.length === 0 ? '+ Add your first cue' : '+ Add cue'}</div>
            </div>
          )}

        </div>
      </div>

      {/* ── Delete confirmation ── */}
      {deleteCueId && (
        <div className="confirm-overlay" onClick={() => setDeleteCueId(null)}>
          <div className="confirm-modal" onClick={e => e.stopPropagation()}>
            <h3 className="inter-bold" style={{ color: 'var(--text-primary)', marginBottom: 10 }}>Delete Cue?</h3>
            <p className="inter-regular" style={{ color: 'var(--text-muted)', fontSize: 14, marginBottom: 24 }}>
              Are you sure you want to delete{cueToDelete?.title
                ? <> cue <strong style={{ color: 'var(--text-primary)' }}>"{cueToDelete.title}"</strong></>
                : ' this cue'}? This cannot be undone.
            </p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button className="confirm-btn-cancel" onClick={() => setDeleteCueId(null)}>Cancel</button>
              <button className="confirm-btn-delete" onClick={handleDeleteCue}>Delete</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Import wizard ── */}
      {showAIImport && project && (
        <ImportWizard
          projectId={projectId!}
          projectDate={projectCalendarDate(project.date)}
          projectStartTime={project.startTime}
          fields={fields}
          existingCueCount={cues.length}
          defaultStartTime={cues.length > 0 ? new Date(cues[cues.length - 1].endTime) : undefined}
          onClose={() => setShowAIImport(false)}
          onImport={handleImport}
        />
      )}

      {/* ── Add field modal ── */}
      {showFieldModal && (
        <div className="field-modal-overlay" onClick={() => setShowFieldModal(false)}>
          <div className="field-modal" onClick={(e) => e.stopPropagation()}>
            <h3 className="inter-bold" style={{ marginBottom: 16, color: 'var(--text-primary)' }}>Add Custom Field</h3>
            <label className="inter-medium" style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 6, display: 'block' }}>
              Field Label
            </label>
            <input
              className="field-modal-input"
              placeholder="e.g. Microphone Type"
              value={newFieldLabel}
              onChange={(e) => setNewFieldLabel(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') addField(); }}
              autoFocus
            />
            <label className="inter-medium" style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '12px 0 6px', display: 'block' }}>
              Field Type
            </label>
            <div style={{ display: 'flex', gap: 10 }}>
              <button className={`field-type-btn ${newFieldType === 'text' ? 'active' : ''}`} onClick={() => setNewFieldType('text')}>Text</button>
              <button className={`field-type-btn ${newFieldType === 'time' ? 'active' : ''}`} onClick={() => setNewFieldType('time')}>Time</button>
            </div>
            <div style={{ display: 'flex', gap: 10, marginTop: 20 }}>
              <button className="field-modal-cancel" onClick={() => setShowFieldModal(false)}>Cancel</button>
              <button className="field-modal-add" onClick={addField}>Add Field</button>
            </div>
          </div>
        </div>
      )}

      {upgradeFeature && (
        <UpgradeModal feature={upgradeFeature} currentPlan={plan} onClose={() => setUpgradeFeature(null)} />
      )}

      {/* Comments drawer */}
      {commentsCueId && (() => {
        const cue = cues.find((c) => c.id === commentsCueId);
        const thread = comments.filter((c) => c.cueId === commentsCueId);
        return (
          <>
            <div className="ci-cmt-overlay" onClick={() => setCommentsCueId(null)} />
            <div className="ci-cmt-drawer" role="dialog" aria-modal="true" aria-label="Cue comments">
              <div className="ci-cmt-head">
                <div>
                  <div className="ci-cmt-label">COMMENTS</div>
                  <div className="ci-cmt-title">{cue ? `${cue.cueNumber}. ${cue.title || 'Untitled'}` : ''}</div>
                </div>
                <button className="ci-cmt-close" onClick={() => setCommentsCueId(null)} aria-label="Close comments"><IconX size={16} /></button>
              </div>
              <div className="ci-cmt-list">
                {thread.length === 0 && <div className="ci-cmt-empty">No comments yet. Start the conversation.</div>}
                {thread.map((c) => (
                  <div key={c.id} className="ci-cmt-item">
                    <div className="ci-cmt-item-head">
                      <span className="ci-cmt-author">{c.authorName}</span>
                      <span className="ci-cmt-time">{new Date(c.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
                      {auth.currentUser?.uid === c.uid && (
                        <button className="ci-cmt-del" onClick={() => deleteComment(c.id)} aria-label="Delete comment"><IconX size={13} /></button>
                      )}
                    </div>
                    <div className="ci-cmt-text">{c.text}</div>
                  </div>
                ))}
              </div>
              <div className="ci-cmt-compose">
                <textarea
                  className="ci-cmt-input"
                  placeholder="Add a comment…"
                  aria-label="Add a comment"
                  autoFocus
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addComment(); } }}
                  rows={2}
                />
                <button className="ci-cmt-send" onClick={addComment} disabled={!commentText.trim()}>Post</button>
              </div>
            </div>
          </>
        );
      })()}

      {/* Revision history drawer */}
      {showHistory && (
        <>
          <div className="ci-cmt-overlay" onClick={() => setShowHistory(false)} />
          <div className="ci-cmt-drawer" role="dialog" aria-modal="true" aria-label="Revision history">
            <div className="ci-cmt-head">
              <div>
                <div className="ci-cmt-label">REVISION HISTORY</div>
                <div className="ci-cmt-title">Saved versions</div>
              </div>
              <button className="ci-cmt-close" onClick={() => setShowHistory(false)} aria-label="Close history"><IconX size={16} /></button>
            </div>
            <div className="ci-cmt-compose" style={{ borderTop: 'none', borderBottom: '1px solid var(--border-main, rgba(127,168,181,0.14))' }}>
              <button className="ci-cmt-send" style={{ alignSelf: 'stretch' }} onClick={saveVersion} disabled={!canEdit}>
                <IconSave size={15} /> Save current version
              </button>
            </div>
            <div className="ci-cmt-list">
              {snapshots.length === 0 && <div className="ci-cmt-empty">No saved versions yet. Save one before big changes so you can roll back.</div>}
              {snapshots.map((s) => (
                <div key={s.id} className="ci-ver-item">
                  <div className="ci-ver-info">
                    <div className="ci-ver-label">{s.label}</div>
                    <div className="ci-ver-meta">
                      {s.cues.length} cue{s.cues.length !== 1 ? 's' : ''} · {s.authorName} · {new Date(s.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                    </div>
                  </div>
                  <button className="ci-ver-restore" onClick={() => restoreVersion(s)} disabled={restoring || !canEdit}>
                    {restoring ? '…' : 'Restore'}
                  </button>
                  <button className="ci-cmt-del" onClick={() => deleteVersion(s.id)} aria-label="Delete version"><IconX size={13} /></button>
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {/* Print / PDF (hidden on screen; shown by the print stylesheet) */}
      {project && (
        <PrintableCueSheet
          title={project.title}
          date={projectCalendarDate(project.date)}
          cues={cues}
          fields={fields}
        />
      )}

    </div>
  );
}

export default CueInput;
