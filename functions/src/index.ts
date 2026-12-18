import * as functions from "firebase-functions";
import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Stripe = require("stripe");
import {
  BillingDeps, BillingError, cleanUpDeletedAccount, defaultAuthUserExists,
  handleStripeEvent, reconcileBilling, syncForSignedInUser,
} from "./billing";
type StripeClient = ReturnType<typeof Stripe>;

admin.initializeApp();
const db = admin.firestore();

// Branded password-reset email (Option B) — see passwordResetEmail.ts.
export { sendPasswordResetBranded } from "./passwordResetEmail";

// Server-side backstop for free-plan project and cue caps — see planLimits.ts.
export { enforceProjectLimit, enforceCueLimit } from "./planLimits";
export { notifyContactMessage, clientErrorDigest } from "./notifications";

// ---------------------------------------------------------------------------
// Stripe client — lazy, reads secret at call time (never baked into bundle).
// Set secrets with:
//   firebase functions:secrets:set STRIPE_SECRET_KEY
//   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
// ---------------------------------------------------------------------------
function getStripe(): StripeClient {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new Error("STRIPE_SECRET_KEY not set");
  // Emulator only: point the client at a local fake Stripe for end-to-end
  // tests (functions/test). Ignored in production.
  const host = process.env.FUNCTIONS_EMULATOR === "true" ? process.env.STRIPE_API_HOST : undefined;
  if (host) {
    const [hostname, port] = host.split(":");
    return new Stripe(key, { apiVersion: "2026-05-27.dahlia", host: hostname, port: Number(port), protocol: "http" });
  }
  return new Stripe(key, { apiVersion: "2026-05-27.dahlia" });
}

// ---------------------------------------------------------------------------
// applyGrant
// Called on login. Checks the private _grants collection (admin SDK only —
// clients can never read or write it) and writes planOverride to the user doc.
// ---------------------------------------------------------------------------
export const applyGrant = functions.https.onCall(async (_, context) => {
  if (!context.auth) return { applied: false };
  const uid   = context.auth.uid;
  const email = (context.auth.token.email ?? "").toLowerCase();
  if (!email) return { applied: false };
  const grantSnap = await db.collection("_grants").doc(email).get();
  if (!grantSnap.exists) return { applied: false };

  // Anyone can sign up with any address, so only an inbox owner who has
  // clicked the verification link may claim a grant made to that address.
  // The reason lets the app send that person a verification email.
  if (context.auth.token.email_verified !== true) {
    return { applied: false, reason: "email-unverified" };
  }

  const { plan } = grantSnap.data() as { plan: string };
  if (!plan) return { applied: false };

  await db.collection("users").doc(uid).set({ planOverride: plan }, { merge: true });
  return { applied: true, plan };
});

// ---------------------------------------------------------------------------
// adminClearMyBilling
// One-off cleanup tool. Clears the CALLER's leftover Stripe fields (e.g. a
// test-mode customer left over after switching to live mode). Gated to an admin
// email allowlist so it can't be abused. Not exposed in any UI — call it from
// the browser console: httpsCallable(getFunctions(), "adminClearMyBilling")({}).
// ---------------------------------------------------------------------------
const ADMIN_EMAILS = ["kushptl@udel.edu", "kushpatel705@gmail.com"];

export const adminClearMyBilling = functions.https.onCall(async (_data, context) => {
  const email = (context.auth?.token.email ?? "").toLowerCase();
  if (!context.auth || !ADMIN_EMAILS.includes(email)) {
    throw new functions.https.HttpsError("permission-denied", "Admins only");
  }
  await db.collection("users").doc(context.auth.uid).set({
    plan: "free",
    planOverride: FieldValue.delete(),
    planExpiry: null,
    billingInterval: null,
    subscriptionStatus: null,
    cancelAtPeriodEnd: false,
    stripeCustomerId: FieldValue.delete(),
    stripeCustomerIds: FieldValue.delete(),
    stripeSubscriptionId: null,
  }, { merge: true });
  return { cleared: true };
});

// ---------------------------------------------------------------------------
// createPortalSession
// Returns a Stripe Customer Portal URL so the user can manage / cancel their
// subscription. The return URL is hardcoded server-side to prevent open-redirect
// phishing — never pass it from the client.
// ---------------------------------------------------------------------------
export const createPortalSession = functions
  .runWith({ secrets: ["STRIPE_SECRET_KEY"] })
  .https.onCall(async (_data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError("unauthenticated", "Must be logged in");
    }

    const uid      = context.auth.uid;
    const userSnap = await db.collection("users").doc(uid).get();
    const customerId: string = userSnap.data()?.stripeCustomerId ?? "";

    if (!customerId) {
      throw new functions.https.HttpsError(
        "not-found",
        "No Stripe customer found — have you completed a purchase?"
      );
    }

    const stripe  = getStripe();
    const session = await stripe.billingPortal.sessions.create({
      customer:   customerId,
      return_url: "https://live-cue.com/#/settings?billing=updated",
    });

    return { url: session.url as string };
  });

// ---------------------------------------------------------------------------
// Billing. All plan decisions live in billing.ts: every path below finds the
// user, re-reads their subscriptions from Stripe and writes the result, so
// they are idempotent and do not depend on the order webhooks arrive in.
// ---------------------------------------------------------------------------
function billingDeps(): BillingDeps {
  return { db, stripe: getStripe(), authUserExists: defaultAuthUserExists };
}

function toHttpsError(e: unknown): functions.https.HttpsError {
  if (e instanceof BillingError) return new functions.https.HttpsError(e.code, e.message);
  console.error("billing error", e);
  return new functions.https.HttpsError("internal", "Could not check your subscription. Please try again.");
}

// stripeWebhook — register in Stripe Dashboard → Developers → Webhooks.
// Required:    checkout.session.completed, customer.subscription.created,
//              customer.subscription.updated, customer.subscription.deleted
// Recommended: invoice.paid, invoice.payment_failed,
//              customer.subscription.paused, customer.subscription.resumed
// Checkout completion alone is enough to grant the plan; the others keep it
// current. Payment Links must carry ?client_reference_id=<firebaseUID>
// (buildCheckoutUrl in src/Config/stripeLinks.ts does this).
export const stripeWebhook = functions
  .runWith({ secrets: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"] })
  .https.onRequest(async (req, res) => {
    // trim() — a trailing newline sneaks in easily when pasting the secret
    // into `firebase functions:secrets:set` and breaks signature verification
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!webhookSecret) {
      res.status(500).send("STRIPE_WEBHOOK_SECRET not set");
      return;
    }

    const stripe = getStripe();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let event: any;
    try {
      event = stripe.webhooks.constructEvent(
        req.rawBody,
        req.headers["stripe-signature"] as string,
        webhookSecret
      );
    } catch (err) {
      res.status(400).send(`Webhook signature verification failed: ${err}`);
      return;
    }

    try {
      const result = await handleStripeEvent({ db, stripe, authUserExists: defaultAuthUserExists }, event);
      console.log(`stripeWebhook ${event.id} ${event.type}: handled=${result.handled} uid=${result.uid ?? "-"} ${result.sync?.status ?? result.reason ?? ""}`);
      res.json({ received: true });
    } catch (err) {
      // A 500 makes Stripe retry with backoff for up to 3 days.
      console.error(`stripeWebhook ${event.id} ${event.type} failed`, err);
      res.status(500).send("Processing failed");
    }
  });

// syncMyPlan — the app calls this on return from checkout (with the session
// id from the success URL) and from Settings, so a user never waits on, or is
// stranded by, a webhook.
export const syncMyPlan = functions
  .runWith({ secrets: ["STRIPE_SECRET_KEY"] })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError("unauthenticated", "Must be logged in");
    const sessionId = typeof data?.sessionId === "string" ? data.sessionId.trim() : null;
    try {
      const r = await syncForSignedInUser(billingDeps(), context.auth.uid, sessionId || null);
      return { plan: r.after.plan, status: r.after.subscriptionStatus, result: r.status };
    } catch (e) {
      throw toHttpsError(e);
    }
  });

// reconcileBilling — safety net. Every 6 hours, rebuild the plan of every
// known Stripe customer, plus anyone who completed checkout in the last week.
// Catches missed webhooks in both directions (stranded payers and people who
// kept Pro after cancelling).
export const reconcileBillingScheduled = functions
  .runWith({ secrets: ["STRIPE_SECRET_KEY"], timeoutSeconds: 540 })
  .pubsub.schedule("every 6 hours")
  .onRun(async () => {
    const report = await reconcileBilling(billingDeps(), { sessionDays: 7 });
    const level = report.changed.length || report.errors.length || report.duplicates.length ? "warn" : "log";
    console[level]("reconcileBilling", JSON.stringify(report));
  });

// adminReconcileBilling — run the same reconcile on demand, e.g. after an
// outage. Defaults to a dry run that only reports what would change:
//   httpsCallable(getFunctions(), "adminReconcileBilling")({ days: 45, dryRun: true })
export const adminReconcileBilling = functions
  .runWith({ secrets: ["STRIPE_SECRET_KEY"], timeoutSeconds: 540 })
  .https.onCall(async (data, context) => {
    const email = (context.auth?.token.email ?? "").toLowerCase();
    if (!context.auth || context.auth.token.email_verified !== true || !ADMIN_EMAILS.includes(email)) {
      throw new functions.https.HttpsError("permission-denied", "Admins only");
    }
    const days = Math.min(Math.max(Number(data?.days) || 7, 1), 90);
    return reconcileBilling(billingDeps(), { sessionDays: days, dryRun: data?.dryRun !== false });
  });

// onAccountDeleted — however an account is deleted (Settings, Firebase
// console), cancel its Stripe subscriptions so nobody is billed for an
// account that no longer exists, then remove its user doc and team links.
export const onAccountDeleted = functions
  .runWith({ secrets: ["STRIPE_SECRET_KEY"] })
  .auth.user().onDelete(async (user) => {
    const r = await cleanUpDeletedAccount(billingDeps(), user.uid);
    console.log(`onAccountDeleted uid=${user.uid} cancelled=${r.cancelled.join(",") || "-"} failed=${r.failed.join(",") || "-"}`);
  });

// ---------------------------------------------------------------------------
// Team management — invite / accept / remove
// ---------------------------------------------------------------------------

export const inviteTeamMember = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Must be logged in");
  }

  const inviteeEmail = (data.email ?? "").trim().toLowerCase();
  if (!inviteeEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(inviteeEmail)) {
    throw new functions.https.HttpsError("invalid-argument", "A valid email is required");
  }

  const ownerUid = context.auth.uid;
  const userSnap = await db.collection("users").doc(ownerUid).get();
  const userData = userSnap.data() ?? {};

  if ((userData.planOverride ?? userData.plan) !== "team") {
    throw new functions.https.HttpsError("permission-denied", "Team plan required to invite members");
  }
  if (inviteeEmail === (context.auth.token.email ?? "").toLowerCase()) {
    throw new functions.https.HttpsError("already-exists", "You're already the team owner");
  }

  const teamId: string = userData.teamId ?? "";
  if (!teamId) {
    throw new functions.https.HttpsError("not-found", "No team found for this account");
  }

  const teamRef  = db.collection("teams").doc(teamId);
  const teamSnap = await teamRef.get();
  const teamData = teamSnap.data() ?? {};

  if (teamData.ownerId !== ownerUid) {
    throw new functions.https.HttpsError("permission-denied", "Only the team owner can invite members");
  }

  const memberIds:      string[] = teamData.memberIds     ?? [];
  const pendingInvites: string[] = teamData.pendingInvites ?? [];
  const seats:          number   = teamData.seats         ?? 5;

  // Seat math: owner + members + already-pending invites all consume a seat.
  if (memberIds.length + pendingInvites.length + 1 >= seats) {
    throw new functions.https.HttpsError("resource-exhausted", "All team seats are allocated");
  }
  if (pendingInvites.includes(inviteeEmail)) {
    throw new functions.https.HttpsError("already-exists", "An invite is already pending for this email");
  }

  // Already a member of THIS team?
  const existingSnap = await db.collection("users").where("email", "==", inviteeEmail).limit(1).get();
  if (!existingSnap.empty && existingSnap.docs[0].data().teamId === teamId) {
    throw new functions.https.HttpsError("already-exists", "This person is already on your team");
  }

  await teamRef.update({ pendingInvites: [...pendingInvites, inviteeEmail] });

  // We don't send email ourselves (no provider configured). The client shows a
  // copyable invite link, AND the invitee auto-joins when they sign in/up with
  // this email (claimMyInvite). Return the link for the owner to share.
  return {
    success: true,
    inviteLink: `https://live-cue.com/#/accept-invite?teamId=${teamId}`,
  };
});

// Invites are addressed to an email, and anyone can sign up with any address,
// so joining a team requires proof the caller owns that inbox.
function requireVerifiedEmail(token: { email_verified?: boolean }): void {
  if (token.email_verified !== true) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "Please verify your email address before joining a team."
    );
  }
}

// Fields that take a member off a team doc. Use with update(): set+merge would
// store "memberInfo.<uid>" as a literal field name instead of a path.
function leaveTeamFields(uid: string): Record<string, unknown> {
  return {
    memberIds: FieldValue.arrayRemove(uid),
    [`memberInfo.${uid}`]: FieldValue.delete(),
  };
}

// Shared join logic — adds the authed user to a team by their token email.
async function joinTeam(teamId: string, uid: string, email: string, displayName: string): Promise<void> {
  const teamRef  = db.collection("teams").doc(teamId);
  const teamSnap = await teamRef.get();
  if (!teamSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Team not found");
  }

  const teamData        = teamSnap.data()!;
  const pendingInvites: string[] = teamData.pendingInvites ?? [];
  const memberIds:      string[] = teamData.memberIds ?? [];

  if (memberIds.includes(uid)) return; // already a member — idempotent

  if (!pendingInvites.includes(email)) {
    throw new functions.https.HttpsError("permission-denied", "No pending invite found for your email");
  }
  const seats: number = teamData.seats ?? 5;
  if (memberIds.length + 1 >= seats) {
    throw new functions.https.HttpsError("resource-exhausted", "Team is full — ask your team owner to free up a seat");
  }

  // Leave any previous team first so we don't orphan a seat there.
  const userSnap = await db.collection("users").doc(uid).get();
  const priorTeamId: string = userSnap.data()?.teamId ?? "";
  const batch = db.batch();
  if (priorTeamId && priorTeamId !== teamId) {
    const priorRef = db.collection("teams").doc(priorTeamId);
    if ((await priorRef.get()).exists) batch.update(priorRef, leaveTeamFields(uid));
  }

  batch.set(teamRef, {
    pendingInvites: pendingInvites.filter((e) => e !== email),
    memberIds:      FieldValue.arrayUnion(uid),
    // Parallel display map so the owner sees who joined (memberIds stays a
    // plain string[] so the Firestore rules' hasAny() check keeps working).
    // New members start as "editor"; the owner can change this in Settings.
    memberInfo: { [uid]: { email, displayName: displayName || email, role: "editor" } },
  }, { merge: true });
  batch.set(db.collection("users").doc(uid), { teamId }, { merge: true });
  await batch.commit();
}

export const acceptTeamInvite = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Must be logged in");
  }
  const teamId = (data.teamId ?? "").trim();
  if (!teamId) {
    throw new functions.https.HttpsError("invalid-argument", "teamId is required");
  }
  requireVerifiedEmail(context.auth.token);
  const email = (context.auth.token.email ?? "").toLowerCase();
  const name  = (context.auth.token.name as string) ?? "";
  await joinTeam(teamId, context.auth.uid, email, name);
  return { success: true, teamId };
});

// Called on login/signup — auto-joins the user to any team that has a pending
// invite for their email, so they don't need the invite link at all.
export const claimMyInvite = functions.https.onCall(async (_data, context) => {
  if (!context.auth) return { claimed: false };
  const email = (context.auth.token.email ?? "").toLowerCase();
  if (!email) return { claimed: false };
  const snap = await db.collection("teams").where("pendingInvites", "array-contains", email).limit(1).get();
  if (snap.empty) return { claimed: false };
  // Same rule as acceptTeamInvite: an invite is only claimable from a verified inbox.
  if (context.auth.token.email_verified !== true) return { claimed: false, reason: "email-unverified" };

  const name = (context.auth.token.name as string) ?? "";
  try {
    await joinTeam(snap.docs[0].id, context.auth.uid, email, name);
    return { claimed: true, teamId: snap.docs[0].id };
  } catch {
    return { claimed: false };
  }
});

// Owner sets a member's role (editor | operator | viewer).
export const setMemberRole = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Must be logged in");
  }
  const targetUid: string = data.uid ?? "";
  const role: string = data.role ?? "";
  if (!targetUid || !["editor", "operator", "viewer"].includes(role)) {
    throw new functions.https.HttpsError("invalid-argument", "uid and a valid role are required");
  }

  const ownerUid = context.auth.uid;
  const teamId: string = (await db.collection("users").doc(ownerUid).get()).data()?.teamId ?? "";
  if (!teamId) {
    throw new functions.https.HttpsError("not-found", "No team found for this account");
  }
  const teamRef  = db.collection("teams").doc(teamId);
  const teamData = (await teamRef.get()).data() ?? {};
  if (teamData.ownerId !== ownerUid) {
    throw new functions.https.HttpsError("permission-denied", "Only the team owner can change roles");
  }
  if (!(teamData.memberIds ?? []).includes(targetUid)) {
    throw new functions.https.HttpsError("not-found", "That person is not a member of your team");
  }

  // update(), not set+merge: only update() reads the dots as a field path.
  await teamRef.update({ [`memberInfo.${targetUid}.role`]: role });
  return { success: true };
});

// A member removes themselves from their team.
export const leaveTeam = functions.https.onCall(async (_data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Must be logged in");
  }
  const uid      = context.auth.uid;
  const userSnap = await db.collection("users").doc(uid).get();
  const teamId: string = userSnap.data()?.teamId ?? "";
  if (!teamId) {
    throw new functions.https.HttpsError("not-found", "You're not on a team");
  }

  const teamRef  = db.collection("teams").doc(teamId);
  const teamSnap = await teamRef.get();
  if (teamSnap.exists && teamSnap.data()!.ownerId === uid) {
    throw new functions.https.HttpsError("failed-precondition",
      "The team owner can't leave. Cancel the Team subscription instead.");
  }

  const batch = db.batch();
  if (teamSnap.exists) batch.update(teamRef, leaveTeamFields(uid));
  batch.set(db.collection("users").doc(uid), { teamId: FieldValue.delete() }, { merge: true });
  await batch.commit();
  return { success: true };
});

export const removeTeamMember = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Must be logged in");
  }

  const ownerUid    = context.auth.uid;
  const targetUid:   string | undefined = data.uid;
  const targetEmail: string | undefined = (data.email ?? "").trim().toLowerCase() || undefined;

  if (!targetUid && !targetEmail) {
    throw new functions.https.HttpsError("invalid-argument", "uid or email is required");
  }

  const userSnap = await db.collection("users").doc(ownerUid).get();
  const teamId:  string = userSnap.data()?.teamId ?? "";
  if (!teamId) {
    throw new functions.https.HttpsError("not-found", "No team found for this account");
  }

  const teamRef  = db.collection("teams").doc(teamId);
  const teamSnap = await teamRef.get();
  const teamData = teamSnap.data() ?? {};

  if (teamData.ownerId !== ownerUid) {
    throw new functions.https.HttpsError("permission-denied", "Only the team owner can remove members");
  }

  const memberIds:     string[] = teamData.memberIds     ?? [];
  const pendingInvites: string[] = teamData.pendingInvites ?? [];
  const batch = db.batch();

  if (targetUid && memberIds.includes(targetUid)) {
    batch.update(teamRef, leaveTeamFields(targetUid));
    batch.set(
      db.collection("users").doc(targetUid),
      { teamId: FieldValue.delete() },
      { merge: true }
    );
  } else if (targetEmail && pendingInvites.includes(targetEmail)) {
    batch.update(teamRef, { pendingInvites: pendingInvites.filter((e) => e !== targetEmail) });
  } else {
    throw new functions.https.HttpsError("not-found", "Member or invite not found");
  }

  await batch.commit();
  return { success: true };
});

