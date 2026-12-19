import { getAnalytics, isSupported, logEvent, Analytics } from "firebase/analytics";
import { app } from "../Backend/firebase";

// Google Analytics (via Firebase), only with the visitor's consent.
//
// Nothing loads and no analytics cookies are set until the visitor clicks
// "Accept" on the cookie banner. The choice is kept in localStorage. Events
// sent before consent are dropped, not queued.
//
// Events we send (see Firebase console -> Analytics -> Events):
//   sign_up, login, project_created, show_went_live, begin_checkout, purchase

export type Consent = "granted" | "denied";
const KEY = "lc_analytics_consent";

let analytics: Analytics | null = null;
let starting: Promise<void> | null = null;

export function getConsent(): Consent | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === "granted" || v === "denied" ? v : null;
  } catch {
    return null;
  }
}

export function setConsent(c: Consent): void {
  try { localStorage.setItem(KEY, c); } catch { /* private mode: ask again next visit */ }
  if (c === "granted") void startAnalytics();
  window.dispatchEvent(new Event("lc-consent-changed"));
}

/** Starts Analytics if the visitor has already said yes. Safe to call often. */
export function startAnalytics(): Promise<void> {
  if (getConsent() !== "granted" || process.env.NODE_ENV === "test") return Promise.resolve();
  if (!starting) {
    starting = isSupported()
      .then((ok) => { if (ok) analytics = getAnalytics(app); })
      .catch(() => {});
  }
  return starting;
}

type EventName = "sign_up" | "login" | "project_created" | "show_went_live" | "begin_checkout" | "purchase";

/** Records an event if Analytics is running. Never throws. */
export function track(name: EventName, params?: Record<string, string | number | boolean>): void {
  if (getConsent() !== "granted") return;
  startAnalytics().then(() => {
    try { if (analytics) logEvent(analytics, name as string, params); } catch { /* ignore */ }
  });
}
