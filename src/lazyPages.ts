import { ComponentType, lazy as reactLazy } from "react";

// Each page is its own chunk, so the landing and login pages don't download
// the editor, admin console, spreadsheet import (xlsx) and the rest up front.
// The loaders are exported so a page can warm up the one it leads to next.

// After a deploy the old chunk files are gone, so a tab opened before it can
// fail to load a page. Reload once to pick up the new build instead of
// showing the error screen.
const RELOAD_KEY = "LIVECUE_CHUNK_RELOAD";
function lazy<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  return reactLazy(() =>
    load().then(
      (mod) => { sessionStorage.removeItem(RELOAD_KEY); return mod; },
      (err) => {
        if (!sessionStorage.getItem(RELOAD_KEY)) {
          sessionStorage.setItem(RELOAD_KEY, "1");
          window.location.reload();
          return new Promise<never>(() => {});
        }
        throw err;
      },
    ),
  );
}

export const loadHomePage = () => import("./Pages/Home Page/HomePage");

export const HomePage = lazy(loadHomePage);
export const loadCueInput = () => import("./Pages/Cue Input/CueInput");
export const loadAdminPage = () => import("./Pages/Admin Page/AdminPage");
export const CueInput = lazy(loadCueInput);
export const LiveCueSheet = lazy(() => import("./Pages/Live Cue Sheet/LiveCueSheet"));
export const loadLogin = () => import("./Pages/Login Page/Login");
export const loadSignUp = () => import("./Pages/SignUp/SignUp");
export const Login = lazy(loadLogin);
export const SignUp = lazy(loadSignUp);
export const AdminPage = lazy(loadAdminPage);
export const PricingPage = lazy(() => import("./Pages/Pricing Page/PricingPage"));
export const ContactPage = lazy(() => import("./Pages/Contact Page/ContactPage"));
export const DemoHub = lazy(() => import("./Demo/DemoHub"));
export const DemoEditor = lazy(() => import("./Demo/DemoEditor"));
export const DemoAdmin = lazy(() => import("./Demo/DemoAdmin"));
export const DemoLive = lazy(() => import("./Demo/DemoLive"));
export const DemoTimer = lazy(() => import("./Demo/DemoTimer"));
export const TimerView = lazy(() => import("./Pages/Timer/TimerView"));
export const SettingsPage = lazy(() => import("./Pages/Settings Page/SettingsPage"));
export const CheckoutSuccess = lazy(() => import("./Pages/Checkout/CheckoutSuccess"));
export const AcceptInvite = lazy(() => import("./Pages/AcceptInvite/AcceptInvite"));
export const TermsPage = lazy(() => import("./Pages/Legal/TermsPage"));
export const PrivacyPage = lazy(() => import("./Pages/Legal/PrivacyPage"));
export const NotFound = lazy(() => import("./Pages/NotFound/NotFound"));
export const AdminReset = lazy(() => import("./Pages/Admin Reset/AdminReset"));

/** Fetch page chunks in the background once the browser is idle. */
export function prefetchPages(...loaders: (() => Promise<unknown>)[]) {
  const run = () => loaders.forEach((load) => load().catch(() => {}));
  const ric = (window as any).requestIdleCallback as ((cb: () => void) => void) | undefined;
  if (ric) ric(run); else setTimeout(run, 1500);
}

// Signed-in pages wait for Firebase Auth before they render, which would also
// hold back their code download. Start fetching the current page's code right
// away instead, alongside the auth check.
const ROUTE_LOADERS: [string, () => Promise<unknown>][] = [
  ["#/HomePage", loadHomePage],
  ["#/CueInput/", loadCueInput],
  ["#/AdminPage/", loadAdminPage],
  ["#/login", loadLogin],
  ["#/signup", loadSignUp],
];
const hash = typeof window !== "undefined" ? window.location.hash : "";
ROUTE_LOADERS.find(([prefix]) => hash.startsWith(prefix))?.[1]().catch(() => {});
