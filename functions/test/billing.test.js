// Billing logic against the Firestore emulator with an in-memory Stripe.
// Run: npm run test:billing   (from functions/)
"use strict";
process.env.STRIPE_PRO_PRICE_IDS = "price_test_pro_m,price_test_pro_y";
process.env.STRIPE_TEAM_PRICE_IDS = "price_test_team_m,price_test_team_y";
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || "demo-livecue";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");
const { FakeStripe } = require("./fakeStripe");
const B = require("../lib/billing");

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run under the Firestore emulator (npm run test:billing)");
if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const fake = new FakeStripe();
const deleted = new Set();
const deps = { db, stripe: fake.api, authUserExists: async (uid) => !deleted.has(uid) };

async function clearFirestore() {
  const url = `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${process.env.GCLOUD_PROJECT}/databases/(default)/documents`;
  const r = await fetch(url, { method: "DELETE" });
  if (!r.ok) throw new Error(`clear failed ${r.status}`);
}
async function user(uid) { return (await db.collection("users").doc(uid).get()).data(); }
async function newUser(uid, extra = {}) {
  await db.collection("users").doc(uid).set({ email: `${uid}@example.com`, firstName: uid, ...extra });
  return uid;
}
const send = (type, obj) => B.handleStripeEvent(deps, fake.event(type, obj));
function permutations(a) {
  if (a.length <= 1) return [a];
  return a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));
}

beforeEach(async () => { fake.reset(); deleted.clear(); await clearFirestore(); });

// ---- Upgrade ---------------------------------------------------------------

test("checkout.session.completed alone grants Pro (the Nov outage case)", async () => {
  const uid = await newUser("u1");
  const { session, sub, customer } = fake.checkout(uid, "pro_monthly");
  const r = await send("checkout.session.completed", session);
  assert.equal(r.sync.status, "updated");
  const u = await user(uid);
  assert.equal(u.plan, "pro");
  assert.equal(u.subscriptionStatus, "active");
  assert.equal(u.billingInterval, "monthly");
  assert.equal(u.stripeSubscriptionId, sub.id);
  assert.equal(u.stripeCustomerId, customer.id);
  assert.ok(u.planExpiry);
});

test("subscription.created before checkout.session.completed still grants Pro", async () => {
  const uid = await newUser("u1");
  const { sub } = fake.checkout(uid, "pro_yearly");
  const r = await send("customer.subscription.created", sub);
  assert.equal(r.uid, uid, "user found via the customer's checkout session");
  const u = await user(uid);
  assert.equal(u.plan, "pro");
  assert.equal(u.billingInterval, "yearly");
});

test("invoice.paid alone grants Pro", async () => {
  const uid = await newUser("u1");
  const { customer } = fake.checkout(uid, "pro_monthly");
  await send("invoice.paid", { object: "invoice", customer: customer.id });
  assert.equal((await user(uid)).plan, "pro");
});

test("every delivery order of the upgrade events ends on Pro", async () => {
  const orders = permutations(["checkout", "created", "updated", "invoice"]);
  assert.equal(orders.length, 24);
  for (const [i, order] of orders.entries()) {
    const uid = await newUser(`perm${i}`);
    const { session, sub, customer } = fake.checkout(uid, "pro_monthly");
    // Payloads captured at the moment the events were created; delivered in `order`.
    const events = {
      checkout: fake.event("checkout.session.completed", session),
      created: fake.event("customer.subscription.created", { ...sub, status: "incomplete" }),
      updated: fake.event("customer.subscription.updated", sub),
      invoice: fake.event("invoice.paid", { customer: customer.id }),
    };
    for (const k of order) await B.handleStripeEvent(deps, events[k]);
    assert.equal((await user(uid)).plan, "pro", `order ${order.join(">")}`);
  }
});

test("duplicate deliveries are idempotent: one write, same result", async () => {
  const uid = await newUser("u1");
  const { session } = fake.checkout(uid);
  const ev = fake.event("checkout.session.completed", session);
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push((await B.handleStripeEvent(deps, ev)).sync.status);
  assert.deepEqual(statuses, ["updated", "unchanged", "unchanged", "unchanged", "unchanged"]);
  assert.equal((await user(uid)).plan, "pro");
});

test("concurrent deliveries converge on Pro", async () => {
  const uid = await newUser("u1");
  const { session, sub, customer } = fake.checkout(uid);
  await Promise.all([
    send("checkout.session.completed", session),
    send("customer.subscription.created", sub),
    send("customer.subscription.updated", sub),
    send("invoice.paid", { customer: customer.id }),
  ]);
  assert.equal((await user(uid)).plan, "pro");
});

test("a sync based on an older Stripe read never overwrites a newer one", async () => {
  const uid = await newUser("u1", { billingReadAt: 2_000 });
  fake.checkout(uid);
  const r = await B.syncForSignedInUser({ ...deps, now: () => 1_000 }, uid);
  assert.equal(r.status, "skipped-stale");
  assert.equal((await user(uid)).plan, undefined);
});

test("unrecognised price never grants a paid plan", async () => {
  const uid = await newUser("u1");
  const { session } = fake.checkout(uid, "other");
  await send("checkout.session.completed", session);
  assert.equal((await user(uid)).plan, "free");
});

test("first payment failed (incomplete) does not grant Pro", async () => {
  const uid = await newUser("u1");
  const { session } = fake.checkout(uid, "pro_monthly", { status: "incomplete" });
  await send("checkout.session.completed", session);
  assert.equal((await user(uid)).plan, "free");
});

test("events for unknown customers are ignored, not crashed on", async () => {
  const cus = fake.createCustomer();
  const sub = fake.createSubscription(cus.id, "pro_monthly");
  const r = await send("customer.subscription.updated", sub);
  assert.equal(r.handled, false);
});

test("customer metadata.firebaseUID links a manually created customer", async () => {
  const uid = await newUser("u1");
  const cus = fake.createCustomer({ firebaseUID: uid });
  const sub = fake.createSubscription(cus.id, "pro_monthly");
  await send("customer.subscription.created", sub);
  assert.equal((await user(uid)).plan, "pro");
});

test("a customer id Stripe no longer knows (e.g. old test-mode id) doesn't block the sync", async () => {
  const uid = await newUser("u1", { stripeCustomerId: "cus_testmode_leftover", plan: "pro" });
  const { session } = fake.checkout(uid);
  await send("checkout.session.completed", session);
  assert.equal((await user(uid)).plan, "pro");
  const r = await B.syncForSignedInUser(deps, uid);
  assert.notEqual(r.status, "skipped-no-user");
});

test("a Stripe outage makes the webhook fail (so Stripe retries) instead of downgrading", async () => {
  const uid = await newUser("u1");
  const { session, sub } = fake.checkout(uid);
  await send("checkout.session.completed", session);
  fake.failList = true;
  await assert.rejects(send("customer.subscription.updated", sub));
  assert.equal((await user(uid)).plan, "pro");
});

// ---- Changes, cancellation, payment failure --------------------------------

test("cancel at period end keeps Pro and flags it; deletion then removes it", async () => {
  const uid = await newUser("u1");
  const { session, sub } = fake.checkout(uid);
  await send("checkout.session.completed", session);
  fake.update(sub.id, { cancel_at_period_end: true });
  await send("customer.subscription.updated", sub);
  let u = await user(uid);
  assert.equal(u.plan, "pro");
  assert.equal(u.cancelAtPeriodEnd, true);

  fake.update(sub.id, { status: "canceled" });
  await send("customer.subscription.deleted", fake.subs.get(sub.id));
  u = await user(uid);
  assert.equal(u.plan, "free");
  assert.equal(u.stripeSubscriptionId, null);
  assert.equal(u.cancelAtPeriodEnd, false);
  assert.equal(u.stripeCustomerId, fake.subs.get(sub.id).customer, "customer kept for the billing portal and history");
});

test("portal cancel_at date also counts as cancelling", async () => {
  const uid = await newUser("u1");
  const { session, sub } = fake.checkout(uid);
  fake.update(sub.id, { cancel_at: fake.clock + 86400 });
  await send("checkout.session.completed", session);
  assert.equal((await user(uid)).cancelAtPeriodEnd, true);
});

test("a stale 'active' event arriving after cancellation does not restore Pro", async () => {
  const uid = await newUser("u1");
  const { session, sub } = fake.checkout(uid);
  const staleActive = fake.event("customer.subscription.updated", sub);
  await send("checkout.session.completed", session);
  fake.update(sub.id, { status: "canceled" });
  await send("customer.subscription.deleted", fake.subs.get(sub.id));
  await B.handleStripeEvent(deps, staleActive); // late, out-of-order delivery
  assert.equal((await user(uid)).plan, "free");
});

test("past_due keeps Pro as a grace period; unpaid removes it; paying again restores it", async () => {
  const uid = await newUser("u1");
  const { session, sub, customer } = fake.checkout(uid);
  await send("checkout.session.completed", session);
  fake.update(sub.id, { status: "past_due" });
  await send("invoice.payment_failed", { customer: customer.id });
  let u = await user(uid);
  assert.equal(u.plan, "pro");
  assert.equal(u.subscriptionStatus, "past_due");

  fake.update(sub.id, { status: "unpaid" });
  await send("customer.subscription.updated", fake.subs.get(sub.id));
  assert.equal((await user(uid)).plan, "free");

  fake.update(sub.id, { status: "active" });
  await send("invoice.paid", { customer: customer.id });
  u = await user(uid);
  assert.equal(u.plan, "pro");
  assert.equal(u.subscriptionStatus, "active");
});

test("paused subscription removes access; resumed restores it", async () => {
  const uid = await newUser("u1");
  const { session, sub } = fake.checkout(uid);
  await send("checkout.session.completed", session);
  fake.update(sub.id, { status: "paused" });
  await send("customer.subscription.paused", fake.subs.get(sub.id));
  assert.equal((await user(uid)).plan, "free");
  fake.update(sub.id, { status: "active" });
  await send("customer.subscription.resumed", fake.subs.get(sub.id));
  assert.equal((await user(uid)).plan, "pro");
});

test("monthly to yearly switch updates the interval", async () => {
  const uid = await newUser("u1");
  const { session, sub } = fake.checkout(uid, "pro_monthly");
  await send("checkout.session.completed", session);
  fake.update(sub.id, { priceKey: "pro_yearly" });
  await send("customer.subscription.updated", fake.subs.get(sub.id));
  assert.equal((await user(uid)).billingInterval, "yearly");
});

test("re-subscribing after cancelling (new customer) grants Pro, and the old customer's late events don't undo it", async () => {
  const uid = await newUser("u1");
  const first = fake.checkout(uid);
  await send("checkout.session.completed", first.session);
  fake.update(first.sub.id, { status: "canceled" });
  await send("customer.subscription.deleted", fake.subs.get(first.sub.id));
  assert.equal((await user(uid)).plan, "free");

  const second = fake.checkout(uid, "pro_yearly");
  await send("checkout.session.completed", second.session);
  let u = await user(uid);
  assert.equal(u.plan, "pro");
  assert.equal(u.stripeCustomerId, second.customer.id);

  // A late retry for the OLD customer must not downgrade
  await send("customer.subscription.deleted", fake.subs.get(first.sub.id));
  u = await user(uid);
  assert.equal(u.plan, "pro");
  assert.equal(u.stripeSubscriptionId, second.sub.id);
});

test("paying twice: Team wins over Pro, and the duplicate is reported", async () => {
  const uid = await newUser("u1");
  const a = fake.checkout(uid, "pro_monthly");
  const b = fake.checkout(uid, "team_monthly");
  await send("checkout.session.completed", a.session);
  const r = await send("checkout.session.completed", b.session);
  assert.equal(r.sync.after.plan, "team");
  assert.deepEqual(new Set(r.sync.duplicateSubscriptions), new Set([a.sub.id, b.sub.id]));
  // Cancelling one of them leaves the other in force
  fake.update(b.sub.id, { status: "canceled" });
  await send("customer.subscription.deleted", fake.subs.get(b.sub.id));
  assert.equal((await user(uid)).plan, "pro");
});

// ---- Teams -----------------------------------------------------------------

test("Team purchase creates exactly one team, even with repeated events", async () => {
  const uid = await newUser("owner");
  const { session, sub } = fake.checkout(uid, "team_yearly");
  await send("checkout.session.completed", session);
  await send("customer.subscription.created", sub);
  await send("customer.subscription.updated", sub);
  const teams = await db.collection("teams").where("ownerId", "==", uid).get();
  assert.equal(teams.size, 1);
  assert.equal((await user(uid)).teamId, teams.docs[0].id);
});

test("Team → Pro downgrade removes the team and members' access", async () => {
  const uid = await newUser("owner");
  const { session, sub } = fake.checkout(uid, "team_monthly");
  await send("checkout.session.completed", session);
  const teamId = (await user(uid)).teamId;
  await newUser("member", { teamId });
  await db.collection("teams").doc(teamId).update({ memberIds: ["member"] });

  fake.update(sub.id, { priceKey: "pro_monthly" });
  await send("customer.subscription.updated", fake.subs.get(sub.id));
  const owner = await user(uid);
  assert.equal(owner.plan, "pro");
  assert.equal(owner.teamId, undefined, "owner no longer inherits 'team' via teamId");
  assert.equal((await user("member")).teamId, undefined);
  assert.equal((await db.collection("teams").doc(teamId).get()).exists, false);
});

test("Team cancelled removes team; a comp planOverride=team owner keeps theirs", async () => {
  const uid = await newUser("owner");
  const { session, sub } = fake.checkout(uid, "team_monthly");
  await send("checkout.session.completed", session);
  fake.update(sub.id, { status: "canceled" });
  await send("customer.subscription.deleted", fake.subs.get(sub.id));
  assert.equal((await db.collection("teams").where("ownerId", "==", uid).get()).size, 0);

  const comp = await newUser("comp", { planOverride: "team" });
  await db.collection("teams").doc("compteam").set({ ownerId: comp, memberIds: [] });
  await db.collection("users").doc(comp).update({ teamId: "compteam" });
  const c = fake.checkout(comp, "pro_monthly");
  fake.update(c.sub.id, { status: "canceled" });
  await send("customer.subscription.deleted", fake.subs.get(c.sub.id));
  assert.equal((await db.collection("teams").doc("compteam").get()).exists, true);
});

test("a team member who buys Team gets their own team and leaves the old one", async () => {
  await newUser("boss");
  await db.collection("teams").doc("bossteam").set({ ownerId: "boss", memberIds: ["m"], memberInfo: { m: { role: "editor" } } });
  const m = await newUser("m", { teamId: "bossteam" });
  const { session } = fake.checkout(m, "team_monthly");
  await send("checkout.session.completed", session);
  const u = await user(m);
  assert.notEqual(u.teamId, "bossteam");
  assert.deepEqual((await db.collection("teams").doc("bossteam").get()).data().memberIds, []);
});

test("planOverride is never touched by Stripe sync", async () => {
  const uid = await newUser("u1", { planOverride: "pro" });
  const { session, sub } = fake.checkout(uid);
  await send("checkout.session.completed", session);
  fake.update(sub.id, { status: "canceled" });
  await send("customer.subscription.deleted", fake.subs.get(sub.id));
  const u = await user(uid);
  assert.equal(u.planOverride, "pro");
  assert.equal(u.plan, "free");
});

// ---- Return from checkout ---------------------------------------------------

test("syncMyPlan with the user's own session id grants Pro with no webhook at all", async () => {
  const uid = await newUser("u1");
  const { session } = fake.checkout(uid);
  const r = await B.syncForSignedInUser(deps, uid, session.id);
  assert.equal(r.after.plan, "pro");
  assert.equal((await user(uid)).plan, "pro");
});

test("syncMyPlan refuses someone else's session id", async () => {
  const victim = await newUser("victim");
  const attacker = await newUser("attacker");
  const { session } = fake.checkout(victim);
  await assert.rejects(B.syncForSignedInUser(deps, attacker, session.id), { code: "permission-denied" });
  await assert.rejects(B.syncForSignedInUser(deps, attacker, "cs_doesnotexist"), { code: "not-found" });
  await assert.rejects(B.syncForSignedInUser(deps, attacker, "../etc"), { code: "invalid-argument" });
  assert.equal((await user(attacker)).plan, undefined);
});

test("syncMyPlan without a session id finds the user's recent checkout", async () => {
  const uid = await newUser("u1");
  fake.checkout("someone-else");
  fake.checkout(uid);
  await B.syncForSignedInUser({ ...deps, now: () => fake.clock * 1000 + 60_000 }, uid);
  assert.equal((await user(uid)).plan, "pro");
});

// ---- Reconcile --------------------------------------------------------------

test("reconcile: stranded payer (no webhooks ever arrived) gets Pro; dry run changes nothing", async () => {
  const uid = await newUser("jim");
  fake.checkout(uid, "pro_monthly");
  const rdeps = { ...deps, now: () => fake.clock * 1000 + 86_400_000 };

  const dry = await B.reconcileBilling(rdeps, { sessionDays: 7, dryRun: true });
  assert.deepEqual(dry.changed.map((c) => [c.uid, c.from, c.to]), [[uid, "free", "pro"]]);
  assert.equal((await user(uid)).plan, undefined, "dry run wrote nothing");

  const real = await B.reconcileBilling(rdeps, { sessionDays: 7 });
  assert.equal(real.changed.length, 1);
  assert.equal((await user(uid)).plan, "pro");

  const again = await B.reconcileBilling(rdeps, { sessionDays: 7 });
  assert.equal(again.changed.length, 0, "second run is a no-op");
});

test("reconcile: cancelled subscription whose webhook was missed loses Pro", async () => {
  const uid = await newUser("u1");
  const { session, sub } = fake.checkout(uid);
  await send("checkout.session.completed", session);
  fake.update(sub.id, { status: "canceled" });
  fake.clock += 60 * 86400; // the checkout session is now outside the window
  const r = await B.reconcileBilling({ ...deps, now: () => fake.clock * 1000 }, { sessionDays: 7 });
  assert.deepEqual(r.changed.map((c) => [c.from, c.to]), [["pro", "free"]]);
  assert.equal((await user(uid)).plan, "free");
});

test("reconcile reports paid plans with no Stripe customer and skips deleted accounts", async () => {
  await newUser("manual", { plan: "pro" });
  const gone = await newUser("gone");
  fake.checkout(gone);
  await db.collection("users").doc(gone).delete();
  deleted.add(gone);
  const r = await B.reconcileBilling({ ...deps, now: () => fake.clock * 1000 }, { sessionDays: 7 });
  assert.ok(r.skipped.some((s) => s.uid === "manual"));
  assert.ok(r.skipped.some((s) => s.uid === gone && s.reason === "skipped-no-user"));
  assert.equal((await db.collection("users").doc(gone).get()).exists, false, "deleted account not recreated");
  assert.equal((await user("manual")).plan, "pro", "left for a human to check");
});

// ---- Account deletion --------------------------------------------------------

test("deleting an account cancels its subscription, removes its doc and team, and late webhooks don't recreate it", async () => {
  const uid = await newUser("owner");
  const { session, sub } = fake.checkout(uid, "team_monthly");
  await send("checkout.session.completed", session);
  const teamId = (await user(uid)).teamId;
  await newUser("member", { teamId });
  await db.collection("teams").doc(teamId).update({ memberIds: ["member"] });

  deleted.add(uid);
  const r = await B.cleanUpDeletedAccount(deps, uid);
  assert.deepEqual(r.cancelled, [sub.id]);
  assert.equal(fake.subs.get(sub.id).status, "canceled");
  assert.equal((await db.collection("users").doc(uid).get()).exists, false);
  assert.equal((await db.collection("teams").doc(teamId).get()).exists, false);
  assert.equal((await user("member")).teamId, undefined);

  await send("customer.subscription.deleted", fake.subs.get(sub.id));
  assert.equal((await db.collection("users").doc(uid).get()).exists, false);
});

test("deleting a member's account frees their seat", async () => {
  await newUser("boss");
  await db.collection("teams").doc("t").set({ ownerId: "boss", memberIds: ["m"], memberInfo: { m: { role: "editor" } } });
  await newUser("m", { teamId: "t" });
  await B.cleanUpDeletedAccount(deps, "m");
  const t = (await db.collection("teams").doc("t").get()).data();
  assert.deepEqual(t.memberIds, []);
  assert.equal(t.memberInfo.m, undefined);
});

test("if Stripe cancel fails on deletion, it is recorded for follow-up", async () => {
  const uid = await newUser("u1");
  const { session } = fake.checkout(uid);
  await send("checkout.session.completed", session);
  fake.failCancel = true;
  const r = await B.cleanUpDeletedAccount(deps, uid);
  assert.equal(r.failed.length, 1);
  const issue = (await db.collection("_billingIssues").doc(uid).get()).data();
  assert.equal(issue.kind, "account-deleted-subscription-not-cancelled");
});

test("deleting an account removes its content but keeps team projects with the team", async () => {
  await newUser("boss");
  await db.collection("teams").doc("t").set({ ownerId: "boss", memberIds: ["m"], memberInfo: { m: { role: "editor" } } });
  await newUser("m", { teamId: "t" });
  await db.collection("projects").doc("solo").set({ owner: "m", name: "Solo" });
  await db.collection("projects").doc("teamP").set({ owner: "m", teamId: "t", name: "Team" });
  await db.collection("projects").doc("bossP").set({ owner: "boss", name: "Boss" });
  for (const [id, ref] of [["c1", "solo"], ["c2", "teamP"]]) {
    await db.collection("cues").doc(id).set({ projectRef: ref });
  }
  await db.collection("snapshots").doc("s1").set({ projectRef: "solo" });
  await db.collection("comments").doc("k1").set({ projectRef: "solo", uid: "boss" });
  await db.collection("comments").doc("k2").set({ projectRef: "bossP", uid: "m" });
  await db.collection("comments").doc("k3").set({ projectRef: "bossP", uid: "boss" });
  await db.collection("folders").doc("f1").set({ owner: "m" });

  await B.cleanUpDeletedAccount(deps, "m");
  const exists = async (c, id) => (await db.collection(c).doc(id).get()).exists;
  assert.equal(await exists("projects", "solo"), false);
  assert.equal(await exists("cues", "c1"), false);
  assert.equal(await exists("snapshots", "s1"), false);
  assert.equal(await exists("comments", "k1"), false);
  assert.equal(await exists("comments", "k2"), false);
  assert.equal(await exists("comments", "k3"), true);
  assert.equal(await exists("folders", "f1"), false);
  assert.equal((await db.collection("projects").doc("teamP").get()).data().owner, "boss");
  assert.equal(await exists("cues", "c2"), true);
  assert.equal(await exists("projects", "bossP"), true);
});

test("deleting a team owner removes the team's projects", async () => {
  await newUser("boss");
  await db.collection("teams").doc("t").set({ ownerId: "boss", memberIds: [], memberInfo: {} });
  await db.collection("projects").doc("p").set({ owner: "boss", teamId: "t" });
  await db.collection("cues").doc("c").set({ projectRef: "p" });
  await B.cleanUpDeletedAccount(deps, "boss");
  assert.equal((await db.collection("projects").doc("p").get()).exists, false);
  assert.equal((await db.collection("cues").doc("c").get()).exists, false);
});

const N = require("../lib/notifications");
test("contact form: emails are throttled per sender and per hour", async () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  const at = (minAgo) => new Date(now - minAgo * 60000).toISOString();
  for (let i = 0; i < 3; i++) await db.collection("contactMessages").doc(`a${i}`).set({ email: "Spam@x.com", createdAt: at(10 + i) });
  await db.collection("contactMessages").doc("old").set({ email: "spam@x.com", createdAt: at(120) });
  assert.equal(await N.contactThrottleReason(db, "spam@x.com ", "new", now), "sender-limit");
  assert.equal(await N.contactThrottleReason(db, "real@y.com", "new", now), null);
  for (let i = 0; i < 27; i++) await db.collection("contactMessages").doc(`b${i}`).set({ email: `p${i}@z.com`, createdAt: at(5) });
  assert.equal(await N.contactThrottleReason(db, "real@y.com", "new", now), "hourly-limit");
});
