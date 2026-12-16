import { useEffect, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "../Backend/firebase";

/**
 * The signed-in user's uid, straight from Firebase Auth.
 *
 * Firebase keeps people signed in across tabs and restarts, but the app's
 * CURRENT_USER copy lives in sessionStorage, which a new tab doesn't have.
 * Reading the uid from there made a signed-in Pro user look signed out (and so
 * "free") in any tab other than the one they logged in from.
 */
export function useAuthUid(): string | null {
  const [uid, setUid] = useState<string | null>(auth.currentUser?.uid ?? null);
  useEffect(() => onAuthStateChanged(auth, (u) => setUid(u?.uid ?? null)), []);
  return uid;
}
