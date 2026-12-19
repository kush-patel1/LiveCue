import { useEffect, useState } from "react";
import { onAuthStateChanged, signOut, User as FirebaseUser } from "firebase/auth";
import { useNavigate } from "react-router-dom";
import { usePageTitle } from "../../Hooks/usePageTitle";
import "./PricingPage.css";
import logo from "../../Assets/Logo/LIVECUE-Logo.png";
import { clickable } from "../../utils/clickable";
import { auth } from "../../Backend/firebase";
import { usePlan } from "../../Hooks/usePlan";
import { buildCheckoutUrl, paymentsEnabled, PlanPriceKey } from "../../Config/stripeLinks";
import { track } from "../../utils/analytics";

const PLANS = {
  monthly: {
    pro:  { price: "20", period: "per month",                 savings: "Save $40 with annual",   priceKey: "pro_monthly" },
    team: { price: "60", period: "per month",                 savings: "Save $50 with annual",   priceKey: "team_monthly"},
  },
  annual: {
    pro:  { price: "16.67", period: "per month, billed $200/yr", savings: "You're saving $40",      priceKey: "pro_annual"  },
    team: { price: "55.83", period: "per month, billed $670/yr", savings: "You're saving $50",      priceKey: "team_annual" },
  },
};

const DEMO_FEATURES  = ["A sample show, ready to run","Cue editor with custom fields","Live admin view with timer","Shareable live cue sheet"];
const PRO_FEATURES   = ["Unlimited projects","Unlimited cues","Custom cue fields per project","Drag-to-reorder with auto time cascade","Live schedule drift indicators","AI Excel import (10/month) (Coming Soon)","Shareable live cue sheet","Viewer field show/hide controls"];
const TEAM_FEATURES  = ["Everything in Pro","5 team seats","AI Excel import (50/month) (Coming Soon)","Priority support","Team billing management"];

const CHECK = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="20 6 9 17 4 12"/>
  </svg>
);

function PricingPage() {
  usePageTitle("Pricing");
  const navigate = useNavigate();
  const [billing, setBilling] = useState<"monthly" | "annual">("monthly");
  const plan = PLANS[billing];

  // Track sign-in live: auth.currentUser is still null on first render after
  // a page load, which made returning users look signed out.
  const [user, setUser] = useState<FirebaseUser | null>(auth.currentUser);
  useEffect(() => onAuthStateChanged(auth, setUser), []);
  const { plan: currentPlan, hasStripeSubscription } = usePlan(user?.uid);
  const live = paymentsEnabled();

  const handleCheckout = (key: PlanPriceKey) => {
    // Not signed in: sign up first, then go straight on to this checkout.
    if (!user) { navigate(`/signup?plan=${key}`); return; }
    // Already subscribed → manage (upgrade/downgrade) via the Stripe portal
    // in Settings instead of creating a duplicate subscription.
    if (hasStripeSubscription) { navigate("/settings"); return; }
    const url = buildCheckoutUrl(key, user.uid, user.email);
    if (url) { track("begin_checkout", { plan: key }); window.location.href = url; }
  };

  const paidBtnLabel = (target: "pro" | "team") => {
    if (!live) return "Coming Soon";
    if (hasStripeSubscription && currentPlan === target) return "Current Plan";
    if (hasStripeSubscription) return "Switch in Settings";
    return target === "pro" ? "Upgrade to Pro" : "Start with Team";
  };

  return (
    <div className="lp-root">

      {/* ── Ambient background ── */}
      <div className="lp-bg" aria-hidden="true">
        <div className="lp-orb lp-orb-1" />
        <div className="lp-orb lp-orb-2" />
        <div className="lp-orb lp-orb-3" />
        <div className="lp-orb lp-orb-4" />
      </div>

      {/* ── Nav ── */}
      <nav className="lp-nav">
        <img className="lp-nav-logo" src={logo} alt="LiveCue" onClick={() => navigate("/")} />
        <ul className="lp-nav-links">
          <li><span {...clickable(() => navigate("/"))}>Home</span></li>
          <li><span {...clickable(() => navigate("/contact"))}>Contact</span></li>
          <li><span {...clickable(() => navigate("/"))}>Features</span></li>
        </ul>
        <div className="lp-nav-cta">
          {user ? (
            <button className="btn-nav-signup" onClick={() => navigate("/HomePage")}>Go to Dashboard</button>
          ) : (
            <>
              <button className="btn-nav-login" onClick={() => navigate("/login")}>Log in</button>
              <button className="btn-nav-signup" onClick={() => navigate("/signup")}>Get Started</button>
            </>
          )}
        </div>
      </nav>

      {/* ── Hero ── */}
      <section className="pp-hero">
        <p className="lp-eyebrow">Pricing</p>
        <h1 className="pp-hero-title">Simple, transparent pricing.</h1>
        <p className="pp-hero-sub">
          No hidden fees. No long-term contracts. Try the demo, then pick the plan that fits.
        </p>
        {!live && (
          <div className="pp-coming-soon-banner">
            <span className="pp-coming-soon-dot" />
            Paid plans are coming soon — subscriptions are not yet available.
          </div>
        )}

        {/* Billing toggle */}
        <div className="pp-toggle glass-card">
          <button
            className={`pp-toggle-btn${billing === "monthly" ? " active" : ""}`}
            onClick={() => setBilling("monthly")}
          >
            Monthly
          </button>
          <button
            className={`pp-toggle-btn${billing === "annual" ? " active" : ""}`}
            onClick={() => setBilling("annual")}
          >
            Annual
            <span className="pp-toggle-badge">Save 25%</span>
          </button>
        </div>
      </section>

      {/* ── Pricing Cards ── */}
      <section className="pp-cards-section">
        <div className="pp-cards">

          {/* Demo */}
          <div className="pp-card glass-card">
            <div className="pp-card-plan">Demo</div>
            <div className="pp-card-price-row">
              <span className="pp-card-amount">$0</span>
              <span className="pp-card-period">/ no account needed</span>
            </div>
            <p className="pp-card-desc">
              Try LiveCue on a sample show before you buy. Nothing to sign up for.
            </p>
            <div className="pp-card-divider" />
            <ul className="pp-card-features">
              {DEMO_FEATURES.map((f) => (
                <li key={f} className="pp-feat pp-feat--yes"><span className="pp-feat-icon pp-feat-icon--yes">{CHECK}</span>{f}</li>
              ))}
            </ul>
            <button className="pp-card-btn pp-card-btn--outline" onClick={() => navigate("/demo")}>
              Try the Demo
            </button>
          </div>

          {/* Pro (featured) */}
          <div className="pp-card-wrap">
            <div className="pp-badge">Most Popular</div>
            <div className="pp-card glass-card glass-card--glow pp-card--featured">
              <div className="pp-card-plan pp-card-plan--featured">Pro</div>
              <div className="pp-card-price-row">
                <span className="pp-card-currency">$</span>
                <span className="pp-card-amount">{plan.pro.price}</span>
                <span className="pp-card-period">/ {plan.pro.period}</span>
              </div>
              <p className="pp-card-savings">{plan.pro.savings}</p>
              <p className="pp-card-desc">
                For professional event planners, coordinators, and solo producers.
              </p>
              <div className="pp-card-divider" />
              <ul className="pp-card-features">
                {PRO_FEATURES.map((f) => (
                  <li key={f} className="pp-feat pp-feat--yes"><span className="pp-feat-icon pp-feat-icon--yes">{CHECK}</span>{f}</li>
                ))}
              </ul>
              <button
                className={`pp-card-btn pp-card-btn--primary${live ? "" : " pp-card-btn--coming-soon"}`}
                disabled={!live || (hasStripeSubscription && currentPlan === "pro")}
                onClick={() => handleCheckout(plan.pro.priceKey as PlanPriceKey)}
              >
                {paidBtnLabel("pro")}
              </button>
              {user && !hasStripeSubscription && (
                <p className="pp-card-savings" style={{ marginTop: 10, textAlign: "center", overflowWrap: "anywhere" }}>
                  Buying as {user.email}.{" "}
                  <span style={{ textDecoration: "underline", cursor: "pointer" }} {...clickable(() => { signOut(auth); sessionStorage.clear(); })}>Not you?</span>
                </p>
              )}
            </div>
          </div>

          {/* Team */}
          <div className="pp-card glass-card">
            <div className="pp-card-plan">Team</div>
            <div className="pp-card-price-row">
              <span className="pp-card-currency">$</span>
              <span className="pp-card-amount">{plan.team.price}</span>
              <span className="pp-card-period">/ {plan.team.period}</span>
            </div>
            <p className="pp-card-savings">{plan.team.savings}</p>
            <p className="pp-card-desc">
              For organizations, venues, and production teams with multiple coordinators.
            </p>
            <div className="pp-card-divider" />
            <ul className="pp-card-features">
              {TEAM_FEATURES.map((f) => (
                <li key={f} className="pp-feat pp-feat--yes"><span className="pp-feat-icon pp-feat-icon--yes">{CHECK}</span>{f}</li>
              ))}
            </ul>
            <button className="pp-card-btn pp-card-btn--teal pp-card-btn--coming-soon" disabled>
              Coming soon
            </button>
          </div>

        </div>
      </section>

      {/* ── FAQ ── */}
      <section className="pp-faq">
        <div className="pp-faq-inner">
          <p className="lp-eyebrow" style={{ textAlign: "center" }}>FAQ</p>
          <h2 className="pp-faq-title">Frequently asked questions</h2>
          <div className="pp-faq-grid">
            {[
              { q: "Can I switch plans anytime?",           a: "Yes. Upgrade, downgrade, or cancel at any time. Billing adjusts automatically at your next cycle." },
              { q: "What counts as an AI import? (Coming Soon)",          a: "Each time you upload a spreadsheet and generate cues from it counts as one import. Previewing without confirming does not count." },
              { q: "Do viewers need an account?",           a: "No. Anyone with the shareable link can view the live cue sheet without signing up or logging in." },
              { q: "Can I try it before paying?",           a: "Yes. The demo has a sample show you can edit and run live, with no account needed." },
              { q: "Is my data secure?",                    a: "All data is stored in Firebase (Google Cloud infrastructure) with per-user access controls. Your cue sheets are private to your account." },
              { q: "Discounts for nonprofits?",             a: "Yes — houses of worship, nonprofits, and educational institutions can contact us for a discounted rate." },
            ].map(({ q, a }) => (
              <div className="pp-faq-item glass-card" key={q}>
                <h4 className="pp-faq-q">{q}</h4>
                <p className="pp-faq-a">{a}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── CTA ── */}
      <section className="pp-cta">
        <div className="pp-cta-card glass-card glass-card--glow">
          <p className="lp-eyebrow" style={{ textAlign: "center" }}>Still deciding?</p>
          <h2 className="pp-cta-title">Have questions? We're here.</h2>
          <p className="pp-cta-body">
            We're happy to walk you through the platform or find the right plan for your team.
          </p>
          <div className="pp-cta-btns">
            <button className="pp-cta-btn-primary" onClick={() => navigate("/contact")}>Contact Us</button>
            <button className="pp-cta-btn-ghost" onClick={() => navigate("/demo")}>Try the Demo</button>
          </div>
        </div>
      </section>

      {/* ── Footer ── */}
      <footer className="lp-footer">
        <div className="lp-footer-inner">
          <div className="lp-footer-top">
            <div className="lp-footer-brand">
              <img src={logo} alt="LiveCue" />
              <p>Real-time cue sheet coordination for live events of any scale.</p>
            </div>
            <div className="lp-footer-col">
              <h4>Product</h4>
              <ul>
                <li><span {...clickable(() => navigate("/"))}>Features</span></li>
                <li><span {...clickable(() => navigate("/pricing"))}>Pricing</span></li>
              </ul>
            </div>
            <div className="lp-footer-col">
              <h4>Company</h4>
              <ul>
                <li><span {...clickable(() => navigate("/contact"))}>Contact</span></li>
              </ul>
            </div>
            <div className="lp-footer-col">
              <h4>Account</h4>
              <ul>
                <li><span {...clickable(() => navigate("/login"))}>Log In</span></li>
                <li><span {...clickable(() => navigate("/signup"))}>Sign Up</span></li>
              </ul>
            </div>
          </div>
          <div className="lp-footer-divider" />
          <div className="lp-footer-bottom">
            <span>© {new Date().getFullYear()} LiveCue. All rights reserved.</span>
            <span>Built for event professionals.</span>
          </div>
        </div>
      </footer>

    </div>
  );
}

export default PricingPage;
