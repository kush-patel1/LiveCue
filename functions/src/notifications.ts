import * as functions from "firebase-functions";
import * as admin from "firebase-admin";

// ---------------------------------------------------------------------------
// Support notifications, sent through Resend (same setup as the branded
// password-reset email).
//
// - notifyContactMessage: emails the support inbox when someone sends the
//   contact form, with Reply-To set to the sender so you can answer directly.
// - clientErrorDigest: once a day, emails a summary of errors the app reported
//   from people's browsers (see src/utils/errorReporting.ts), then deletes
//   reports older than 30 days.
//
// Both do nothing (and log why) if RESEND_API_KEY is not set.
// ---------------------------------------------------------------------------

const SUPPORT_INBOX = process.env.SUPPORT_INBOX || "contact@live-cue.com";
const FROM_ADDRESS = "LiveCue <noreply@live-cue.com>";
const ERROR_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Contact form flood limits. Past these, messages are still saved (read them
// in the Firebase console) but no email is sent, so a bot can't fill the inbox
// or burn through the Resend quota.
const CONTACT_MAX_PER_SENDER_PER_HOUR = 3;
const CONTACT_MAX_PER_HOUR = 30;

export function escapeHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const EMAIL_RE = /^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/;

async function send(msg: { subject: string; html: string; replyTo?: string }): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    functions.logger.warn("RESEND_API_KEY not set; support email not sent", { subject: msg.subject });
    return false;
  }
  const { Resend } = await import("resend");
  await new Resend(apiKey).emails.send({
    from: FROM_ADDRESS,
    to: SUPPORT_INBOX,
    subject: msg.subject,
    html: msg.html,
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
  });
  return true;
}

export function contactEmail(m: admin.firestore.DocumentData): { subject: string; html: string; replyTo?: string } {
  const name = [m.firstName, m.lastName].filter(Boolean).join(" ") || "Someone";
  const email = String(m.email ?? "").trim();
  const subject = `Contact form: ${String(m.subject || "(no subject)").slice(0, 120)} (from ${name})`
    .replace(/[\r\n]+/g, " ");
  const row = (k: string, v: unknown) =>
    `<tr><td style="padding:4px 12px 4px 0;color:#666">${k}</td><td style="padding:4px 0">${escapeHtml(v) || "-"}</td></tr>`;
  const html = `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:14px;color:#111">
<table>${row("Name", name)}${row("Email", email)}${row("Event type", m.eventType)}${row("Signed-in user", m.fromUid)}${row("Sent", m.createdAt)}</table>
<p style="white-space:pre-wrap;border-left:3px solid #578493;padding-left:12px">${escapeHtml(m.message)}</p>
<p style="color:#666">Reply to this email to answer ${escapeHtml(name)} directly.</p></div>`;
  return { subject, html, ...(EMAIL_RE.test(email) ? { replyTo: email } : {}) };
}

/** Why a contact message should not be emailed, or null if it should. */
export async function contactThrottleReason(
  db: admin.firestore.Firestore, email: string, selfId: string, now = Date.now(),
): Promise<string | null> {
  const since = new Date(now - 60 * 60 * 1000).toISOString();
  const recent = await db.collection("contactMessages").where("createdAt", ">=", since).get();
  const others = recent.docs.filter((d) => d.id !== selfId);
  if (others.length >= CONTACT_MAX_PER_HOUR) return "hourly-limit";
  const sender = email.trim().toLowerCase();
  const fromSender = others.filter((d) => String(d.data().email ?? "").trim().toLowerCase() === sender);
  if (sender && fromSender.length >= CONTACT_MAX_PER_SENDER_PER_HOUR) return "sender-limit";
  return null;
}

export const notifyContactMessage = functions
  .runWith({ secrets: ["RESEND_API_KEY"] })
  .firestore.document("contactMessages/{id}")
  .onCreate(async (snap) => {
    const m = snap.data();
    const reason = await contactThrottleReason(admin.firestore(), String(m.email ?? ""), snap.id);
    if (reason) {
      functions.logger.warn("notifyContactMessage: not emailed", { id: snap.id, reason });
      await snap.ref.update({ notifySkipped: reason });
      return;
    }
    const sent = await send(contactEmail(m));
    if (sent) await snap.ref.update({ notifiedAt: new Date().toISOString() });
  });

export const clientErrorDigest = functions
  .runWith({ secrets: ["RESEND_API_KEY"] })
  .pubsub.schedule("every day 08:00")
  .timeZone("America/New_York")
  .onRun(async () => {
    const db = admin.firestore();
    const now = Date.now();
    const since = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    const recent = await db.collection("clientErrors").where("at", ">=", since).get();

    if (!recent.empty) {
      const groups = new Map<string, { count: number; users: Set<string>; url: string; stack: string }>();
      recent.forEach((d) => {
        const e = d.data();
        const key = String(e.message ?? "").slice(0, 300);
        const g = groups.get(key) ?? { count: 0, users: new Set<string>(), url: String(e.url ?? ""), stack: String(e.stack ?? "") };
        g.count++;
        if (e.uid) g.users.add(String(e.uid));
        groups.set(key, g);
      });
      const rows = [...groups.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 25).map(([msg, g]) =>
        `<li style="margin-bottom:14px"><b>${g.count}×</b> ${escapeHtml(msg)}<br><span style="color:#666">${g.users.size} signed-in user(s) · ${escapeHtml(g.url)}</span>` +
        `<pre style="font-size:11px;color:#555;white-space:pre-wrap">${escapeHtml(g.stack.slice(0, 600))}</pre></li>`).join("");
      await send({
        subject: `LiveCue: ${recent.size} app error(s) in the last 24 hours`,
        html: `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:14px"><ul>${rows}</ul></div>`,
      });
    }

    const old = await db.collection("clientErrors").where("at", "<", new Date(now - ERROR_RETENTION_MS).toISOString()).limit(500).get();
    const batch = db.batch();
    old.forEach((d) => batch.delete(d.ref));
    if (!old.empty) await batch.commit();
  });
