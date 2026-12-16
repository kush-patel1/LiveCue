import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { usePageTitle } from "../../Hooks/usePageTitle";
import { TimerDisplay } from "../../Components/TimerDisplay/TimerDisplay";
import { Cue } from "../../Interfaces/Cue/Cue";
import { db, collection, query, where, onSnapshot } from "../../Backend/firebase";
import { useSharedProject } from "../../Hooks/useSharedProject";

/** Public full-screen speaker/stage countdown for a shared project. */
function TimerView() {
  const { projectId } = useParams<{ projectId: string }>();
  const [cues, setCues] = useState<Cue[]>([]);
  const [title, setTitle] = useState("");
  const [broadcast, setBroadcast] = useState<{ message: string; at: number } | null>(null);
  usePageTitle(title ? `${title} – Timer` : "Timer");

  // Closes when the owner turns the live link off (see useSharedProject).
  const { data: projectData, access } = useSharedProject(projectId);
  const canView = access === "ok";

  useEffect(() => {
    if (!projectData) { setTitle(""); setBroadcast(null); return; }
    {
      const data = projectData;
      setTitle(data.title || "");
      if (data.broadcastMessage && data.broadcastAt) {
        setBroadcast({ message: data.broadcastMessage, at: new Date(data.broadcastAt).getTime() });
      } else {
        setBroadcast(null);
      }
    }
  }, [projectData]);

  useEffect(() => {
    if (!projectId || !canView) { setCues([]); return; }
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
    }, () => setCues([]));
  }, [projectId, canView]);

  if (access === "off" || access === "missing") {
    return (
      <div className="td-root td-state--idle">
        <div className="td-main">
          <div className="td-cue-label">
            {access === "off" ? "This live link is turned off" : "Timer not found"}
          </div>
        </div>
      </div>
    );
  }

  return <TimerDisplay projectTitle={title} cues={cues} broadcast={broadcast} />;
}

export default TimerView;
