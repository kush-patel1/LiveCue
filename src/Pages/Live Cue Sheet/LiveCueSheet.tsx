import { useCallback, useEffect, useRef, useState } from "react";
import { useMediaQuery } from "../../Hooks/useMediaQuery";
import { IconMegaphone, IconX, IconSettings } from "../../Components/Icons/Icons";
import { usePageTitle } from "../../Hooks/usePageTitle";
import { LoadingScreen } from "../../Components/LoadingScreen/LoadingScreen";
import { useNavigate, useParams } from "react-router-dom";
import "./LiveCueSheet.css";
import logo from '../../Assets/Logo/LIVECUE-Logo.png';
import { Project } from "../../Interfaces/Project/Project";
import { Cue } from "../../Interfaces/Cue/Cue";
import { CustomField, DEFAULT_FIELDS } from "../../Interfaces/CustomField/CustomField";
import { db, collection, query, where, onSnapshot, doc, auth } from "../../Backend/firebase";
import { projectCalendarDate } from "../../utils/projectDate";
import { LiveCueMini, useOutOfView } from "../../Components/LiveCueMini/LiveCueMini";
import { useAuthReady, isPermissionDenied } from "../../Hooks/useAuthReady";
import { PrivateSheet } from "../../Components/PrivateSheet/PrivateSheet";
import { clickable } from '../../utils/clickable';

interface LiveCueSheetProps {
  projects: Project[];
}

// Returns seconds-since-midnight for a given ISO string, ignoring the date portion
function timeOfDaySecs(iso: string): number {
  const d = new Date(iso);
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

// Difference in seconds between two ISO times using only their time-of-day (a - b)
function todDiffSecs(aIso: string, bIso: string): number {
  return timeOfDaySecs(aIso) - timeOfDaySecs(bIso);
}

function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
}

function fmtDuration(startIso: string, endIso: string) {
  const mins = Math.round(todDiffSecs(endIso, startIso) / 60);
  if (mins <= 0) return '—';
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function fmtCountdown(secs: number): string {
  const absSecs = Math.floor(Math.abs(secs));
  const h = Math.floor(absSecs / 3600);
  const m = Math.floor((absSecs % 3600) / 60);
  const s = absSecs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// Seconds since midnight for the live clock
function nowSecs(now: Date): number {
  return now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
}

const BROADCAST_EXPIRY_MS = 2 * 60 * 1000; // 2 minutes

function LiveCueSheet({ projects }: LiveCueSheetProps) {
  const navigate = useNavigate();
  const { projectId } = useParams<{ projectId: string }>();
  const [cues, setCues] = useState<Cue[]>([]);
  const [project, setProject] = useState<{ title: string; date: Date; fields: CustomField[]; shareEnabled: boolean } | null>(null);
  // Access: wait for auth to restore before subscribing, and show the private
  // state (dropping any data already on screen) when the rules refuse us —
  // e.g. the owner turns the live link off while this page is open.
  const { ready: authReady, uid } = useAuthReady();
  const [denied, setDenied] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  // Keep the private screen up while rechecking; a successful project read clears it.
  const retry = useCallback(() => setRetryKey(k => k + 1), []);
  const onDenied = useCallback((err: unknown) => {
    setLoading(false);
    if (!isPermissionDenied(err)) return;
    setDenied(true);
    setCues([]);
    setProject(null);
    setBroadcast(null);
  }, []);
  usePageTitle(project ? `${project.title} – Live` : "Live Cue Sheet");
  const [broadcast, setBroadcast] = useState<{ message: string; at: number } | null>(null);
  const [now, setNow] = useState(new Date());
  const [loading, setLoading] = useState(true);
  const [showFieldPanel, setShowFieldPanel] = useState(false);
  const liveCardRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const storageKey = `livecue_hidden_fields_${projectId}`;
  const [hiddenFields, setHiddenFields] = useState<Set<string>>(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      return saved ? new Set(JSON.parse(saved)) : new Set();
    } catch { return new Set(); }
  });

  const toggleField = (id: string) => {
    setHiddenFields(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      localStorage.setItem(storageKey, JSON.stringify([...next]));
      return next;
    });
  };

  // Real-time project listener — picks up broadcast messages instantly
  useEffect(() => {
    if (!projectId || !authReady) return;
    return onSnapshot(doc(db, 'projects', projectId), snap => {
      if (!snap.exists()) return;
      setDenied(false);
      const data = snap.data();
      // Project metadata
      const fromProps = projects.find(p => p.firebaseID === projectId);
      setProject({
        title: data.title,
        date: projectCalendarDate(data.date?.toDate ? data.date.toDate() : (fromProps?.date ?? new Date())),
        fields: data.fields?.length ? data.fields : DEFAULT_FIELDS,
        shareEnabled: data.shareEnabled !== false,
      });
      // Broadcast
      if (data.broadcastMessage && data.broadcastAt) {
        setBroadcast({ message: data.broadcastMessage, at: new Date(data.broadcastAt).getTime() });
      } else {
        setBroadcast(null);
      }
    }, onDenied);
  }, [projectId, projects, authReady, uid, retryKey, onDenied]);

  // Real-time cues
  useEffect(() => {
    // While denied, stay unsubscribed; the project listener's recheck decides
    // when access is back.
    if (!projectId || !authReady || denied) return;
    const q = query(collection(db, 'cues'), where('projectRef', '==', projectId));
    return onSnapshot(q, snap => {
      setLoading(false);
      const updated: Cue[] = snap.docs.map(d => {
        const data = d.data();
        return {
          id: d.id,
          cueNumber: data.cueNumber,
          title: data.title || '',
          startTime: data.startTime?.toDate ? data.startTime.toDate().toISOString() : (data.startTime || new Date().toISOString()),
          endTime: data.endTime?.toDate ? data.endTime.toDate().toISOString() : (data.endTime || new Date().toISOString()),
          projectRef: data.projectRef,
          isLive: data.isLive ?? false,
          fieldValues: (() => {
            const fv: Record<string, string> = data.fieldValues || {};
            // legacy: some cues stored fields as top-level Firestore keys
            if (!data.fieldValues) {
              ['presenter','location','avMedia','audioSource','sideScreens','centerScreen','lighting','ambientLights','notes']
                .forEach(k => { if (data[k]) fv[k] = data[k]; });
            }
            return fv;
          })(),
          actualStartTime: data.actualStartTime,
          skipped: !!data.skipped,
        };
      });
      setCues(updated);
    }, onDenied);
  }, [projectId, authReady, uid, denied, onDenied]);

  // Live clock
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  const liveCueId = cues.find(c => c.isLive)?.id;
  const liveOutOfView = useOutOfView(liveCardRef, `${liveCueId}-${loading}`);
  // Phones get a vertical list of cards (matches LiveCueSheet.css).
  const stacked = useMediaQuery('(max-width: 640px)');
  const jumpToLive = () => liveCardRef.current?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: stacked ? 'center' : 'nearest' });

  // Auto-scroll live card into center view when the show moves on (not on
  // every edit, so a viewer who scrolled ahead isn't pulled back)
  useEffect(() => {
    if (liveCardRef.current && scrollRef.current) {
      const card = liveCardRef.current;
      const container = scrollRef.current;
      if (stacked) {
        const offset = card.getBoundingClientRect().top - container.getBoundingClientRect().top;
        container.scrollTo({ top: container.scrollTop + offset - (container.clientHeight - card.offsetHeight) / 2, behavior: 'smooth' });
        return;
      }
      const cardCenter = card.offsetLeft + card.offsetWidth / 2;
      const containerCenter = container.offsetWidth / 2;
      container.scrollTo({ left: cardCenter - containerCenter, behavior: 'smooth' });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveCueId, loading]);

  const sorted = [...cues].sort((a, b) => a.cueNumber - b.cueNumber);
  const liveIndex = sorted.findIndex(c => c.isLive);
  const liveCue = liveIndex >= 0 ? sorted[liveIndex] : null;
  const ns = nowSecs(now);
  // Cues skipped from the admin page won't run, so they're never "next".
  const nextCue = liveIndex >= 0
    ? sorted.slice(liveIndex + 1).find(c => !c.skipped)
    : sorted.find(c => !c.skipped && timeOfDaySecs(c.startTime) > ns);
  const nextIndex = nextCue ? sorted.indexOf(nextCue) : -1;

  // Time in the live cue since it actually went live, and what's left of its
  // planned length: the same countdown the stage monitor shows. "Up next"
  // counts down with it.
  const liveElapsedSecs = liveCue?.actualStartTime
    ? Math.max(0, (now.getTime() - new Date(liveCue.actualStartTime).getTime()) / 1000)
    : 0;
  const liveRemainingSecs = liveCue
    ? Math.max(0, timeOfDaySecs(liveCue.endTime) - timeOfDaySecs(liveCue.startTime)) - liveElapsedSecs
    : null;

  if (denied) return <PrivateSheet onRetry={retry} />;
  if (loading) return <LoadingScreen />;

  const fields = project?.fields || DEFAULT_FIELDS;
  const visibleFields = fields.filter(f => !hiddenFields.has(f.id));

  function cardVariant(index: number): 'past' | 'live' | 'next' | 'future' {
    if (liveIndex < 0) return index === nextIndex ? 'next' : 'future';
    const diff = index - liveIndex;
    if (diff < 0) return 'past';
    if (diff === 0) return 'live';
    if (index === nextIndex) return 'next';
    return 'future';
  }

  return (
    <div className="lcs-shell">

      {/* ── Header ── */}
      <header className="lcs-header">
        <img
          className="lcs-logo"
          src={logo}
          alt="LiveCue"
          {...clickable(() => navigate(auth.currentUser ? '/HomePage' : '/login'), 'LiveCue home')}
        />
        <div className="lcs-header-center">
          <h1 className="lcs-project-title">{project?.title || '—'}</h1>
          {project?.date && (
            <span className="lcs-project-date">
              {project.date.toLocaleDateString([], {
                weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
              })}
            </span>
          )}
        </div>
        <div className="lcs-clock">
          {now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true })}
        </div>
      </header>

      {/* Owner/team viewing a sheet whose live link is off */}
      {project && !project.shareEnabled && (
        <div className="lcs-private-note" role="status">
          Live link is off. Only you and your team can see this sheet; anyone else with the link sees a "private" notice.
        </div>
      )}

      {/* ── Status bar ── */}
      {liveCue ? (
        <div className="lcs-status-bar lcs-status--live">
          <span className="lcs-live-dot" />
          <span className="lcs-status-tag">Live</span>
          <span className="lcs-status-title">{liveCue.cueNumber} — {liveCue.title}</span>
          <span className="lcs-status-sep">·</span>
          <span className="lcs-status-meta">
            {fmtCountdown(liveElapsedSecs)} elapsed
          </span>
          {nextCue && (
            <>
              <span className="lcs-status-sep">·</span>
              <span className="lcs-status-meta">
                Up next: <strong>{nextCue.title}</strong>
                {' '}{liveRemainingSecs != null && liveRemainingSecs < 0
                  ? <span className="lcs-status-over">now · +{fmtCountdown(-liveRemainingSecs)} over</span>
                  : <>in {fmtCountdown(Math.max(0, liveRemainingSecs ?? 0))}</>}
              </span>
            </>
          )}
        </div>
      ) : nextCue ? (
        <div className="lcs-status-bar lcs-status--waiting">
          <span className="lcs-status-tag">Up next</span>
          <span className="lcs-status-title">{nextCue.title}</span>
          <span className="lcs-status-sep">·</span>
          <span className="lcs-status-meta">
            starts in {fmtCountdown(Math.max(0, timeOfDaySecs(nextCue.startTime) - ns))}
          </span>
        </div>
      ) : null}

      {/* ── Broadcast banner ── */}
      {(() => {
        if (!broadcast) return null;
        const elapsed = now.getTime() - broadcast.at;
        if (elapsed >= BROADCAST_EXPIRY_MS) return null;
        const remaining = BROADCAST_EXPIRY_MS - elapsed;
        const pct = (remaining / BROADCAST_EXPIRY_MS) * 100;
        const mins = Math.floor(remaining / 60000);
        const secs = Math.floor((remaining % 60000) / 1000);
        const countdown = `${mins}:${String(secs).padStart(2, '0')}`;
        return (
          <div className="lcs-broadcast">
            <div className="lcs-broadcast-progress" style={{ width: `${pct}%` }} />
            <span className="lcs-broadcast-icon"><IconMegaphone size={16} /></span>
            <span className="lcs-broadcast-msg">{broadcast.message}</span>
            <span className="lcs-broadcast-timer">{countdown}</span>
          </div>
        );
      })()}

      <LiveCueMini cue={liveCue} shown={liveOutOfView} remainingSecs={liveRemainingSecs} onJump={jumpToLive} className="lcs-mini" />

      {/* ── Horizontal scroll track ── */}
      <div className="lcs-scroll-track" ref={scrollRef} tabIndex={0} role="region" aria-label={`Cue sheet — scroll ${stacked ? 'down' : 'horizontally'} to view cues`}>
        {sorted.map((cue, index) => {
          const variant = cardVariant(index);
          return (
            <div
              key={cue.id}
              ref={cue.isLive ? liveCardRef : undefined}
              className={`lcs-card lcs-card--${variant}${cue.skipped ? ' lcs-card--skipped' : ''}`}
            >
              {/* Card header */}
              <div className="lcs-card-head">
                <span className={`lcs-num ${variant === 'live' ? 'lcs-num--live' : 'lcs-num--dim'}`}>
                  {cue.cueNumber}
                </span>
                <span className="lcs-card-title">{cue.title}</span>
                {cue.skipped && <span className="lcs-skipped-badge">Skipped</span>}
              </div>

              {/* Times row */}
              <div className="lcs-card-times">
                <span className="lcs-time-val">{fmtTime(cue.startTime)}</span>
                <span className="lcs-time-arrow">→</span>
                <span className="lcs-time-val">{fmtTime(cue.endTime)}</span>
                <span className="lcs-dur-badge">{fmtDuration(cue.startTime, cue.endTime)}</span>
              </div>

              {/* Fields */}
              <div className="lcs-card-fields">
                {visibleFields.map(f => (
                  <div key={f.id} className="lcs-field-row">
                    <span className="lcs-f-label">{f.label}</span>
                    <span className="lcs-f-val">{cue.fieldValues[f.id] || '—'}</span>
                  </div>
                ))}
                {visibleFields.length === 0 && (
                  <div className="lcs-field-row">
                    <span className="lcs-f-val" style={{ color: 'var(--text-faint)', fontStyle: 'italic' }}>All fields hidden</span>
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {sorted.length === 0 && (
          <div className="lcs-empty">No cues yet</div>
        )}
      </div>

      {/* ── Field visibility FAB ── */}
      <button className="lcs-fab" aria-expanded={showFieldPanel} onClick={() => setShowFieldPanel(p => !p)}>
        {showFieldPanel ? <><IconX size={15} /> Close</> : <><IconSettings size={15} /> Fields</>}
      </button>

      {/* ── Field panel ── */}
      {showFieldPanel && (
        <div className="lcs-field-panel">
          <p className="lcs-panel-title">Visible Fields</p>
          {fields.map(f => (
            <label key={f.id} className="lcs-toggle-row">
              <span className="lcs-toggle-label">{f.label}</span>
              <div
                className={`lcs-toggle${hiddenFields.has(f.id) ? '' : ' lcs-toggle--on'}`}
                role="switch"
                aria-checked={!hiddenFields.has(f.id)}
                aria-label={`Show ${f.label}`}
                tabIndex={0}
                onClick={() => toggleField(f.id)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleField(f.id); } }}
              >
                <div className="lcs-toggle-knob" />
              </div>
            </label>
          ))}
          <p className="lcs-panel-hint">Saved to this device</p>
        </div>
      )}
    </div>
  );
}

export default LiveCueSheet;
