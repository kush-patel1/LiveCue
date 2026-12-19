import { MutableRefObject, ReactNode, useEffect, useRef, useState } from "react";
import { IconPrinter, IconBroadcast, IconChevronLeft, IconChevronRight, IconMegaphone, IconTimer, IconEdit, IconX, IconPlus, IconUndo, IconSkip, IconGrip } from "../../Components/Icons/Icons";
import { usePageTitle } from "../../Hooks/usePageTitle";
import { useMediaQuery } from "../../Hooks/useMediaQuery";
import { useNavigate, useParams } from "react-router-dom";
import "./AdminPage.css";
import { Project } from "../../Interfaces/Project/Project";
import { Cue } from "../../Interfaces/Cue/Cue";
import { CustomField, DEFAULT_FIELDS } from "../../Interfaces/CustomField/CustomField";
import { db, collection, getDocs, query, where, updateDoc, doc, onSnapshot, writeBatch } from "../../Backend/firebase";
import { LiveCueMini, useOutOfView } from "../../Components/LiveCueMini/LiveCueMini";
import { projectCalendarDate } from "../../utils/projectDate";
import { LoadingScreen } from "../../Components/LoadingScreen/LoadingScreen";
import { PrintableCueSheet } from "../../Components/PrintableCueSheet/PrintableCueSheet";
import { usePlan } from "../../Hooks/usePlan";
import {
  DndContext, closestCenter, MouseSensor, TouchSensor, KeyboardSensor, useSensor, useSensors, DragEndEvent, DragOverEvent, Modifier,
} from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, verticalListSortingStrategy, useSortable, sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { parseDuration, formatDuration, durationMs } from "../Cue Input/cueTiming";
import {
  moveCue, nudge, setDuration, toggleSkip, insertAfter, setTitle, setField,
  diffSheets, isEmptyChange, undoEntryFor, applyUndo, nextActiveIndex, prevActiveIndex,
  SheetChange, UndoEntry,
} from "./liveEdits";
import { clickable } from '../../utils/clickable';

// Cards only slide along the runway while dragging: left/right on wide
// screens, up/down when the runway is a stacked list (phones, iPad portrait).
const lockToHorizontalAxis: Modifier = ({ transform }) => ({ ...transform, y: 0 });
const lockToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });
// Matches the stacked layout breakpoint in AdminPage.css.
const STACKED_QUERY = '(max-width: 900px)';

const NEW_CUE_MINUTES = 5;
const UNDO_LIMIT = 30;

type InlineKind = 'title' | 'duration' | `field:${string}`;

// A runway card that can be dragged by its grip when `draggable` is set.
function SortableCard({ id, draggable, className, cardRef, children }: {
  id: string; draggable: boolean; className: string;
  cardRef?: MutableRefObject<HTMLDivElement | null>;
  children: (handle: Record<string, any> | null) => ReactNode; // eslint-disable-line @typescript-eslint/no-explicit-any
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id, disabled: !draggable });
  // With a mouse the whole card can be picked up (after a 5px move), except
  // from inside a text box being edited. On touch only the grip starts a
  // drag, so swiping a card scrolls and taps edit. The grip is also the
  // keyboard handle (Space / arrows).
  const notFromInput = (fn?: Function) => (e: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any, @typescript-eslint/ban-types
    const t = e.target as HTMLElement;
    if (t.closest('input, textarea, [contenteditable="true"]')) return;
    fn?.(e);
  };
  const cardListeners = draggable && listeners
    ? { onMouseDown: notFromInput(listeners.onMouseDown) }
    : {};
  return (
    <div
      ref={(node) => { setNodeRef(node); if (cardRef) cardRef.current = node; }}
      className={`${className}${draggable ? ' adm-card--draggable' : ''}${isDragging ? ' adm-card--dragging' : ''}`}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      {...cardListeners}
    >
      {children(draggable ? { ...attributes, ...listeners } : null)}
    </div>
  );
}

// Text box shown in place of a value while it's being edited. Enter or
// leaving the box saves; Escape cancels.
function InlineInput({ value, onChange, onSave, onCancel, className, placeholder, ariaLabel }: {
  value: string; onChange: (v: string) => void; onSave: () => void; onCancel: () => void;
  className?: string; placeholder?: string; ariaLabel: string;
}) {
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save) onSave(); else onCancel();
  };
  return (
    <input
      className={`adm-inline-input ${className || ''}`}
      value={value}
      autoFocus
      placeholder={placeholder}
      aria-label={ariaLabel}
      onFocus={(e) => e.target.select()}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      }}
      onBlur={() => finish(true)}
    />
  );
}

interface AdminPageProps {
  projects: Project[];
}

function todSecs(iso: string): number {
  const d = new Date(iso);
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

function cueDurationSecs(cue: Cue): number {
  return Math.max(0, todSecs(cue.endTime) - todSecs(cue.startTime));
}

// Drift measured against the cue's own planned DURATION (not the scheduled
// clock time): how long the cue actually ran vs how long it was allotted.
// Positive = ran long (behind), negative = wrapped early (ahead), null until
// the cue has started. A cue actually ends when the next cue goes live; the
// still-live cue is measured against "now" and reads on-time until it overruns.
function driftMinutes(sorted: Cue[], index: number, nowMs: number): number | null {
  const cue = sorted[index];
  if (!cue.actualStartTime) return null;
  const startMs = new Date(cue.actualStartTime).getTime();
  let endMs: number | null = null;
  for (let j = index + 1; j < sorted.length; j++) {
    const later = sorted[j].actualStartTime;
    if (later) { endMs = new Date(later).getTime(); break; }
  }
  const actualSecs = ((endMs ?? nowMs) - startMs) / 1000;
  const planned = cueDurationSecs(cue);
  if (cue.isLive && actualSecs < planned) return 0; // on track — no overrun yet
  return Math.round((actualSecs - planned) / 60);
}

function mapCue(data: any, id: string): Cue {
  const fieldValues: Record<string, string> = data.fieldValues || {};
  if (!data.fieldValues) {
    ['presenter','location','avMedia','audioSource','sideScreens','centerScreen','lighting','ambientLights','notes']
      .forEach(k => { if (data[k]) fieldValues[k] = data[k]; });
  }
  return {
    id,
    cueNumber: data.cueNumber,
    title: data.title || '',
    startTime: data.startTime?.toDate ? data.startTime.toDate().toISOString() : (data.startTime || new Date().toISOString()),
    endTime: data.endTime?.toDate ? data.endTime.toDate().toISOString() : (data.endTime || new Date().toISOString()),
    projectRef: data.projectRef,
    isLive: data.isLive ?? false,
    fieldValues,
    actualStartTime: data.actualStartTime,
    skipped: !!data.skipped,
  };
}

function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
}

function fmtDuration(startIso: string, endIso: string) {
  const mins = Math.round((todSecs(endIso) - todSecs(startIso)) / 60);
  if (mins <= 0) return '—';
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function fmtElapsed(seconds: number) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}

function fmtCountdown(secs: number) {
  const abs = Math.abs(Math.round(secs));
  const s = abs % 60;
  const m = Math.floor(abs / 60) % 60;
  const h = Math.floor(abs / 3600);
  if (h > 0) return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}

function toTimeInput(iso: string) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
}

function applyTimeInput(baseIso: string, timeStr: string): string {
  const d = new Date(baseIso);
  const [h, m] = timeStr.split(':').map(Number);
  d.setHours(h, m, 0, 0);
  return d.toISOString();
}

function AdminPage({ projects }: AdminPageProps) {
  const navigate = useNavigate();
  const { projectId } = useParams();
  const [cues, setCues] = useState<Cue[]>([]);
  const [project, setProject] = useState<Project | null>(null);
  usePageTitle(project ? `${project.title} – Admin` : "Admin");
  const [fields, setFields] = useState<CustomField[]>(DEFAULT_FIELDS);
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(new Date());
  // Show timer counts from when this page loaded, so a refresh resets it to 0.
  const [openedAtMs] = useState(() => Date.now());
  const [urlCopied, setUrlCopied] = useState(false);
  const [shareEnabled, setShareEnabled] = useState(true);
  const [broadcastInput, setBroadcastInput] = useState('');
  const [broadcastSent, setBroadcastSent] = useState(false);
  const [editingCue, setEditingCue] = useState<Cue | null>(null);
  const [sheet, setSheet] = useState<'broadcast' | 'share' | null>(null);
  const [editForm, setEditForm] = useState<{ title: string; startTime: string; endTime: string; fieldValues: Record<string,string> }>({
    title: '', startTime: '', endTime: '', fieldValues: {},
  });
  const liveCardRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const shareUrl = `https://live-cue.com/#/LiveCueSheet/${projectId}`;

  // Live editing (owner/editor only; operators can run cues but not change them).
  const uid = (JSON.parse(sessionStorage.getItem('CURRENT_USER') || 'null'))?.id ?? null;
  const { canEdit, canAddCue, canDragReorder } = usePlan(uid);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [toast, setToast] = useState<{ text: string; error?: boolean; undo?: boolean } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [inline, setInline] = useState<{ id: string; kind: InlineKind; value: string } | null>(null);
  const [dragPreview, setDragPreview] = useState<Map<string, string> | null>(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    // Touch: press and hold to pick a card up, so swiping still scrolls the runway.
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // Initial load + project metadata
  useEffect(() => {
    if (!projectId) return;
    getDocs(query(collection(db, 'cues'), where('projectRef', '==', projectId)))
      .then(snap => {
        setCues(snap.docs.map(d => mapCue(d.data(), d.id)));
        setLoading(false);
      })
      .catch(console.error);
    const found = projects.find(p => p.firebaseID === projectId);
    if (found) {
      setProject(found);
      setFields(found.fields?.length ? found.fields : DEFAULT_FIELDS);
      setShareEnabled(found.shareEnabled !== false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, projects]);

  // Project doc: keeps the title, date, fields and share switch right after a
  // refresh (the projects list from the home page is empty then).
  useEffect(() => {
    if (!projectId) return;
    return onSnapshot(doc(db, 'projects', projectId), snap => {
      if (!snap.exists()) return;
      const data = snap.data();
      const toDate = (v: any) => (v?.toDate ? v.toDate() : v ? new Date(v) : undefined); // eslint-disable-line @typescript-eslint/no-explicit-any
      setProject(prev => ({
        ...(prev || {}),
        ...data,
        firebaseID: projectId,
        title: data.title || prev?.title || '',
        date: data.date ? projectCalendarDate(toDate(data.date)) : (prev?.date as Date),
        startTime: toDate(data.startTime) ?? prev?.startTime,
        endTime: toDate(data.endTime) ?? prev?.endTime,
        fields: data.fields?.length ? data.fields : DEFAULT_FIELDS,
      } as Project));
      setFields(data.fields?.length ? data.fields : DEFAULT_FIELDS);
      setShareEnabled(data.shareEnabled !== false);
    }, () => {});
  }, [projectId]);

  // Real-time listener
  useEffect(() => {
    if (!projectId) return;
    const q = query(collection(db, 'cues'), where('projectRef', '==', projectId));
    return onSnapshot(q, snap => {
      setCues(snap.docs.map(d => mapCue(d.data(), d.id)));
      setLoading(false);
    });
  }, [projectId]);

  // Live clock (every second)
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  const liveCueId = cues.find(c => c.isLive)?.id;
  const liveOutOfView = useOutOfView(liveCardRef, `${liveCueId}-${loading}`);
  const stacked = useMediaQuery(STACKED_QUERY);
  const jumpToLive = () => liveCardRef.current?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: stacked ? 'center' : 'nearest' });

  // Auto-scroll live card to center when the show moves on
  useEffect(() => {
    if (stacked) {
      // Stacked list: bring the live card into view, unless someone is typing.
      const active = document.activeElement;
      if (active && active.closest('input, textarea')) return;
      liveCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (liveCardRef.current && scrollRef.current) {
      const card = liveCardRef.current;
      const container = scrollRef.current;
      container.scrollTo({
        left: card.offsetLeft + card.offsetWidth / 2 - container.offsetWidth / 2,
        behavior: 'smooth',
      });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveCueId, loading]);

  const sorted = [...cues].sort((a, b) => a.cueNumber - b.cueNumber);
  const liveIdx = sorted.findIndex(c => c.isLive);
  const liveCue = liveIdx >= 0 ? sorted[liveIdx] : null;
  // Skipped cues are passed over by Next and never count as "next up".
  const nextIdx = nextActiveIndex(sorted, liveIdx);
  const prevIdx = liveIdx >= 0 ? prevActiveIndex(sorted, liveIdx) : -1;
  const nextCue = nextIdx >= 0 ? sorted[nextIdx] : undefined;
  const activeCount = sorted.filter(c => !c.skipped).length;
  const sortedRef = useRef(sorted);
  sortedRef.current = sorted;
  const globalDrift = liveIdx >= 0 ? driftMinutes(sorted, liveIdx, now.getTime()) : null;
  const isOnAir = liveIdx >= 0;

  const showElapsedSecs = Math.max(0, Math.floor((now.getTime() - openedAtMs) / 1000));

  const ns = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();

  // Next up: while a cue is live, counts down what's left of it (the stage
  // monitor countdown); before the show, counts to the next cue's start.
  const liveRemainingSecs = liveCue
    ? cueDurationSecs(liveCue) - (liveCue.actualStartTime ? (now.getTime() - new Date(liveCue.actualStartTime).getTime()) / 1000 : 0)
    : null;
  const nextCueSecs = nextCue ? (liveRemainingSecs ?? todSecs(nextCue.startTime) - ns) : null;

  // Elapsed on the live cue measured from when it actually started (not the
  // scheduled clock), so the progress bar tracks real time-in-cue.
  const liveElapsedSecs = liveCue
    ? (liveCue.actualStartTime
        ? Math.max(0, (now.getTime() - new Date(liveCue.actualStartTime).getTime()) / 1000)
        : 0)
    : null;
  const liveDurationSecs = liveCue ? cueDurationSecs(liveCue) : null;
  const liveProgressPct = (liveElapsedSecs != null && liveDurationSecs && liveDurationSecs > 0)
    ? Math.min(100, Math.max(0, (liveElapsedSecs / liveDurationSecs) * 100))
    : 0;

  // Put the first cue live; its actualStartTime is what starts the show timer.
  const goLive = async () => {
    const first = nextActiveIndex(sorted, -1);
    if (first < 0) return;
    const batch = writeBatch(db);
    sorted.forEach((c, i) => {
      if (i === first) batch.update(doc(db, 'cues', c.id), { isLive: true, actualStartTime: new Date().toISOString() });
      else if (c.isLive) batch.update(doc(db, 'cues', c.id), { isLive: false });
    });
    await batch.commit();
  };

  // Flip both cues in a single atomic batch so the real-time listener never
  // observes an in-between state with no live cue (which flashed "No cue live").
  const handleNextCue = async () => {
    if (liveIdx === -1 || nextIdx < 0) return;
    const next = sorted[nextIdx];
    const batch = writeBatch(db);
    batch.update(doc(db, 'cues', sorted[liveIdx].id), { isLive: false });
    batch.update(doc(db, 'cues', next.id), { isLive: true, actualStartTime: new Date().toISOString() });
    await batch.commit();
  };

  const handlePrevCue = async () => {
    if (prevIdx < 0) return;
    const batch = writeBatch(db);
    batch.update(doc(db, 'cues', sorted[liveIdx].id), { isLive: false });
    batch.update(doc(db, 'cues', sorted[prevIdx].id), { isLive: true });
    await batch.commit();
  };

  const openEditor = (cue: Cue) => {
    setEditingCue(cue);
    setEditForm({
      title: cue.title,
      startTime: toTimeInput(cue.startTime),
      endTime: toTimeInput(cue.endTime),
      fieldValues: { ...cue.fieldValues },
    });
  };

  const saveEdit = async () => {
    if (!editingCue) return;
    const idx = sorted.findIndex(c => c.id === editingCue.id);
    if (idx < 0) { setEditingCue(null); return; }
    const next = [...sorted];
    next[idx] = {
      ...sorted[idx],
      title: editForm.title,
      startTime: applyTimeInput(editingCue.startTime, editForm.startTime),
      endTime: applyTimeInput(editingCue.endTime, editForm.endTime),
      fieldValues: editForm.fieldValues,
    };
    setEditingCue(null);
    await commit(`Edited cue ${sorted[idx].cueNumber}`, next);
  };

  // ── Live edits ──────────────────────────────────────────────────────────
  // Every change is applied on screen at once, written in one batch (viewers'
  // live sheets update from the same Firestore listener), and can be undone.

  const flash = (text: string, opts: { error?: boolean; undo?: boolean } = {}) => {
    setToast({ text, ...opts });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), opts.error ? 6000 : 5000);
  };
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);

  const writeChange = async (change: SheetChange) => {
    const batch = writeBatch(db);
    change.creates.forEach(c => batch.set(doc(db, 'cues', c.id), {
      cueNumber: c.cueNumber, title: c.title, startTime: c.startTime, endTime: c.endTime,
      projectRef: c.projectRef ?? projectId, isLive: false, fieldValues: c.fieldValues || {}, skipped: !!c.skipped,
    }));
    change.updates.forEach(u => batch.update(doc(db, 'cues', u.id), u.patch));
    change.deletes.forEach(id => batch.delete(doc(db, 'cues', id)));
    await batch.commit();
  };

  const commit = async (label: string, next: Cue[]) => {
    if (!canEdit) return;
    const before = sortedRef.current;
    const change = diffSheets(before, next);
    if (isEmptyChange(change)) return;
    setCues(next);
    try {
      await writeChange(change);
      setUndoStack(s => [...s.slice(-(UNDO_LIMIT - 1)), undoEntryFor(label, before, change)]);
      flash(label, { undo: true });
    } catch (err) {
      console.error(err);
      setCues(before);
      flash('Couldn’t save that change. Check your connection and try again.', { error: true });
    }
  };

  const undo = async () => {
    const entry = undoStack[undoStack.length - 1];
    if (!entry || !canEdit) return;
    const before = sortedRef.current;
    const next = applyUndo(before, entry);
    const change = diffSheets(before, next);
    setUndoStack(s => s.slice(0, -1));
    if (isEmptyChange(change)) { flash(`Undid: ${entry.label}`); return; }
    setCues(next);
    try {
      await writeChange(change);
      flash(`Undid: ${entry.label}`);
    } catch (err) {
      console.error(err);
      setCues(before);
      setUndoStack(s => [...s, entry]);
      flash('Couldn’t undo. Check your connection and try again.', { error: true });
    }
  };

  // Cmd/Ctrl+Z undoes the last live change (but not while typing).
  const undoRef = useRef(undo);
  undoRef.current = undo;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      e.preventDefault();
      undoRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const cueName = (c: Cue) => c.title ? `“${c.title}”` : `cue ${c.cueNumber}`;

  const handleNudge = (index: number, delta: number) => {
    const c = sorted[index];
    commit(`${delta > 0 ? 'Added' : 'Took'} ${Math.abs(delta)} min ${delta > 0 ? 'to' : 'off'} ${cueName(c)}`, nudge(sorted, index, delta));
  };

  const handleSkip = (index: number) => {
    const c = sorted[index];
    commit(`${c.skipped ? 'Restored' : 'Skipped'} ${cueName(c)}`, toggleSkip(sorted, index));
  };

  const handleInsert = (index: number) => {
    if (!canAddCue(sorted.length)) { flash('Your plan’s cue limit is reached. Upgrade to add more cues.', { error: true }); return; }
    const id = doc(collection(db, 'cues')).id;
    const next = insertAfter(sorted, index, { id, title: 'New cue', minutes: NEW_CUE_MINUTES, projectRef: projectId });
    const label = index >= 0 ? `Added a cue after ${cueName(sorted[index])}` : 'Added a cue at the top';
    commit(label, next).then(() => setInline({ id, kind: 'title', value: 'New cue' }));
  };

  const startInline = (cue: Cue, kind: InlineKind) => {
    if (!canEdit) return;
    const value = kind === 'title' ? cue.title
      : kind === 'duration' ? formatDuration(durationMs(cue) / 60000)
      : (cue.fieldValues[kind.slice(6)] || '');
    setInline({ id: cue.id, kind, value });
  };

  const saveInline = () => {
    if (!inline) return;
    const { id, kind, value } = inline;
    setInline(null);
    const index = sorted.findIndex(c => c.id === id);
    if (index < 0) return;
    const c = sorted[index];
    if (kind === 'title') {
      commit(`Renamed cue ${c.cueNumber}`, setTitle(sorted, index, value.trim()));
    } else if (kind === 'duration') {
      const mins = parseDuration(value);
      if (mins == null || mins <= 0) { flash('Couldn’t read that length. Try 5, 1:30 or 1h 30m.', { error: true }); return; }
      commit(`${cueName(c)} now runs ${formatDuration(mins)}`, setDuration(sorted, index, mins));
    } else {
      const fieldId = kind.slice(6);
      const label = fields.find(f => f.id === fieldId)?.label || 'field';
      commit(`Updated ${label} on cue ${c.cueNumber}`, setField(sorted, index, fieldId, value.trim()));
    }
  };

  const handleDragOver = ({ active, over }: DragOverEvent) => {
    const next = over ? moveCue(sorted, String(active.id), String(over.id)) : null;
    setDragPreview(next ? new Map(next.map(c => [c.id, c.startTime])) : null);
  };

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    setDragPreview(null);
    if (!over || active.id === over.id) return;
    const next = moveCue(sorted, String(active.id), String(over.id));
    if (!next) return;
    const moved = next.find(c => c.id === active.id)!;
    commit(`Moved ${cueName(moved)} to #${moved.cueNumber}`, next);
  };

  const sendBroadcast = async () => {
    if (!broadcastInput.trim() || !projectId) return;
    await updateDoc(doc(db, 'projects', projectId), {
      broadcastMessage: broadcastInput.trim(),
      broadcastAt: new Date().toISOString(),
    });
    setBroadcastSent(true);
    setTimeout(() => setBroadcastSent(false), 2000);
  };

  const clearBroadcast = async () => {
    if (!projectId) return;
    await updateDoc(doc(db, 'projects', projectId), {
      broadcastMessage: '',
      broadcastAt: null,
    });
    setBroadcastInput('');
  };

  const copyUrl = () => {
    navigator.clipboard.writeText(shareUrl).then(() => {
      setUrlCopied(true);
      setTimeout(() => setUrlCopied(false), 2000);
    });
  };

  const toggleShare = async () => {
    if (!projectId) return;
    const next = !shareEnabled;
    setShareEnabled(next);
    try {
      await updateDoc(doc(db, 'projects', projectId), { shareEnabled: next });
    } catch {
      setShareEnabled(!next); // revert on failure
    }
  };

  // Upcoming cues can be dragged; the live cue and what's already run stay put.
  const isDraggable = (index: number) => canEdit && canDragReorder() && index > liveIdx;

  function cardVariant(index: number): 'past' | 'live' | 'next' | 'future' {
    if (liveIdx < 0) return index === nextIdx ? 'next' : 'future';
    const diff = index - liveIdx;
    if (diff < 0) return 'past';
    if (diff === 0) return 'live';
    if (sorted[index].skipped) return 'future';
    if (index === nextIdx) return 'next';
    return 'future';
  }

  if (loading) return <LoadingScreen />;

  // Go Live, or Prev / Next once the show is running. Lives in the console on
  // wide screens and in a dock pinned to the bottom on phones and iPad portrait.
  const cueControls = !isOnAir ? (
    <button className="adm-go-live-btn adm-go-live-btn--cue" onClick={goLive} disabled={sorted.length === 0}>
      <span className="adm-go-dot" />
      GO LIVE
    </button>
  ) : (
    <div className="adm-cue-nav-row">
      <button className="adm-cue-nav-btn" onClick={handlePrevCue} disabled={prevIdx < 0}>
        <IconChevronLeft size={15} /> PREV
      </button>
      <button className="adm-cue-nav-btn adm-cue-nav-btn--next" onClick={handleNextCue} disabled={nextIdx < 0}>
        NEXT <IconChevronRight size={15} />
      </button>
    </div>
  );


  // Broadcast and Share live in the console on wide screens. On phones and
  // iPad portrait they open as bottom sheets from buttons in the dock, so
  // they're one tap away instead of at the bottom of the page.
  const broadcastModule = (
    <div className="adm-module adm-module--broadcast">
      <div className="adm-module-label">BROADCAST</div>
      <div className="adm-module-body">
        <textarea
          className="adm-broadcast-input"
          placeholder="Type a message to send to all viewers…"
          value={broadcastInput}
          onChange={e => setBroadcastInput(e.target.value)}
          rows={3}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendBroadcast(); } }}
        />
        <div className="adm-broadcast-actions">
          <button className="adm-broadcast-send" onClick={sendBroadcast} disabled={!broadcastInput.trim()}>
            {broadcastSent ? '✓ Sent' : <><IconMegaphone size={15} /> Send</>}
          </button>
          <button className="adm-broadcast-clear" onClick={clearBroadcast}>
            Clear
          </button>
        </div>
        <p className="adm-broadcast-hint">Expires 2 min after sending</p>
      </div>
    </div>
  );
  const shareModule = (
    <div className="adm-module adm-module--share">
      <div className="adm-module-label">SHARE</div>
      <div className="adm-module-body">
        <label className="adm-share-toggle-row">
          <span className="adm-share-toggle-label">
            {shareEnabled ? 'Live link is public' : 'Live link is off'}
          </span>
          <span
            className={`adm-share-toggle${shareEnabled ? ' adm-share-toggle--on' : ''}`}
            onClick={toggleShare}
            role="switch"
            aria-checked={shareEnabled}
            aria-label="Public live link"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleShare(); } }}
          >
            <span className="adm-share-toggle-knob" />
          </span>
        </label>
        {shareEnabled ? (
          <>
            <div className="adm-url-display">{shareUrl}</div>
            <button className="adm-copy-btn" onClick={copyUrl}>
              {urlCopied ? '✓ COPIED' : 'COPY LINK'}
            </button>
            <button
              className="adm-copy-btn adm-timer-btn"
              onClick={() => window.open(`#/timer/${projectId}`, '_blank')}
            >
              <IconTimer size={15} /> OPEN SPEAKER TIMER
            </button>
            <p className="adm-share-hint">Anyone with these links can view the live cue sheet or speaker timer.</p>
          </>
        ) : (
          <p className="adm-share-hint">Sharing is off. Anyone else who opens the live link or speaker timer sees a "this sheet is private" notice. You and your team can still open it while signed in.</p>
        )}
      </div>
    </div>
  );

  return (
    <div className="adm-shell">

      {/* ── Top bar ── */}
      <header className="adm-topbar">
        <div className="adm-topbar-left">
          <span className="adm-brand" {...clickable(() => navigate('/HomePage'), 'LiveCue home')}>
            <span className="adm-brand-live">LIVE</span><span className="adm-brand-cue">CUE</span>
          </span>
          <span className="adm-topbar-sep">|</span>
          <span className="adm-topbar-project">{project?.title || '—'}</span>
          {project?.date && (
            <span className="adm-topbar-date">
              {project.date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}
            </span>
          )}
        </div>

        <div className="adm-topbar-center">
          {isOnAir ? (
            <div className="adm-on-air">
              <span className="adm-on-air-dot" />
              ON AIR
            </div>
          ) : (
            <div className="adm-standby">STANDBY</div>
          )}
        </div>

        <div className="adm-topbar-right">
          <button className="adm-print-btn" onClick={() => window.print()} title="Print or save as PDF" aria-label="Print or save as PDF"><IconPrinter size={17} /></button>
          {globalDrift !== null && (
            <span className={`adm-drift-badge adm-drift--${globalDrift === 0 ? 'ok' : globalDrift > 0 ? 'late' : 'early'}`}>
              {globalDrift === 0 ? '✓ ON TIME' : globalDrift > 0 ? `▲ +${globalDrift}m` : `▼ ${Math.abs(globalDrift)}m`}
            </span>
          )}
          <span className="adm-topbar-clock">
            {now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true })}
          </span>
        </div>
      </header>

      <div className="adm-body">

        {/* ── Control console ── */}
        <aside className="adm-console">

          {/* SHOW TIMER */}
          <div className="adm-module adm-module--timer">
            <div className="adm-module-label">SHOW TIMER</div>
            <div className="adm-module-body">
              <div className={`adm-big-timer ${isOnAir ? 'adm-big-timer--running' : ''}`}>
                {fmtElapsed(showElapsedSecs)}
              </div>
              <div className="adm-cue-progress-label">
                {liveCue ? `${liveCue.cueNumber} of ${sorted.length} — ${liveCue.title}` : 'No cue live'}
              </div>
              {liveCue && (
                <div className="adm-progress-track">
                  <div className="adm-progress-fill" style={{ width: `${liveProgressPct}%` }} />
                </div>
              )}
            </div>
          </div>

          {/* CUE CONTROL */}
          <div className="adm-module adm-module--control">
            <div className="adm-module-label">CUE CONTROL</div>
            <div className="adm-module-body">
              {!stacked && cueControls}

              {canEdit && isOnAir && (
                <button className="adm-insert-now-btn" onClick={() => handleInsert(liveIdx)}>
                  <IconPlus size={15} /> INSERT CUE AFTER CURRENT
                </button>
              )}

              {liveCue && (
                <div className="adm-live-readout">
                  <div className="adm-readout-row">
                    <span className="adm-readout-key">NOW</span>
                    <span className="adm-readout-val">{liveCue.cueNumber}. {liveCue.title}</span>
                  </div>
                  {liveElapsedSecs != null && (
                    <div className="adm-readout-row">
                      <span className="adm-readout-key">ELAPSED</span>
                      <span className="adm-readout-val adm-mono">{fmtCountdown(liveElapsedSecs)}</span>
                    </div>
                  )}
                </div>
              )}

              {nextCue && nextCueSecs != null && (
                <div className="adm-next-cue-block">
                  <div className="adm-next-label">NEXT UP</div>
                  <div className="adm-next-title">{nextCue.cueNumber}. {nextCue.title}</div>
                  <div className={`adm-next-countdown ${nextCueSecs < 60 ? 'adm-next-countdown--urgent' : ''}`}>
                    {nextCueSecs > 0 ? `in ${fmtCountdown(nextCueSecs)}` : liveCue ? `now · +${fmtCountdown(Math.abs(nextCueSecs))} over` : `${fmtCountdown(Math.abs(nextCueSecs))} ago`}
                  </div>
                </div>
              )}
            </div>
          </div>

          {!stacked && broadcastModule}
          {!stacked && shareModule}

        </aside>

        {/* ── Cue runway ── */}
        <div className="adm-runway-wrap">

          {/* Runway label */}
          <div className="adm-runway-header">
            <span className="adm-runway-label">CUE RUNWAY</span>
            <span className="adm-runway-count">
              {sorted.length} CUES{activeCount < sorted.length ? ` · ${sorted.length - activeCount} SKIPPED` : ''}
            </span>
            {canEdit && (
              <>
                <span className="adm-runway-hint">Drag the grip to reorder · tap a title, length or field to edit</span>
                <button
                  className="adm-undo-btn"
                  onClick={undo}
                  disabled={undoStack.length === 0}
                  title={undoStack.length ? `Undo: ${undoStack[undoStack.length - 1].label} (⌘Z / Ctrl+Z)` : 'Nothing to undo'}
                >
                  <IconUndo size={14} /> Undo
                </button>
              </>
            )}
          </div>

          <LiveCueMini cue={liveCue} shown={liveOutOfView} remainingSecs={liveRemainingSecs} onJump={jumpToLive} />

          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[stacked ? lockToVerticalAxis : lockToHorizontalAxis]}
            onDragOver={handleDragOver}
            onDragEnd={handleDragEnd}
            onDragCancel={() => setDragPreview(null)}
          >
          <SortableContext items={sorted.filter((_, i) => isDraggable(i)).map(c => c.id)} strategy={stacked ? verticalListSortingStrategy : horizontalListSortingStrategy}>
          <div className="adm-runway" ref={scrollRef}>
            {sorted.map((cue, index) => {
              const variant = cardVariant(index);
              const drift = driftMinutes(sorted, index, now.getTime());
              const isPast = variant === 'past';
              const editable = canEdit && !isPast;
              const editing = (kind: InlineKind) => inline?.id === cue.id && inline.kind === kind;
              const inlineProps = (label: string) => ({
                value: inline?.value ?? '',
                onChange: (v: string) => setInline(i => (i ? { ...i, value: v } : i)),
                onSave: saveInline,
                onCancel: () => setInline(null),
                ariaLabel: label,
              });
              const startShown = dragPreview?.get(cue.id) ?? cue.startTime;
              const endShown = dragPreview?.has(cue.id)
                ? new Date(new Date(startShown).getTime() + durationMs(cue)).toISOString()
                : cue.endTime;
              return (
                <SortableCard
                  key={cue.id}
                  id={cue.id}
                  draggable={isDraggable(index)}
                  cardRef={cue.isLive ? liveCardRef : undefined}
                  className={`adm-card adm-card--${variant}${cue.skipped ? ' adm-card--skipped' : ''}`}
                >
                  {(handle) => (<>
                  {/* Status strip */}
                  <div className={`adm-card-strip adm-card-strip--${variant}`} />

                  {/* Card header */}
                  <div className="adm-card-head">
                    {handle && (
                      <button className="adm-card-grip" {...handle} title="Drag to reorder" aria-label={`Reorder cue ${cue.cueNumber}`}>
                        <IconGrip size={15} />
                      </button>
                    )}
                    <span className={`adm-num adm-num--${variant}`}>{cue.cueNumber}</span>
                    <div className="adm-card-title-wrap">
                      {editing('title') ? (
                        <InlineInput {...inlineProps(`Title of cue ${cue.cueNumber}`)} className="adm-inline-input--title" placeholder="Cue title" />
                      ) : editable ? (
                        <button className="adm-card-title adm-editable" onClick={() => startInline(cue, 'title')} title="Rename">
                          {cue.title || <span className="adm-f-empty">Untitled</span>}
                        </button>
                      ) : (
                        <span className="adm-card-title">{cue.title}</span>
                      )}
                      {variant === 'live' && <span className="adm-live-badge">● LIVE</span>}
                      {variant === 'next' && <span className="adm-next-badge">NEXT</span>}
                      {cue.skipped && <span className="adm-skipped-badge">SKIPPED</span>}
                    </div>
                    {drift !== null && (
                      <span className={`adm-drift-pill adm-drift--${drift === 0 ? 'ok' : drift > 0 ? 'late' : 'early'}`}>
                        {drift === 0 ? '✓' : drift > 0 ? `+${drift}m` : `${drift}m`}
                      </span>
                    )}
                    {canEdit && (
                      <button className="adm-card-edit-btn" onClick={() => openEditor(cue)} title="Edit cue" aria-label={`Edit cue ${cue.cueNumber}`}><IconEdit size={15} /></button>
                    )}
                  </div>

                  {/* Times */}
                  <div className={`adm-card-times${dragPreview?.has(cue.id) && startShown !== cue.startTime ? ' adm-card-times--preview' : ''}`}>
                    <span className="adm-mono adm-time-val">{fmtTime(startShown)}</span>
                    <span className="adm-time-sep">→</span>
                    <span className="adm-mono adm-time-val">{fmtTime(endShown)}</span>
                    {editing('duration') ? (
                      <InlineInput {...inlineProps(`Length of cue ${cue.cueNumber}`)} className="adm-inline-input--dur" placeholder="e.g. 1:30" />
                    ) : editable && !cue.skipped ? (
                      <button className="adm-dur adm-editable" onClick={() => startInline(cue, 'duration')} title="Change length (later cues move to match)">
                        {fmtDuration(cue.startTime, cue.endTime)}
                      </button>
                    ) : (
                      <span className="adm-dur">{fmtDuration(cue.startTime, cue.endTime)}</span>
                    )}
                  </div>

                  {/* Quick actions */}
                  {editable && (
                    <div className="adm-card-actions">
                      {!cue.skipped && (
                        <div className="adm-nudge" role="group" aria-label={`Change length of cue ${cue.cueNumber}`}>
                          <button className="adm-act-btn" onClick={() => handleNudge(index, -1)} title="1 minute shorter (later cues move earlier)"
                            disabled={durationMs(cue) <= 60000}>−1m</button>
                          <button className="adm-act-btn" onClick={() => handleNudge(index, 1)} title="1 minute longer (later cues move later)">+1m</button>
                        </div>
                      )}
                      {variant !== 'live' && (
                        <button className={`adm-act-btn${cue.skipped ? ' adm-act-btn--restore' : ''}`} onClick={() => handleSkip(index)}
                          title={cue.skipped ? 'Put this cue back in the show' : 'Skip this cue (later cues move up)'}>
                          <IconSkip size={13} /> {cue.skipped ? 'Restore' : 'Skip'}
                        </button>
                      )}
                      <button className="adm-act-btn adm-act-btn--add" onClick={() => handleInsert(index)} title="Insert a new cue right after this one" aria-label={`Insert a cue after cue ${cue.cueNumber}`}>
                        <IconPlus size={13} />
                      </button>
                    </div>
                  )}

                  {/* Live progress bar */}
                  {variant === 'live' && (
                    <div className="adm-card-progress">
                      <div className="adm-card-progress-fill" style={{ width: `${liveProgressPct}%` }} />
                    </div>
                  )}

                  {cue.actualStartTime && (
                    <div className="adm-actual-start">
                      actual {fmtTime(cue.actualStartTime)}
                    </div>
                  )}

                  {/* Fields */}
                  <div className="adm-card-fields">
                    {fields.map(f => {
                      const kind: InlineKind = `field:${f.id}`;
                      return (
                        <div key={f.id} className="adm-field-row">
                          <span className="adm-f-key">{f.label}</span>
                          {editing(kind) ? (
                            <InlineInput {...inlineProps(`${f.label} for cue ${cue.cueNumber}`)} placeholder="—" />
                          ) : editable ? (
                            <button className="adm-f-val adm-editable" onClick={() => startInline(cue, kind)} title={`Edit ${f.label}`}>
                              {cue.fieldValues[f.id] || <span className="adm-f-empty">—</span>}
                            </button>
                          ) : (
                            <span className="adm-f-val">{cue.fieldValues[f.id] || <span className="adm-f-empty">—</span>}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  </>)}
                </SortableCard>
              );
            })}

            {sorted.length === 0 && (
              <div className="adm-empty">NO CUES LOADED</div>
            )}
          </div>
          </SortableContext>
          </DndContext>

          {toast && (
            <div className={`adm-toast${toast.error ? ' adm-toast--error' : ''}`} role="status" aria-live="polite">
              <span>{toast.text}</span>
              {toast.undo && undoStack.length > 0 && (
                <button className="adm-toast-undo" onClick={() => { setToast(null); undo(); }}>Undo</button>
              )}
              <button className="adm-toast-close" onClick={() => setToast(null)} aria-label="Dismiss"><IconX size={14} /></button>
            </div>
          )}
        </div>
      </div>
      {stacked && (
        <div className="adm-dock">
          <button className="adm-dock-btn" onClick={() => setSheet('broadcast')} aria-label="Broadcast a message" title="Broadcast">
            <IconMegaphone size={18} />
          </button>
          <div className="adm-dock-controls">{cueControls}</div>
          <button className="adm-dock-btn" onClick={() => setSheet('share')} aria-label="Share link and speaker timer" title="Share">
            <IconBroadcast size={18} />
          </button>
        </div>
      )}
      {stacked && sheet && (
        <>
          <div className="adm-drawer-overlay" onClick={() => setSheet(null)} />
          <div className="adm-sheet" role="dialog" aria-label={sheet === 'broadcast' ? 'Broadcast' : 'Share'}>
            <button className="adm-drawer-close adm-sheet-close" onClick={() => setSheet(null)} aria-label="Close"><IconX size={18} /></button>
            {sheet === 'broadcast' ? broadcastModule : shareModule}
          </div>
        </>
      )}

      {/* ── Cue editor drawer ── */}
      {editingCue && (
        <>
          <div className="adm-drawer-overlay" onClick={() => setEditingCue(null)} />
          <div className="adm-drawer">
            <div className="adm-drawer-header">
              <div>
                <span className="adm-drawer-label">EDITING CUE {editingCue.cueNumber}</span>
                <h2 className="adm-drawer-title">{editingCue.title}</h2>
              </div>
              <button className="adm-drawer-close" onClick={() => setEditingCue(null)} aria-label="Close editor"><IconX size={18} /></button>
            </div>

            <div className="adm-drawer-body">

              {/* Title */}
              <div className="adm-editor-field">
                <label className="adm-editor-label" htmlFor="adm-edit-title">Title</label>
                <input
                  id="adm-edit-title"
                  className="adm-editor-input"
                  value={editForm.title}
                  onChange={e => setEditForm(f => ({ ...f, title: e.target.value }))}
                />
              </div>

              {/* Times */}
              <div className="adm-editor-row">
                <div className="adm-editor-field">
                  <label className="adm-editor-label" htmlFor="adm-edit-start">Start time</label>
                  <input
                    id="adm-edit-start"
                    className="adm-editor-input"
                    type="time"
                    value={editForm.startTime}
                    onChange={e => setEditForm(f => ({ ...f, startTime: e.target.value }))}
                  />
                </div>
                <div className="adm-editor-field">
                  <label className="adm-editor-label" htmlFor="adm-edit-end">End time</label>
                  <input
                    id="adm-edit-end"
                    className="adm-editor-input"
                    type="time"
                    value={editForm.endTime}
                    onChange={e => setEditForm(f => ({ ...f, endTime: e.target.value }))}
                  />
                </div>
              </div>

              {/* Custom fields */}
              <div className="adm-editor-section-label">Fields</div>
              {fields.map(f => (
                <div key={f.id} className="adm-editor-field">
                  <label className="adm-editor-label">{f.label}</label>
                  <input
                    className="adm-editor-input"
                    value={editForm.fieldValues[f.id] || ''}
                    onChange={e => setEditForm(prev => ({
                      ...prev,
                      fieldValues: { ...prev.fieldValues, [f.id]: e.target.value },
                    }))}
                    placeholder="—"
                  />
                </div>
              ))}
            </div>

            <div className="adm-drawer-footer">
              <button className="adm-drawer-cancel" onClick={() => setEditingCue(null)}>Cancel</button>
              <button className="adm-drawer-save" onClick={saveEdit}>Save changes</button>
            </div>
          </div>
        </>
      )}

      {/* Print / PDF (hidden on screen; shown by the print stylesheet) */}
      {project && (
        <PrintableCueSheet
          title={project.title}
          date={project.date instanceof Date ? project.date : new Date(project.date)}
          cues={cues}
          fields={fields}
        />
      )}
    </div>
  );
}

export default AdminPage;
