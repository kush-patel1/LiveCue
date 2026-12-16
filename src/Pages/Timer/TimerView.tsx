import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { usePageTitle } from "../../Hooks/usePageTitle";
import { TimerDisplay } from "../../Components/TimerDisplay/TimerDisplay";
import { Cue } from "../../Interfaces/Cue/Cue";
import { db, collection, query, where, onSnapshot, doc } from "../../Backend/firebase";
import { useAuthReady, isPermissionDenied } from "../../Hooks/useAuthReady";
import { PrivateSheet } from "../../Components/PrivateSheet/PrivateSheet";

/** Public full-screen speaker/stage countdown for a shared project. */
function TimerView() {
  const { projectId } = useParams<{ projectId: string }>();
  const [cues, setCues] = useState<Cue[]>([]);
  const [title, setTitle] = useState("");
  const [broadcast, setBroadcast] = useState<{ message: string; at: number } | null>(null);
  usePageTitle(title ? `${title} – Timer` : "Timer");
  // Same access handling as the live cue sheet: wait for auth, and blank the
  // timer with a "private" notice if the owner turns the live link off.
  const { ready: authReady, uid } = useAuthReady();
  const [denied, setDenied] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const retry = useCallback(() => setRetryKey((k) => k + 1), []);
  const onDenied = useCallback((err: unknown) => {
    if (!isPermissionDenied(err)) return;
    setDenied(true);
    setCues([]);
    setTitle("");
    setBroadcast(null);
  }, []);

  useEffect(() => {
    if (!projectId || !authReady) return;
    return onSnapshot(doc(db, "projects", projectId), (snap) => {
      if (!snap.exists()) return;
      setDenied(false);
      const data = snap.data();
      setTitle(data.title || "");
      if (data.broadcastMessage && data.broadcastAt) {
        setBroadcast({ message: data.broadcastMessage, at: new Date(data.broadcastAt).getTime() });
      } else {
        setBroadcast(null);
      }
    }, onDenied);
  }, [projectId, authReady, uid, retryKey, onDenied]);

  useEffect(() => {
    if (!projectId || !authReady || denied) return;
    const q = query(collection(db, "cues"), where("projectRef", "==", projectId));
    return onSnapshot(q, (snap) => {
      setCues(snap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          cueNumber: data.cueNumber,
          title: data.title || "",
          startTime: data.startTime?.toDate ? data.startTime.toDate().toISOString() : (data.startTime || new Date().toISOString()),
          endTime: data.endTime?.toDate ? data.endTime.toDate().toISOString() : (data.endTime || new Date().toISOString()),
          projectRef: data.projectRef,
          isLive: data.isLive ?? false,
          fieldValues: data.fieldValues || {},
          actualStartTime: data.actualStartTime,
          skipped: !!data.skipped,
        };
      }));
    }, onDenied);
  }, [projectId, authReady, uid, denied, onDenied]);

  if (denied) return <PrivateSheet onRetry={retry} />;
  return <TimerDisplay projectTitle={title} cues={cues} broadcast={broadcast} />;
}

export default TimerView;
