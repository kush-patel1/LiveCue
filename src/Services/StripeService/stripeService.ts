import { getFunctions, httpsCallable } from "firebase/functions";

/**
 * Opens the Stripe Customer Portal — the one place users manage billing:
 * cancel, switch monthly↔yearly, upgrade/downgrade Pro↔Team, update card,
 * and download invoices. The return URL is fixed server-side.
 */
export async function redirectToCustomerPortal(): Promise<void> {
  const fn = httpsCallable<Record<string, never>, { url: string }>(
    getFunctions(),
    "createPortalSession"
  );
  const { data } = await fn({});
  if (data.url) window.location.href = data.url;
}

/**
 * Asks the server to re-read this user's subscription from Stripe and update
 * their plan now, instead of waiting for a webhook. Pass the checkout session
 * id from the success URL when there is one. Never throws: the webhook and the
 * scheduled reconcile are the backstops.
 */
export async function syncMyPlan(sessionId?: string | null): Promise<{ plan: string } | null> {
  try {
    const fn = httpsCallable<{ sessionId?: string }, { plan: string; status: string | null; result: string }>(
      getFunctions(),
      "syncMyPlan"
    );
    const { data } = await fn(sessionId ? { sessionId } : {});
    return data;
  } catch {
    return null;
  }
}
