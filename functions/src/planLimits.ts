import * as functions from "firebase-functions";
import * as admin from "firebase-admin";

// ---------------------------------------------------------------------------
// Server-side free-plan limits.
//
// The app checks these limits in usePlan before it creates a project or a cue,
// but a client can skip that check and write through the Firebase SDK directly.
// Firestore rules cannot count documents, so these triggers are the backstop:
// when a new project or cue takes its owner past the plan's cap, it is deleted.
// Normal use through the app never hits this, because the app blocks the
// create first.
//
// Keep MAX_PROJECTS / MAX_CUES in step with src/Config/planLimits.ts, and
// resolvePlan in step with usePlan.ts.
// ---------------------------------------------------------------------------

type Plan = "free" | "pro" | "team";

const MAX_PROJECTS: Record<Plan, number> = { free: 1, pro: -1, team: -1 };
const MAX_CUES: Record<Plan, number> = { free: 5, pro: -1, team: -1 };

// Same grace window as usePlan.ts: a paid plan whose expiry lapsed more than
// three days ago counts as free (safety net if a Stripe webhook was missed).
const EXPIRY_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

function isPlan(v: unknown): v is Plan {
  return v === "free" || v === "pro" || v === "team";
}

/** Mirrors usePlan: planOverride wins, then team membership, then the Stripe plan. */
export function resolvePlan(user: admin.firestore.DocumentData | undefined): Plan {
  if (!user) return "free";
  if (isPlan(user.planOverride)) return user.planOverride;
  if (user.teamId) return "team";
  const plan: Plan = isPlan(user.plan) ? user.plan : "free";
  if (plan !== "free" && user.planExpiry) {
    const expiry = new Date(user.planExpiry).getTime();
    if (!Number.isNaN(expiry) && Date.now() > expiry + EXPIRY_GRACE_MS) return "free";
  }
  return plan;
}

async function planForUser(uid: string): Promise<Plan> {
  if (!uid) return "free";
  const snap = await admin.firestore().collection("users").doc(uid).get();
  return resolvePlan(snap.data());
}

/** The plan that governs a project: an existing team means "team", else the owner's plan. */
async function planForProject(project: admin.firestore.DocumentData): Promise<Plan> {
  if (project.teamId) {
    const team = await admin.firestore().collection("teams").doc(String(project.teamId)).get();
    if (team.exists) return "team";
  }
  return planForUser(String(project.owner ?? ""));
}

export const enforceProjectLimit = functions.firestore
  .document("projects/{projectId}")
  .onCreate(async (snap) => {
    const project = snap.data();
    const owner = String(project.owner ?? "");
    const plan = await planForProject(project);
    const max = MAX_PROJECTS[plan];
    if (max === -1) return;

    const count = (await admin.firestore().collection("projects")
      .where("owner", "==", owner).count().get()).data().count;
    if (count <= max) return;

    functions.logger.warn("enforceProjectLimit: deleting project over plan limit", {
      projectId: snap.id, owner, plan, count, max,
    });
    await snap.ref.delete();
  });

export const enforceCueLimit = functions.firestore
  .document("cues/{cueId}")
  .onCreate(async (snap) => {
    const projectId = String(snap.data().projectRef ?? "");
    if (!projectId) return;
    const projectSnap = await admin.firestore().collection("projects").doc(projectId).get();
    if (!projectSnap.exists) return; // rules already require a real project

    const plan = await planForProject(projectSnap.data()!);
    const max = MAX_CUES[plan];
    if (max === -1) return;

    const count = (await admin.firestore().collection("cues")
      .where("projectRef", "==", projectId).count().get()).data().count;
    if (count <= max) return;

    functions.logger.warn("enforceCueLimit: deleting cue over plan limit", {
      cueId: snap.id, projectId, plan, count, max,
    });
    await snap.ref.delete();
  });
