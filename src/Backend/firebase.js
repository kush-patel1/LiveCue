// Import the functions you need from the SDKs you need
import { initializeApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaV3Provider } from "firebase/app-check";
import { getAuth, connectAuthEmulator, createUserWithEmailAndPassword, updateEmail, updatePassword, deleteUser, reauthenticateWithCredential, EmailAuthProvider, updateProfile } from "firebase/auth";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, connectFirestoreEmulator, doc, setDoc, collection, addDoc, getDocs, query, where, writeBatch, updateDoc, arrayUnion, onSnapshot, deleteDoc } from "firebase/firestore";
import { getAnalytics, isSupported as isAnalyticsSupported } from "firebase/analytics";
// TODO: Add SDKs for Firebase products that you want to use
// https://firebase.google.com/docs/web/setup#available-libraries

// Your web app's Firebase configuration
// For Firebase JS SDK v7.20.0 and later, measurementId is optional
const firebaseConfig = {
  apiKey: process.env.REACT_APP_FIREBASE_API_KEY,
  authDomain: process.env.REACT_APP_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.REACT_APP_FIREBASE_PROJECT_ID,
  storageBucket: process.env.REACT_APP_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.REACT_APP_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.REACT_APP_FIREBASE_APP_ID,
  measurementId: process.env.REACT_APP_FIREBASE_MEASUREMENT_ID,
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
// Firebase App Check: proves requests come from the real LiveCue site, so
// scripts can't call Firestore and Cloud Functions with the public API key.
// Off until REACT_APP_RECAPTCHA_SITE_KEY is set (reCAPTCHA v3 site key from
// Firebase console -> App Check). Turn on enforcement in the console only
// after the "verified requests" graph there shows the site is sending tokens.
if (process.env.REACT_APP_RECAPTCHA_SITE_KEY && process.env.REACT_APP_USE_EMULATORS !== "true") {
  initializeAppCheck(app, {
    provider: new ReCaptchaV3Provider(process.env.REACT_APP_RECAPTCHA_SITE_KEY),
    isTokenAutoRefreshEnabled: true,
  });
}

// Keep a local copy of Firestore data (IndexedDB) so pages that were opened
// before show it at once on the next visit while the server catches up.
// Shared across tabs. Browsers without IndexedDB fall back to memory.
const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});

// Local testing only: `REACT_APP_USE_EMULATORS=true npm start` points the app at
// the Firebase Auth + Firestore emulators so flows can be exercised without
// touching live data. Never set in production builds.
if (process.env.REACT_APP_USE_EMULATORS === "true") {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
}

// Google Analytics via Firebase — no extra account needed. Guarded by
// isSupported() so it no-ops in unsupported environments (e.g. some in-app
// browsers) instead of throwing. Data appears in Firebase console → Analytics.
isAnalyticsSupported()
  .then((ok) => { if (ok) getAnalytics(app); })
  .catch(() => {});

export { auth, db, createUserWithEmailAndPassword, setDoc, doc, collection, addDoc, getDocs, query, where, writeBatch, updateDoc, arrayUnion, onSnapshot, deleteDoc, updateEmail, updatePassword, deleteUser, reauthenticateWithCredential, EmailAuthProvider, updateProfile };