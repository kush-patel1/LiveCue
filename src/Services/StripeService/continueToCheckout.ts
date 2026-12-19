import { getDoc } from "firebase/firestore";
import { db, doc } from "../../Backend/firebase";
import { buildCheckoutUrl, isPlanPriceKey, paymentsEnabled } from "../../Config/stripeLinks";
import { track } from "../../utils/analytics";

/**
 * After sign-up or log-in that started from a "Buy" button (?plan=pro_monthly
 * etc.), send the person straight on to Stripe checkout instead of the
 * dashboard. Returns the in-app path to go to instead, or null when the
 * browser is already on its way to Stripe.
 *
 * Someone who already has a subscription goes to Settings (billing portal)
 * rather than buying a second one.
 */
export async function continueToCheckout(
  plan: string | null,
  uid: string,
  email: string | null,
  fallbackPath: string,
): Promise<string | null> {
  if (!isPlanPriceKey(plan) || !paymentsEnabled()) return fallbackPath;
  try {
    const snap = await getDoc(doc(db, "users", uid));
    if (snap.data()?.stripeSubscriptionId) return "/settings";
  } catch { /* new account or transient read error: carry on to checkout */ }
  const url = buildCheckoutUrl(plan, uid, email);
  if (!url) return fallbackPath;
  track("begin_checkout", { plan });
  window.location.href = url;
  return null;
}
