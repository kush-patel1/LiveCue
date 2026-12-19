import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { usePageTitle } from "../../Hooks/usePageTitle";
import logo from "../../Assets/Logo/LIVECUE-Logo.png";
import "./CheckoutSuccess.css";
import { auth, db, doc } from "../../Backend/firebase";
import { onSnapshot } from "firebase/firestore";
import { onAuthStateChanged } from "firebase/auth";
import { syncMyPlan } from "../../Services/StripeService/stripeService";
import { track } from "../../utils/analytics";

type Status = "activating" | "active" | "slow";

const SLOW_AFTER_MS = 20000;  // show "taking longer than usual" after 20s
const RESYNC_EVERY_MS = 8000;  // ask the server to re-check Stripe this often
const MAX_RESYNCS = 8;

function CheckoutSuccess() {
  usePageTitle("Checkout Complete");
  const navigate = useNavigate();
  const [status, setStatus] = useState<Status>("activating");
  const [planName, setPlanName] = useState<string | null>(null);
  const startedAt = useRef(Date.now());
  const activeRef = useRef(false);

  // The payment link's success URL carries ?session_id={CHECKOUT_SESSION_ID}.
  const [params] = useSearchParams();
  const sessionId = params.get("session_id");

  // Watch the user doc live, and at the same time ask the server to pull the
  // subscription from Stripe right away, so activation never depends on the
  // webhook arriving (or arriving in the right order).
  useEffect(() => {
    let cancelled = false;
    let unsubDoc: (() => void) | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const unsubAuth = onAuthStateChanged(auth, (user) => {
      if (!user || unsubDoc) return;
      unsubDoc = onSnapshot(doc(db, "users", user.uid), (snap) => {
        const data = snap.data() ?? {};
        const plan = data.planOverride ?? data.plan ?? "free";
        if (!cancelled && plan !== "free") {
          sessionStorage.setItem("LIVECUE_PLAN", plan);
          sessionStorage.setItem("LIVECUE_HAS_SUB", data.stripeSubscriptionId ? "1" : "0");
          if (!activeRef.current) track("purchase", { plan });
          activeRef.current = true;
          setPlanName(plan);
          setStatus("active");
        }
      }, () => { /* transient — the resync loop keeps trying */ });

      let tries = 0;
      syncMyPlan(sessionId);
      timer = setInterval(() => {
        if (activeRef.current) { if (timer) clearInterval(timer); return; }
        if (Date.now() - startedAt.current > SLOW_AFTER_MS) {
          setStatus((s) => (s === "activating" ? "slow" : s));
        }
        if (++tries <= MAX_RESYNCS) syncMyPlan(sessionId);
      }, RESYNC_EVERY_MS);
    });

    return () => {
      cancelled = true;
      unsubAuth();
      unsubDoc?.();
      if (timer) clearInterval(timer);
    };
  }, [sessionId]);

  // Once active, auto-redirect after a short beat
  useEffect(() => {
    if (status !== "active") return;
    const id = setTimeout(() => navigate("/HomePage"), 4000);
    return () => clearTimeout(id);
  }, [status, navigate]);

  return (
    <div className="cs-root">
      <div className="cs-bg" aria-hidden="true">
        <div className="cs-orb cs-orb-1" />
        <div className="cs-orb cs-orb-2" />
      </div>

      <div className="cs-card glass-card">
        <img src={logo} alt="LiveCue" className="cs-logo" />

        {status === "active" ? (
          <>
            <div className="cs-icon">
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12"/>
              </svg>
            </div>
            <h1 className="cs-title">
              Welcome to {planName === "team" ? "Team" : "Pro"}!
            </h1>
            <p className="cs-body">
              Your subscription is confirmed and your account has been upgraded.
              Taking you to your dashboard…
            </p>
            <button className="cs-btn" onClick={() => navigate("/HomePage")}>
              Go to Dashboard
            </button>
          </>
        ) : (
          <>
            <div className="cs-icon cs-icon--spin">
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M21 12a9 9 0 1 1-6.2-8.56"/>
              </svg>
            </div>
            <h1 className="cs-title">Activating your plan…</h1>
            <p className="cs-body">
              {status === "slow"
                ? "This is taking a little longer than usual. Your payment went through — the upgrade can take a minute to land. You can head to your dashboard; the plan will apply automatically."
                : "Payment received. We're switching on your subscription — this usually takes a few seconds."}
            </p>
            {status === "slow" && (
              <button className="cs-btn" onClick={() => navigate("/HomePage")}>
                Go to Dashboard
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export default CheckoutSuccess;
