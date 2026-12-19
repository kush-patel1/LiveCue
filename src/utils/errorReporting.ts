import { addDoc, collection } from "firebase/firestore";
import { auth, db } from "../Backend/firebase";

// Sends uncaught errors to the `clientErrors` collection so they reach you (a
// daily email digest, see functions/src/notifications.ts) instead of dying in
// people's browser consoles. Capped and de-duplicated per page load so a
// looping error can't flood the database. Never throws.

const MAX_REPORTS_PER_PAGE = 5;
const seen = new Set<string>();
let sent = 0;

type Kind = "render" | "error" | "unhandledrejection";

export function reportError(err: unknown, kind: Kind = "error"): void {
  try {
    if (process.env.NODE_ENV !== "production") return;
    const e = err instanceof Error ? err : new Error(typeof err === "string" ? err : safeString(err));
    const message = (e.message || "Unknown error").slice(0, 500);
    if (seen.has(message) || sent >= MAX_REPORTS_PER_PAGE) return;
    seen.add(message);
    sent++;
    // Drop query strings so nothing typed into a URL ends up in a report.
    const url = (window.location.origin + window.location.pathname + window.location.hash.split("?")[0]).slice(0, 500);
    addDoc(collection(db, "clientErrors"), {
      message,
      stack: (e.stack || "").slice(0, 4000),
      url,
      userAgent: navigator.userAgent.slice(0, 300),
      uid: auth.currentUser?.uid ?? null,
      at: new Date().toISOString(),
      kind,
    }).catch(() => {});
  } catch {
    // reporting must never break the app
  }
}

function safeString(v: unknown): string {
  try { return JSON.stringify(v)?.slice(0, 500) ?? String(v); } catch { return String(v); }
}

let installed = false;

/** Call once at startup: reports errors and rejected promises nobody handled. */
export function installGlobalErrorReporting(): void {
  if (installed) return;
  installed = true;
  window.addEventListener("error", (ev) => {
    // Ignore failed <img>/<script> loads (no error object) and cross-origin "Script error."
    if (!ev.error || ev.message === "Script error.") return;
    reportError(ev.error, "error");
  });
  window.addEventListener("unhandledrejection", (ev) => reportError(ev.reason, "unhandledrejection"));
}
