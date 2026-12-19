import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { getConsent, setConsent, startAnalytics } from "../../utils/analytics";
import "./CookieBanner.css";

const REOPEN_EVENT = "lc-open-cookie-preferences";

/** Shows the banner again so the visitor can change their choice. */
export function openCookiePreferences(): void {
  window.dispatchEvent(new Event(REOPEN_EVENT));
}

/**
 * Asks once whether we may use analytics cookies. Sign-in and preferences use
 * only essential storage, which needs no consent, so the app works either way.
 */
export function CookieBanner() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(() => getConsent() === null);

  useEffect(() => { void startAnalytics(); }, []);
  useEffect(() => {
    const reopen = () => setOpen(true);
    window.addEventListener(REOPEN_EVENT, reopen);
    return () => window.removeEventListener(REOPEN_EVENT, reopen);
  }, []);

  // Never cover a live cue sheet or speaker timer: crews and stage screens
  // open these mid-show. They are asked on their next normal page.
  const showScreen = /^\/(LiveCueSheet|timer|demo\/live|demo\/timer)(\/|$)/.test(pathname);
  if (!open || showScreen) return null;
  const choose = (c: "granted" | "denied") => { setConsent(c); setOpen(false); };

  return (
    <div className="cookie-banner" role="region" aria-label="Cookie preferences">
      <p className="cookie-banner-text">
        We use cookies to keep you signed in. With your OK, we also use Google Analytics to see how LiveCue is used.{" "}
        <button type="button" className="cookie-banner-link" onClick={() => navigate("/privacy")}>
          Privacy Policy
        </button>
      </p>
      <div className="cookie-banner-actions">
        <button type="button" className="cookie-banner-btn" onClick={() => choose("denied")}>Decline</button>
        <button type="button" className="cookie-banner-btn cookie-banner-btn--primary" onClick={() => choose("granted")}>Accept</button>
      </div>
    </div>
  );
}
