import { getFunctions, httpsCallable } from "firebase/functions";
import { sendEmailVerification, User } from "firebase/auth";
import { claimMyInvite } from "../TeamService/teamService";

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

/**
 * Everything that runs after a sign-in: claim a comp grant, auto-join a team
 * the email was invited to, and send a verification email if either one is
 * waiting on it. The two Cloud Functions run side by side rather than one
 * after the other, since each can take a few seconds on a cold start.
 *
 * None of this needs to finish before the dashboard opens: usePlan listens to
 * the user doc live, so a grant or team join shows up the moment it lands.
 * Never rejects.
 */
export async function runPostSignInChecks(user: User): Promise<void> {
  try {
    const [grantReason, claim] = await Promise.all([
      applyGrantIfExists(user.uid, user.email ?? ""),
      claimMyInvite(),
    ]);
    await sendVerificationIfPending(user, grantReason, claim.reason);
  } catch {
    // Never block or break sign-in.
  }
}
