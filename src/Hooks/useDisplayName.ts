import { useEffect, useState } from "react";
import { onAuthStateChanged, updateProfile, User as FirebaseUser } from "firebase/auth";
import { getDoc, updateDoc } from "firebase/firestore";
import { auth, db, doc } from "../Backend/firebase";

// The signed-in user's display name, shared by every screen that shows it.
//
// Firebase Auth's displayName is not reactive: updateProfile() changes it, but
// nothing re-renders until something else does. And accounts created before
// sign-up set it have none at all. This keeps one shared copy in memory that
// every mounted hook re-renders from, and fills a missing name from the first
// and last name the person gave at sign-up (their Firestore user doc).

type Listener = (name: string) => void;
const listeners = new Set<Listener>();
let current: { uid: string; name: string } | null = null;
let backfilling: string | null = null;

function publish(uid: string, name: string) {
  current = { uid, name };
  listeners.forEach((l) => l(name));
}

function joinName(first?: string, last?: string): string {
  return [first, last].map((s) => (s ?? "").trim()).filter(Boolean).join(" ");
}

async function backfillFromProfile(user: FirebaseUser) {
  if (backfilling === user.uid) return;
  backfilling = user.uid;
  try {
    const snap = await getDoc(doc(db, "users", user.uid));
    const name = joinName(snap.data()?.firstName, snap.data()?.lastName);
    if (!name || auth.currentUser?.uid !== user.uid) return;
    publish(user.uid, name);
    // Save it on the Auth profile too, so the next load has it at once.
    updateProfile(user, { displayName: name }).catch(() => {});
  } catch {
    /* no profile doc: leave the name empty */
  } finally {
    backfilling = null;
  }
}

function resolve(user: FirebaseUser | null): string {
  if (!user) return "";
  if (current?.uid === user.uid && current.name) return current.name;
  const name = (user.displayName ?? "").trim();
  if (name) {
    current = { uid: user.uid, name };
    return name;
  }
  void backfillFromProfile(user);
  return "";
}

export function useDisplayName(): string {
  const [name, setName] = useState(() => resolve(auth.currentUser));

  useEffect(() => {
    const onChange: Listener = (n) => setName(n);
    listeners.add(onChange);
    const unsub = onAuthStateChanged(auth, (u) => setName(resolve(u)));
    return () => { listeners.delete(onChange); unsub(); };
  }, []);

  return name;
}

/**
 * Saves a new display name. Every screen showing the name updates at once;
 * the Auth profile and the user doc are written in the background of that.
 */
export async function saveDisplayName(firstName: string, lastName: string): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error("Not signed in");
  const name = joinName(firstName, lastName);
  const previous = current?.uid === user.uid ? current.name : (user.displayName ?? "");
  publish(user.uid, name);
  // Keep the sign-up profile in step. Best effort: the Auth profile is the
  // name the app shows, so a missing user doc must not fail the save.
  updateDoc(doc(db, "users", user.uid), {
    firstName: firstName.trim(),
    lastName: lastName.trim(),
  }).catch(() => {});
  try {
    await updateProfile(user, { displayName: name });
  } catch (e) {
    publish(user.uid, previous);
    throw e;
  }
}

/** First word / rest split used by the name fields in Settings. */
export function splitDisplayName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return { firstName: parts[0] ?? "", lastName: parts.slice(1).join(" ") };
}
