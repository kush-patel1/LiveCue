import { useEffect, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "../Backend/firebase";

/**
 * Waits for Firebase Auth to restore the session before reporting who is
 * signed in. Pages that read access-controlled data (the live cue sheet and
 * speaker timer) must not subscribe until `ready` is true; otherwise an owner
 * opening a private sheet would hit the rules as a signed-out visitor first and
 * see the "private" screen by mistake.
 */
export function useAuthReady(): { ready: boolean; uid: string | null } {
  const [state, setState] = useState<{ ready: boolean; uid: string | null }>({
    ready: false,
    uid: auth.currentUser?.uid ?? null,
  });
  useEffect(
    () => onAuthStateChanged(auth, (u) => setState({ ready: true, uid: u?.uid ?? null })),
    []
  );
  return state;
}

/** True when a Firestore listener was refused by the security rules. */
export function isPermissionDenied(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "permission-denied";
}
