import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";

// ===========================================================================
// Billing sync: the one place a user's paid plan is decided.
//
// The rule is simple: Stripe is the source of truth. Whatever happens (a
// webhook of any type, in any order, delivered once or ten times, a user
// returning from checkout, the scheduled reconcile, an admin run) we do the
// same thing: work out which Firebase user it is about, ask Stripe for that
// user's subscriptions as they are RIGHT NOW, and write the result.
//
// Because we never trust the (possibly stale, possibly out-of-order) event
// payload for the plan itself, every path is idempotent and
// order-independent. A missed webhook is repaired by the next event, by the
// checkout-success page, or by the scheduled reconcile.
// ===========================================================================

export type Plan = "free" | "pro" | "team";
export type PaidPlan = "pro" | "team";

// Live price IDs. Override per environment (e.g. Stripe test mode, emulator)
// with comma-separated lists in functions/.env.<project> or .env.local:
//   STRIPE_PRO_PRICE_IDS=price_a,price_b
//   STRIPE_TEAM_PRICE_IDS=price_c,price_d
// Every Pro price ever sold stays listed so existing subscribers keep Pro.
const LIVE_PRO_PRICE_IDS  = [
  "price_1UnYiERtA2YJiCC5oXBfuAn1", // $20/month (current)
  "price_1UnYpqRtA2YJiCC5w0xN1ss1", // $200/year (current)
  "price_1Tor2ARtA2YJiCC59S2Og0jg", // $14/month (early adopter, no longer sold)
  "price_1Tor2ARtA2YJiCC5YscCP21B", // $120/year (no longer sold)
];
const LIVE_TEAM_PRICE_IDS = ["price_1Tor27RtA2YJiCC5wgRSZeYR", "price_1Tor27RtA2YJiCC5Bu54fG86"]; // monthly, yearly

function idsFromEnv(name: string, fallback: string[]): string[] {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

export function planForPrice(priceId: string | undefined | null): PaidPlan | null {
  if (!priceId) return null;
  if (idsFromEnv("STRIPE_TEAM_PRICE_IDS", LIVE_TEAM_PRICE_IDS).includes(priceId)) return "team";
  if (idsFromEnv("STRIPE_PRO_PRICE_IDS", LIVE_PRO_PRICE_IDS).includes(priceId)) return "pro";
  return null;
}

// Statuses that keep paid access.
//   past_due = card failed, Stripe is retrying: keep access as a grace period
//              (the app shows a warning from subscriptionStatus).
// Everything else (incomplete, incomplete_expired, unpaid, canceled, paused)
// means no access.
const ENTITLED_STATUSES = ["active", "trialing", "past_due"];
// Statuses that still need cancelling when an account is deleted.
const LIVE_STATUSES = ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"];

// ---------------------------------------------------------------------------
// Dependencies are injected so tests can run against the Firestore emulator
// with an in-memory Stripe.
// ---------------------------------------------------------------------------
/* eslint-disable @typescript-eslint/no-explicit-any */
export interface StripeLike {
  subscriptions: {
    list(params: { customer: string; status: "all"; limit: number; starting_after?: string }): Promise<{ data: any[]; has_more: boolean }>;
    cancel(id: string, params?: any): Promise<any>;
  };
  checkout: {
    sessions: {
      list(params: any): Promise<{ data: any[]; has_more: boolean }>;
      retrieve(id: string): Promise<any>;
    };
  };
  customers: {
    retrieve(id: string): Promise<any>;
  };
}

export interface BillingDeps {
  db: admin.firestore.Firestore;
  stripe: StripeLike;
  /** Does this Firebase Auth user still exist? Stops us recreating docs for deleted accounts. */
  authUserExists: (uid: string) => Promise<boolean>;
  now?: () => number;
}

export function defaultAuthUserExists(uid: string): Promise<boolean> {
  return admin.auth().getUser(uid).then(() => true, (err) => {
    if (err?.code === "auth/user-not-found") return false;
    throw err;
  });
}

function idOf(x: any): string | null {
  if (!x) return null;
  if (typeof x === "string") return x;
  return typeof x.id === "string" ? x.id : null;
}

// ---------------------------------------------------------------------------
// Pure decision logic
// ---------------------------------------------------------------------------

export interface BillingFields {
  plan: Plan;
  planExpiry: string | null;
  billingInterval: "monthly" | "yearly" | null;
  subscriptionStatus: string | null;
  cancelAtPeriodEnd: boolean;
  stripeSubscriptionId: string | null;
}

export const FREE_FIELDS: BillingFields = {
  plan: "free",
  planExpiry: null,
  billingInterval: null,
  subscriptionStatus: null,
  cancelAtPeriodEnd: false,
  stripeSubscriptionId: null,
};

function subPlan(sub: any): PaidPlan | null {
  // A subscription can carry several items; the best recognised price wins.
  const items: any[] = sub?.items?.data ?? [];
  let best: PaidPlan | null = null;
  for (const item of items) {
    const p = planForPrice(item?.price?.id);
    if (p === "team") return "team";
    if (p === "pro") best = "pro";
  }
  return best;
}

function periodEnd(sub: any): number {
  // current_period_end lives on the item in API versions from 2025 on.
  const item = sub?.items?.data?.[0];
  return Number(item?.current_period_end ?? sub?.current_period_end ?? 0);
}

const PLAN_RANK: Record<PaidPlan, number> = { pro: 1, team: 2 };

/**
 * Of all a user's subscriptions, the one that should decide their plan:
 * entitled status and a known price, then the higher tier, then
 * fully-paid over past_due, then the latest period end.
 */
export function pickEntitlingSubscription(subs: any[]): any | null {
  const candidates = subs.filter((s) => ENTITLED_STATUSES.includes(s?.status) && subPlan(s));
  candidates.sort((a, b) =>
    PLAN_RANK[subPlan(b)!] - PLAN_RANK[subPlan(a)!]
    || Number(b.status !== "past_due") - Number(a.status !== "past_due")
    || periodEnd(b) - periodEnd(a));
  return candidates[0] ?? null;
}

export function billingFieldsFor(sub: any | null): BillingFields {
  if (!sub) return { ...FREE_FIELDS };
  const item = sub.items?.data?.[0];
  const end = periodEnd(sub);
  return {
    plan: subPlan(sub)!,
    planExpiry: end ? new Date(end * 1000).toISOString() : null,
    billingInterval: item?.price?.recurring?.interval === "year" ? "yearly" : "monthly",
    subscriptionStatus: sub.status,
    // The Customer Portal may cancel with cancel_at_period_end or with a
    // cancel_at date; either way the plan ends at that point.
    cancelAtPeriodEnd: !!(sub.cancel_at_period_end || sub.cancel_at),
    stripeSubscriptionId: sub.id,
  };
}

// ---------------------------------------------------------------------------
// Stripe reads
// ---------------------------------------------------------------------------

async function listAllSubscriptions(stripe: StripeLike, customerId: string): Promise<any[]> {
  const out: any[] = [];
  let starting_after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const res = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100, ...(starting_after ? { starting_after } : {}) });
    out.push(...res.data);
    if (!res.has_more || !res.data.length) break;
    starting_after = res.data[res.data.length - 1].id;
  }
  return out;
}

/** Completed checkout sessions created at or after `sinceSec`, newest first. */
async function listCompletedSessionsSince(stripe: StripeLike, sinceSec: number, maxPages = 50): Promise<any[]> {
  const out: any[] = [];
  let starting_after: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await stripe.checkout.sessions.list({
      created: { gte: sinceSec }, status: "complete", limit: 100,
      ...(starting_after ? { starting_after } : {}),
    });
    out.push(...res.data);
    if (!res.has_more || !res.data.length) break;
    starting_after = res.data[res.data.length - 1].id;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Who is this about?
// ---------------------------------------------------------------------------

/**
 * Finds the Firebase user for a Stripe customer, without relying on any one
 * event having arrived first:
 *   1. a user doc already linked to the customer
 *   2. the client_reference_id (our UID) on the customer's checkout session
 *   3. metadata.firebaseUID on the customer (for manually created customers)
 */
export async function resolveUidForCustomer(deps: BillingDeps, customerId: string | null): Promise<string | null> {
  if (!customerId) return null;
  const users = deps.db.collection("users");
  const linked = await users.where("stripeCustomerIds", "array-contains", customerId).limit(1).get();
  if (!linked.empty) return linked.docs[0].id;
  const legacy = await users.where("stripeCustomerId", "==", customerId).limit(1).get();
  if (!legacy.empty) return legacy.docs[0].id;

  const sessions = await deps.stripe.checkout.sessions.list({ customer: customerId, limit: 20 });
  const withUid = sessions.data.find((s) => typeof s.client_reference_id === "string" && s.client_reference_id);
  if (withUid) return withUid.client_reference_id;

  try {
    const customer = await deps.stripe.customers.retrieve(customerId);
    const uid = customer?.metadata?.firebaseUID;
    if (typeof uid === "string" && uid) return uid;
  } catch { /* deleted or unknown customer */ }
  return null;
}

// ---------------------------------------------------------------------------
// The sync
// ---------------------------------------------------------------------------

export interface SyncResult {
  uid: string;
  status: "updated" | "unchanged" | "skipped-no-user" | "skipped-stale" | "dry-run";
  before: Partial<BillingFields> & { stripeCustomerId?: string | null };
  after: BillingFields & { stripeCustomerId: string | null };
  /** More than one subscription grants access: someone is paying twice. */
  duplicateSubscriptions?: string[];
}

const SYNC_KEYS: (keyof BillingFields | "stripeCustomerId")[] = [
  "plan", "planExpiry", "billingInterval", "subscriptionStatus",
  "cancelAtPeriodEnd", "stripeSubscriptionId", "stripeCustomerId",
];

/**
 * Re-derives one user's plan from Stripe and writes it. Safe to call any
 * number of times, from anywhere, in any order.
 *
 * @param extraCustomerIds customers we just learned belong to this user
 *        (e.g. from a checkout session) in addition to the one on file.
 */
export async function syncUserFromStripe(
  deps: BillingDeps,
  uid: string,
  extraCustomerIds: (string | null | undefined)[] = [],
  opts: { dryRun?: boolean } = {},
): Promise<SyncResult> {
  const now = deps.now ?? Date.now;
  const readStartedAt = now();
  const userRef = deps.db.collection("users").doc(uid);
  const user = (await userRef.get()).data() ?? {};

  // Every customer this user has ever checked out as. Payment Links make a
  // new Stripe customer per checkout, so a user who cancelled and re-bought,
  // or bought twice, has several; the plan is the best across all of them.
  const onFile: string | null = user.stripeCustomerId ?? null;
  const known: string[] = Array.isArray(user.stripeCustomerIds) ? user.stripeCustomerIds : [];
  const customerIds = [...new Set([onFile, ...known, ...extraCustomerIds].filter((c): c is string => !!c))];

  const subs: any[] = [];
  for (const c of customerIds) {
    try {
      subs.push(...await listAllSubscriptions(deps.stripe, c));
    } catch (e: any) {
      // A customer that no longer exists in this Stripe account (deleted, or
      // a test-mode id left on a live account) has no subscriptions. Any
      // other error is real: rethrow so the webhook returns 500 and retries.
      if (e?.code !== "resource_missing" && e?.statusCode !== 404) throw e;
      console.warn(`syncUserFromStripe: uid=${uid} customer ${c} not found in Stripe`);
    }
  }

  const best = pickEntitlingSubscription(subs);
  const fields = billingFieldsFor(best);
  // Keep the customer that holds the live subscription on file (that is the
  // one the billing portal must open). With no live subscription, keep what
  // we had, or adopt the newly learned customer.
  const stripeCustomerId = idOf(best?.customer) ?? onFile ?? customerIds[0] ?? null;
  const after = { ...fields, stripeCustomerId };

  const entitling = subs.filter((s) => ENTITLED_STATUSES.includes(s?.status) && subPlan(s));
  const duplicateSubscriptions = entitling.length > 1 ? entitling.map((s) => s.id) : undefined;
  if (duplicateSubscriptions) {
    console.warn(`syncUserFromStripe: uid=${uid} has ${entitling.length} paid subscriptions: ${duplicateSubscriptions.join(",")}`);
  }

  const before: SyncResult["before"] = {};
  for (const k of SYNC_KEYS) (before as any)[k] = user[k] ?? (k === "cancelAtPeriodEnd" ? false : k === "plan" ? "free" : null);
  const learnedCustomer = customerIds.some((c) => !known.includes(c));
  const changed = learnedCustomer || SYNC_KEYS.some((k) => (before as any)[k] !== (after as any)[k]);

  const base = { uid, before, after, duplicateSubscriptions };
  if (!changed) {
    await syncTeam(deps, uid, fields.plan, user, opts.dryRun);
    return { ...base, status: "unchanged" };
  }
  if (opts.dryRun) return { ...base, status: "dry-run" };

  // Never resurrect a deleted account (e.g. a late webhook after deletion).
  if (!(await deps.authUserExists(uid))) return { ...base, status: "skipped-no-user" };

  // Last-read-wins: two syncs can run at once (e.g. checkout.session.completed
  // and customer.subscription.created arrive together). Each records when it
  // read Stripe; a write based on an older read never overwrites a newer one.
  const written = await deps.db.runTransaction(async (tx) => {
    const fresh = (await tx.get(userRef)).data() ?? {};
    if (typeof fresh.billingReadAt === "number" && fresh.billingReadAt > readStartedAt) return false;
    tx.set(userRef, {
      ...after,
      ...(customerIds.length ? { stripeCustomerIds: FieldValue.arrayUnion(...customerIds) } : {}),
      billingReadAt: readStartedAt,
      billingSyncedAt: new Date(now()).toISOString(),
    }, { merge: true });
    return true;
  });
  if (!written) return { ...base, status: "skipped-stale" };

  console.log(`syncUserFromStripe: uid=${uid} ${before.plan}->${after.plan} status=${after.subscriptionStatus} sub=${after.stripeSubscriptionId} customer=${stripeCustomerId}`);
  await syncTeam(deps, uid, fields.plan, user);
  return { ...base, status: "updated" };
}

/** Team plan from Stripe → make sure the team exists; anything else → owned team goes away. */
async function syncTeam(deps: BillingDeps, uid: string, stripePlan: Plan, user: admin.firestore.DocumentData, dryRun?: boolean): Promise<void> {
  if (dryRun) return;
  if (stripePlan === "team") {
    await ensureTeamDoc(deps.db, uid);
  } else if (user.planOverride !== "team") {
    // Covers cancel, payment failure AND Team→Pro downgrades: an owner who
    // drops to Pro must not keep "team" through their teamId.
    await dismantleTeamOwnedBy(deps.db, uid);
  }
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

export interface EventResult { handled: boolean; uid?: string | null; sync?: SyncResult; reason?: string }

/**
 * Every billing event is reduced to "which user + which customer", then the
 * same sync runs. The event payload never decides the plan.
 */
export async function handleStripeEvent(deps: BillingDeps, event: { type: string; data: { object: any } }): Promise<EventResult> {
  const obj = event.data?.object ?? {};
  let customerId: string | null = null;
  let uid: string | null = null;

  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      if (obj.mode && obj.mode !== "subscription") return { handled: false, reason: "not a subscription checkout" };
      customerId = idOf(obj.customer);
      uid = typeof obj.client_reference_id === "string" && obj.client_reference_id ? obj.client_reference_id : null;
      break;

    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      customerId = idOf(obj.customer);
      uid = typeof obj.metadata?.firebaseUID === "string" && obj.metadata.firebaseUID ? obj.metadata.firebaseUID : null;
      break;

    case "invoice.paid":
    case "invoice.payment_succeeded":
    case "invoice.payment_failed":
      customerId = idOf(obj.customer);
      break;

    default:
      return { handled: false, reason: "ignored event type" };
  }

  uid = uid ?? await resolveUidForCustomer(deps, customerId);
  if (!uid) {
    console.warn(`handleStripeEvent: ${event.type} customer=${customerId}: no LiveCue user found`);
    return { handled: false, reason: "no user for customer" };
  }
  const sync = await syncUserFromStripe(deps, uid, [customerId]);
  return { handled: true, uid, sync };
}

// ---------------------------------------------------------------------------
// Checkout return: the signed-in user proves which checkout was theirs
// ---------------------------------------------------------------------------

export class BillingError extends Error {
  constructor(public code: "permission-denied" | "not-found" | "invalid-argument", message: string) { super(message); }
}

/**
 * Called by the app (checkout success page, settings) so a user never waits
 * on a webhook. With a session id, the session must carry this user's UID.
 * Without one, we use the customer on file, or look for this user's recent
 * completed checkout.
 */
export async function syncForSignedInUser(deps: BillingDeps, uid: string, sessionId?: string | null): Promise<SyncResult> {
  const extra: string[] = [];
  if (sessionId) {
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw new BillingError("invalid-argument", "Bad checkout session id");
    let session: any;
    try {
      session = await deps.stripe.checkout.sessions.retrieve(sessionId);
    } catch {
      throw new BillingError("not-found", "Checkout session not found");
    }
    if (session.client_reference_id !== uid) {
      throw new BillingError("permission-denied", "That checkout belongs to a different account");
    }
    const c = idOf(session.customer);
    if (c) extra.push(c);
  } else {
    const user = (await deps.db.collection("users").doc(uid).get()).data() ?? {};
    if (!user.stripeCustomerId) {
      const since = Math.floor((deps.now ?? Date.now)() / 1000) - 3 * 24 * 3600;
      const recent = await listCompletedSessionsSince(deps.stripe, since, 5);
      for (const s of recent) {
        const c = idOf(s.customer);
        if (s.client_reference_id === uid && c) extra.push(c);
      }
    }
  }
  return syncUserFromStripe(deps, uid, extra);
}

// ---------------------------------------------------------------------------
// Reconcile: the safety net. Rebuilds every paying user's plan from Stripe.
// ---------------------------------------------------------------------------

export interface ReconcileReport {
  checked: number;
  changed: { uid: string; from: string; to: string; status: string | null }[];
  duplicates: { uid: string; subscriptions: string[] }[];
  skipped: { uid: string; reason: string }[];
  errors: { uid: string; error: string }[];
  dryRun: boolean;
}

export async function reconcileBilling(deps: BillingDeps, opts: { sessionDays?: number; dryRun?: boolean } = {}): Promise<ReconcileReport> {
  const dryRun = !!opts.dryRun;
  const sessionDays = opts.sessionDays ?? 7;
  const customersByUid = new Map<string, Set<string>>();
  const add = (uid: string, c: string | null) => {
    if (!customersByUid.has(uid)) customersByUid.set(uid, new Set());
    if (c) customersByUid.get(uid)!.add(c);
  };

  // 1. Everyone we already know is a Stripe customer.
  const known = await deps.db.collection("users").where("stripeCustomerId", ">", "").get();
  for (const d of known.docs) {
    add(d.id, d.data().stripeCustomerId);
    for (const c of d.data().stripeCustomerIds ?? []) add(d.id, c);
  }

  // 2. Anyone who completed checkout recently, even if no webhook ever
  //    reached us (the Nov 2026 outage case).
  const since = Math.floor((deps.now ?? Date.now)() / 1000) - sessionDays * 24 * 3600;
  for (const s of await listCompletedSessionsSince(deps.stripe, since)) {
    if (typeof s.client_reference_id === "string" && s.client_reference_id && (!s.mode || s.mode === "subscription")) {
      add(s.client_reference_id, idOf(s.customer));
    }
  }

  // 3. Paid plans written without a customer (should not exist; report them).
  const report: ReconcileReport = { checked: 0, changed: [], duplicates: [], skipped: [], errors: [], dryRun };
  const paidNoCustomer = await deps.db.collection("users").where("plan", "in", ["pro", "team"]).get();
  for (const d of paidNoCustomer.docs) {
    if (!d.data().stripeCustomerId && !customersByUid.has(d.id)) {
      report.skipped.push({ uid: d.id, reason: "paid plan with no Stripe customer: check by hand" });
    }
  }

  for (const [uid, customers] of customersByUid) {
    report.checked++;
    try {
      const r = await syncUserFromStripe(deps, uid, [...customers], { dryRun });
      if (r.duplicateSubscriptions) report.duplicates.push({ uid, subscriptions: r.duplicateSubscriptions });
      if (r.status === "updated" || r.status === "dry-run") {
        report.changed.push({ uid, from: String(r.before.plan), to: r.after.plan, status: r.after.subscriptionStatus });
      } else if (r.status.startsWith("skipped")) {
        report.skipped.push({ uid, reason: r.status });
      }
    } catch (e: any) {
      report.errors.push({ uid, error: String(e?.message ?? e) });
    }
  }
  return report;
}

// ---------------------------------------------------------------------------
// Account deletion: stop billing and clean up
// ---------------------------------------------------------------------------

export async function cleanUpDeletedAccount(deps: BillingDeps, uid: string): Promise<{ cancelled: string[]; failed: string[] }> {
  const userRef = deps.db.collection("users").doc(uid);
  const user = (await userRef.get()).data() ?? {};
  const cancelled: string[] = [];
  const failed: string[] = [];

  const customers = new Set<string>([user.stripeCustomerId, ...(user.stripeCustomerIds ?? [])].filter(Boolean));
  for (const c of customers) {
    let subs: any[] = [];
    try { subs = await listAllSubscriptions(deps.stripe, c); } catch (e) { failed.push(c); continue; }
    for (const s of subs) {
      if (!LIVE_STATUSES.includes(s.status)) continue;
      try {
        await deps.stripe.subscriptions.cancel(s.id, { cancellation_details: { comment: "LiveCue account deleted" } });
        cancelled.push(s.id);
      } catch {
        failed.push(s.id);
      }
    }
  }

  if (failed.length) {
    // Admin-only collection (no client rule matches it). Check it if this ever
    // has entries: someone deleted their account but may still be billed.
    await deps.db.collection("_billingIssues").doc(uid).set({
      kind: "account-deleted-subscription-not-cancelled",
      customers: [...customers], failed, at: new Date().toISOString(),
    });
  }

  // Content first: it needs to know which teams this user owned.
  await deleteContentOf(deps.db, uid);
  await dismantleTeamOwnedBy(deps.db, uid);
  if (user.teamId) await leaveTeamDoc(deps.db, user.teamId, uid);
  await userRef.delete();
  return { cancelled, failed };
}

/**
 * Removes what a deleted account leaves behind:
 * - Its own projects, with their cues, comments and saved versions. A project
 *   it made inside someone else's team stays with that team: ownership moves
 *   to the team owner so the team keeps its cue sheet.
 * - Its folders, and comments it posted on other people's projects.
 * Projects in a team the user owns go too, since that team is dismantled.
 */
export async function deleteContentOf(db: admin.firestore.Firestore, uid: string): Promise<void> {
  const ownedTeams = new Set((await db.collection("teams").where("ownerId", "==", uid).get()).docs.map((d) => d.id));
  const writer = db.bulkWriter();

  const projects = await db.collection("projects").where("owner", "==", uid).get();
  for (const p of projects.docs) {
    const teamId: string | undefined = p.data().teamId;
    if (teamId && !ownedTeams.has(teamId)) {
      const team = await db.collection("teams").doc(teamId).get();
      const newOwner: string | undefined = team.data()?.ownerId;
      if (team.exists && newOwner) {
        writer.update(p.ref, { owner: newOwner });
        continue;
      }
    }
    for (const coll of ["cues", "comments", "snapshots"]) {
      const docs = await db.collection(coll).where("projectRef", "==", p.id).get();
      docs.forEach((d) => { writer.delete(d.ref); });
    }
    writer.delete(p.ref);
  }

  const folders = await db.collection("folders").where("owner", "==", uid).get();
  folders.forEach((d) => { writer.delete(d.ref); });
  const comments = await db.collection("comments").where("uid", "==", uid).get();
  comments.forEach((d) => { writer.delete(d.ref); });

  await writer.close();
}

// ---------------------------------------------------------------------------
// Teams
// ---------------------------------------------------------------------------

const TEAM_SEATS = 5;

export async function ensureTeamDoc(db: admin.firestore.Firestore, ownerUid: string): Promise<void> {
  const userRef  = db.collection("users").doc(ownerUid);
  const userData = (await userRef.get()).data() ?? {};
  const ownerInfo = {
    email: (userData.email ?? "").toLowerCase(),
    displayName: [userData.firstName, userData.lastName].filter(Boolean).join(" ") || (userData.email ?? ""),
  };

  // Reuse a team this user already owns (by teamId, or by ownerId if the
  // teamId was lost), so repeated syncs never create a second team.
  const existingTeamId: string = userData.teamId ?? "";
  if (existingTeamId) {
    const teamSnap = await db.collection("teams").doc(existingTeamId).get();
    if (teamSnap.exists && teamSnap.data()?.ownerId === ownerUid) {
      await teamSnap.ref.set({ ownerInfo }, { merge: true });
      return;
    }
  }
  const owned = await db.collection("teams").where("ownerId", "==", ownerUid).limit(1).get();
  if (!owned.empty) {
    await owned.docs[0].ref.set({ ownerInfo }, { merge: true });
    await userRef.set({ teamId: owned.docs[0].id }, { merge: true });
    return;
  }

  // If they were a member of someone else's team, buying Team makes them an
  // owner of their own: leave the old one so the seat is freed.
  if (existingTeamId) await leaveTeamDoc(db, existingTeamId, ownerUid);

  const teamRef = db.collection("teams").doc();
  await teamRef.set({
    ownerId: ownerUid, ownerInfo, memberIds: [], memberInfo: {}, pendingInvites: [],
    seats: TEAM_SEATS, createdAt: new Date().toISOString(),
  });
  await userRef.set({ teamId: teamRef.id }, { merge: true });
}

/**
 * Removes a member from a team doc. update() (not set+merge) so the dotted
 * memberInfo path is treated as a path, and so a team that no longer exists
 * is not recreated as an empty doc.
 */
async function leaveTeamDoc(db: admin.firestore.Firestore, teamId: string, uid: string): Promise<void> {
  await db.collection("teams").doc(teamId).update({
    memberIds: FieldValue.arrayRemove(uid),
    [`memberInfo.${uid}`]: FieldValue.delete(),
  }).catch((e) => { if (e?.code !== 5 /* NOT_FOUND */) throw e; });
}

/** Owner lost the Team plan: remove the team and strip teamId from everyone on it. */
export async function dismantleTeamOwnedBy(db: admin.firestore.Firestore, ownerUid: string): Promise<void> {
  const teamsSnap = await db.collection("teams").where("ownerId", "==", ownerUid).get();
  for (const teamDoc of teamsSnap.docs) {
    const memberIds: string[] = teamDoc.data().memberIds ?? [];
    const batch = db.batch();
    for (const memberUid of memberIds) {
      batch.set(db.collection("users").doc(memberUid), { teamId: FieldValue.delete() }, { merge: true });
    }
    batch.set(db.collection("users").doc(ownerUid), { teamId: FieldValue.delete() }, { merge: true });
    batch.delete(teamDoc.ref);
    await batch.commit();
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */
