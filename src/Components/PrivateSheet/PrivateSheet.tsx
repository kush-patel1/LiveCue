import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { auth } from "../../Backend/firebase";
import { usePageTitle } from "../../Hooks/usePageTitle";
import "./PrivateSheet.css";

interface PrivateSheetProps {
  /** Called periodically (and from the button) to check whether sharing was turned back on. */
  onRetry: () => void;
}

const RETRY_MS = 30_000;

/**
 * Shown on the public live cue sheet / speaker timer when the owner has turned
 * the live link off and the visitor is not the owner or on their team. Rechecks
 * every 30s so a screen left open comes back by itself when sharing is re-enabled.
 */
export function PrivateSheet({ onRetry }: PrivateSheetProps) {
  usePageTitle("Private sheet");
  const navigate = useNavigate();
  const signedIn = !!auth.currentUser;

  useEffect(() => {
    const id = setInterval(onRetry, RETRY_MS);
    return () => clearInterval(id);
  }, [onRetry]);

  return (
    <div className="ps-root" role="alert">
      <div className="ps-card">
        <div className="ps-brand">
          <span className="ps-brand-live">LIVE</span>
          <span className="ps-brand-cue">CUE</span>
        </div>
        <div className="ps-lock" aria-hidden="true">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="4" y="11" width="16" height="10" rx="2" />
            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
          </svg>
        </div>
        <h1 className="ps-title">This sheet is private</h1>
        <p className="ps-body">
          The owner has turned off the live link, so only they and their team can view it.
          {signedIn
            ? " Your account doesn't have access to this project."
            : " If you're on the team, sign in to view it."}
        </p>
        <div className="ps-actions">
          {!signedIn && (
            <button className="ps-btn ps-btn--primary" onClick={() => navigate("/login")}>
              Sign in
            </button>
          )}
          <button className="ps-btn" onClick={onRetry}>Check again</button>
        </div>
        <p className="ps-hint">This page checks again automatically.</p>
      </div>
    </div>
  );
}
