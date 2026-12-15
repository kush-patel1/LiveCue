// End-to-end: real stripe-node + signed webhooks → Functions emulator →
// Firestore/Auth emulators, with Stripe's API served by fakeStripe on :12111.
// Run: npm run test:e2e   (from functions/)
"use strict";
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");
const Stripe = require("stripe");
const { FakeStripe } = require("./fakeStripe");

const PROJECT = process.env.GCLOUD_PROJECT || "demo-livecue";
const FN = `http://127.0.0.1:5001/${PROJECT}/us-central1`;
const WEBHOOK_SECRET = "whsec_e2e_test_only";
if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error("Run via npm run test:e2e");

if (!admin.apps.length) admin.initializeApp({ projectId: PROJECT });
const db = admin.firestore();
const fake = new FakeStripe();
const stripe = new Stripe("sk_test_fake");

async function clearAll() {
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
  await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/accounts`, { method: "DELETE" });
}

async function signUp(name) {
  const email = `${name}@example.com`;
  const u = await admin.auth().createUser({ email, password: "test-only-pw", emailVerified: true });
  await db.collection("users").doc(u.uid).set({ email, firstName: name });
  const r = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "test-only-pw", returnSecureToken: true }),
  });
  const { idToken } = await r.json();
  return { uid: u.uid, idToken };
}

async function postEvent(type, object, { secret = WEBHOOK_SECRET } = {}) {
  const payload = JSON.stringify(fake.event(type, object));
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
  return fetch(`${FN}/stripeWebhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload });
}

async function callable(name, idToken, data = {}) {
  const r = await fetch(`${FN}/${name}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${idToken}` },
    body: JSON.stringify({ data }),
  });
  return { status: r.status, body: await r.json() };
}

const userDoc = async (uid) => (await db.collection("users").doc(uid).get()).data();
async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 250));
  }
}

before(async () => { await fake.listen(12111); });
after(async () => { await fake.close(); });
beforeEach(async () => { fake.reset(); await clearAll(); });

test("webhook rejects a bad signature and an unsigned request", async () => {
  const { uid } = await signUp("a");
  const { session } = fake.checkout(uid);
  assert.equal((await postEvent("checkout.session.completed", session, { secret: "whsec_wrong" })).status, 400);
  const r = await fetch(`${FN}/stripeWebhook`, { method: "POST", body: "{}" });
  assert.equal(r.status, 400);
  assert.equal((await userDoc(uid)).plan, undefined);
});

test("signed checkout.session.completed grants Pro end to end", async () => {
  const { uid } = await signUp("buyer");
  const { session } = fake.checkout(uid, "pro_yearly");
  const r = await postEvent("checkout.session.completed", session);
  assert.equal(r.status, 200);
  const u = await userDoc(uid);
  assert.equal(u.plan, "pro");
  assert.equal(u.billingInterval, "yearly");
});

test("subscription events in reverse order, then cancel, end to end", async () => {
  const { uid } = await signUp("rev");
  const { session, sub, customer } = fake.checkout(uid, "team_monthly");
  for (const [t, o] of [["invoice.paid", { customer: customer.id }], ["customer.subscription.updated", sub],
                        ["customer.subscription.created", sub], ["checkout.session.completed", session]]) {
    assert.equal((await postEvent(t, o)).status, 200);
  }
  const u = await userDoc(uid);
  assert.equal(u.plan, "team");
  assert.ok(u.teamId);
  fake.update(sub.id, { status: "canceled" });
  await postEvent("customer.subscription.deleted", fake.subs.get(sub.id));
  const after = await userDoc(uid);
  assert.equal(after.plan, "free");
  assert.equal(after.teamId, undefined);
});

test("syncMyPlan callable: needs sign-in, checks session ownership, grants Pro without any webhook", async () => {
  const buyer = await signUp("payer");
  const other = await signUp("other");
  const { session } = fake.checkout(buyer.uid);

  const anon = await fetch(`${FN}/syncMyPlan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data: {} }) });
  assert.equal(anon.status, 401);

  const stolen = await callable("syncMyPlan", other.idToken, { sessionId: session.id });
  assert.equal(stolen.status, 403);

  const ok = await callable("syncMyPlan", buyer.idToken, { sessionId: session.id });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.result.plan, "pro");
  assert.equal((await userDoc(buyer.uid)).plan, "pro");
});

test("clients cannot write billing fields (rules)", async () => {
  const { uid, idToken } = await signUp("sneaky");
  for (const field of ["plan", "stripeCustomerIds", "billingReadAt", "stripeSubscriptionId"]) {
    const value = field === "billingReadAt" ? { integerValue: "9999999999999" }
      : field === "stripeCustomerIds" ? { arrayValue: { values: [{ stringValue: "cus_x" }] } }
      : { stringValue: field === "plan" ? "pro" : "sub_x" };
    const r = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${PROJECT}/databases/(default)/documents/users/${uid}?updateMask.fieldPaths=${field}`, {
      method: "PATCH", headers: { "content-type": "application/json", authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ fields: { [field]: value } }),
    });
    assert.equal(r.status, 403, `${field} must be server-only`);
  }
});

test("deleting the auth account cancels the Stripe subscription and removes the user doc", async () => {
  const { uid } = await signUp("leaver");
  const { session, sub } = fake.checkout(uid);
  await postEvent("checkout.session.completed", session);
  assert.equal((await userDoc(uid)).plan, "pro");

  await admin.auth().deleteUser(uid);
  await waitFor(async () => fake.subs.get(sub.id).status === "canceled");
  await waitFor(async () => !(await db.collection("users").doc(uid).get()).exists);

  // Stripe's resulting webhook must not bring the doc back
  assert.equal((await postEvent("customer.subscription.deleted", fake.subs.get(sub.id))).status, 200);
  assert.equal((await db.collection("users").doc(uid).get()).exists, false);
});

test("team flow: buy Team, invite, accept, set role, leave — memberInfo stored as a real map", async () => {
  const owner = await signUp("owner");
  const member = await signUp("member");
  const { session } = fake.checkout(owner.uid, "team_monthly");
  await postEvent("checkout.session.completed", session);
  const teamId = (await userDoc(owner.uid)).teamId;
  assert.ok(teamId);

  assert.equal((await callable("inviteTeamMember", owner.idToken, { email: "member@example.com" })).status, 200);
  assert.equal((await callable("acceptTeamInvite", member.idToken, { teamId })).status, 200);
  let team = (await db.collection("teams").doc(teamId).get()).data();
  assert.equal(team.memberInfo[member.uid].role, "editor");
  assert.equal(team[`memberInfo.${member.uid}`], undefined, "no literal dotted field");

  assert.equal((await callable("setMemberRole", owner.idToken, { uid: member.uid, role: "viewer" })).status, 200);
  team = (await db.collection("teams").doc(teamId).get()).data();
  assert.equal(team.memberInfo[member.uid].role, "viewer");

  assert.equal((await callable("leaveTeam", member.idToken)).status, 200);
  team = (await db.collection("teams").doc(teamId).get()).data();
  assert.deepEqual(team.memberIds, []);
  assert.equal(team.memberInfo[member.uid], undefined);
  assert.equal((await userDoc(member.uid)).teamId, undefined);
});
