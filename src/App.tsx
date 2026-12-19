import { useState, useEffect, useRef, Suspense } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "./Backend/firebase";
import { Routes, Route, HashRouter, useLocation } from "react-router-dom";
import { User } from "./Interfaces/User/User";
import { Project } from "./Interfaces/Project/Project";
import { ProtectedRoute } from "./Components/ProtectedRoute/ProtectedRoute";
import { CredentialLoadingScreen } from "./Components/LoadingScreen/CredentialLoadingScreen";
import LandingPage from "./Pages/Landing Page/LandingPage";
import {
  HomePage, CueInput, LiveCueSheet, Login, SignUp, AdminPage, PricingPage, ContactPage,
  DemoHub, DemoEditor, DemoAdmin, DemoLive, DemoTimer, TimerView, SettingsPage,
  CheckoutSuccess, AcceptInvite, TermsPage, PrivacyPage, NotFound, AdminReset,
} from "./lazyPages";
import { CookieBanner } from "./Components/CookieBanner/CookieBanner";
import { ErrorBoundary } from "./Components/ErrorBoundary/ErrorBoundary";
import { ThemeProvider } from "./ThemeContext";
import './App.css';
import './theme.css';
import './a11y.css';

function ScrollToTop() {
  const { pathname, hash } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname, hash]);
  return null;
}

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);

  // The project list is kept here so going back to the dashboard shows it at
  // once. Drop it when someone signs out or a different account signs in.
  const lastUid = useRef<string | null>(null);
  useEffect(() => onAuthStateChanged(auth, (u) => {
    const uid = u ? u.uid : null;
    if (uid !== lastUid.current) setProjects([]);
    lastUid.current = uid;
  }), []);

  return (
    <ThemeProvider>
      <ErrorBoundary>
      <HashRouter>
        <ScrollToTop />
        <a href="#main-content" className="skip-link">Skip to content</a>
        <main id="main-content" tabIndex={-1}>
        <Suspense fallback={<CredentialLoadingScreen />}>
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/login" element={<Login setUser={setUser} />} />
          <Route path="/signup" element={<SignUp setUser={setUser} />} />
          <Route path="/pricing" element={<PricingPage />} />
          <Route path="/contact" element={<ContactPage />} />
          <Route path="/demo" element={<DemoHub />} />
          <Route path="/demo/editor" element={<DemoEditor />} />
          <Route path="/demo/admin" element={<DemoAdmin />} />
          <Route path="/demo/live" element={<DemoLive />} />
          <Route path="/demo/timer" element={<DemoTimer />} />
          <Route path="/checkout-success" element={<CheckoutSuccess />} />
          <Route path="/accept-invite" element={<AcceptInvite />} />
          <Route path="/settings" element={<ProtectedRoute><SettingsPage projects={projects} setProjects={setProjects} /></ProtectedRoute>} />
          <Route path="/CueInput/:projectId" element={<ProtectedRoute><CueInput projects={projects} /></ProtectedRoute>} />
          <Route path="/HomePage" element={<ProtectedRoute><HomePage user={user} setUser={setUser} projects={projects} setProjects={setProjects} /></ProtectedRoute>} />
          <Route path="/LiveCueSheet/:projectId" element={<LiveCueSheet projects={projects} />} />
          <Route path="/timer/:projectId" element={<TimerView />} />
          <Route path="/AdminPage/:projectId" element={<ProtectedRoute><AdminPage projects={projects} /></ProtectedRoute>} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="/admin/reset-billing" element={<AdminReset />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
        </Suspense>
        </main>
        <CookieBanner />
      </HashRouter>
      </ErrorBoundary>
    </ThemeProvider>
  );
}

export default App;
