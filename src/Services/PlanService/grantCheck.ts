import { getFunctions, httpsCallable } from "firebase/functions";
import { sendEmailVerification, User } from "firebase/auth";

/**
 * Called once on login/signup. Invokes the applyGrant Cloud Function which
 * uses admin SDK to check _grants and write planOverride — plan fields cannot
 * be written by client code directly (blocked by Firestore security rules).
 *
 * Returns the reason a grant was held back, if any. The function only applies
 * a grant to a verified email address.
 */
export async function applyGrantIfExists(_uid: string, _email: string): Promise<string | undefined> {
  try {
    const fns = getFunctions();
    const { data } = await httpsCallable<Record<string, never>, { applied: boolean; reason?: string }>(fns, "applyGrant")({});
    return data?.reason;
  } catch {
    // Silently fail — grant check must never block login
    return undefined;
  }
}

/**
 * A comp grant or team invite is waiting for this person but their email is
 * not verified yet: send Firebase's verification email (at most once per
 * browser session) so they can claim it on their next sign-in.
 */
export async function sendVerificationIfPending(user: User, ...reasons: (string | undefined)[]): Promise<boolean> {
  if (user.emailVerified || !reasons.includes("email-unverified")) return false;
  const key = `LIVECUE_VERIFY_SENT_${user.uid}`;
  if (sessionStorage.getItem(key)) return false;
  try {
    await sendEmailVerification(user);
    sessionStorage.setItem(key, "1");
    return true;
  } catch {
    return false;
  }
}
