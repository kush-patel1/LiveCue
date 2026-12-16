import { useEffect, useState } from "react";
import { DocumentData } from "firebase/firestore";
import { db, doc, onSnapshot } from "../Backend/firebase";
import { useAuthUid } from "./useAuthUid";
import { usePlan } from "./usePlan";

export type LiveAccess = "loading" | "ok" | "off" | "missing";

/**
 * Live listener on a project for the public views (live cue sheet, speaker
 * timer), with the "Live link is public" switch enforced.
 *
 * - The security rules already refuse a private project to anyone outside the
 *   owner's team. When the owner turns sharing off while someone is watching,
 *   the project doc changes, their listener is refused, and access drops to
 *   "off" at once. Callers must only listen to cues while access is "ok", so
 *   an open page stops updating too (a cue listener alone is not re-checked
 *   when the project changes).
 * - The page checks the switch itself as well, so the link is closed even if
 *   the deployed rules are behind.
 */
export function useSharedProject(projectId: string | undefined) {
  const uid = useAuthUid();
  const { teamId, loading: planLoading } = usePlan(uid);
  const [data, setData] = useState<DocumentData | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "denied" | "missing">("loading");

  useEffect(() => {
    if (!projectId) { setState("missing"); return; }
    setState("loading");
    return onSnapshot(
      doc(db, "projects", projectId),
      (snap) => {
        if (!snap.exists()) { setData(null); setState("missing"); return; }
        setData(snap.data());
        setState("ok");
      },
      (err) => {
        setData(null);
        setState((err as { code?: string }).code === "permission-denied" ? "denied" : "missing");
      },
    );
    // Re-subscribe when the viewer signs in or out: the rules answer differently.
  }, [projectId, uid]);

  let access: LiveAccess;
  if (state === "loading") access = "loading";
  else if (state === "missing") access = "missing";
  else if (state === "denied") access = "off";
  else if (data?.shareEnabled !== false) access = "ok";
  else if (uid && data?.owner === uid) access = "ok";
  else if (uid && data?.teamId) {
    access = planLoading ? "loading" : data.teamId === teamId ? "ok" : "off";
  } else access = "off";

  return { data: access === "ok" ? data : null, access };
}
