// ---------------------------------------------------------------------------
// Stripe Payment Links — LIVE MODE.
//   Pro monthly  $20/mo   |  Pro yearly  $200/yr
//   (Older $14/mo and $120/yr links are retired for new buyers; existing
//    subscribers on those prices keep Pro, see functions/src/billing.ts.)
//   Team monthly $45/mo   |  Team yearly $429/yr  (not for sale yet; the
//   team links below still point at the old $39/$349 prices)
// ---------------------------------------------------------------------------
export const PAYMENT_LINKS = {
  pro_monthly:  "https://buy.stripe.com/28E8wR3W2eTM9yHfv418c0a",
  pro_annual:   "https://buy.stripe.com/dRmfZj5065jcbGP2Ii18c09",
  team_monthly: "https://buy.stripe.com/9B64gBgIO2708uDdmW18c06",
  team_annual:  "https://buy.stripe.com/bJe6oJ64a8voaCLciS18c07",
} as const;

export type PlanPriceKey = keyof typeof PAYMENT_LINKS;

/**
 * Builds the checkout URL for a plan.
 *
 * - client_reference_id = Firebase UID → the webhook uses this to attach the
 *   subscription to the right user doc. Without it the purchase can't be
 *   linked, so we return null and the caller should block checkout.
 * - prefilled_email → locks the checkout email to the account email so the
 *   Stripe customer matches the LiveCue account.
 */
export function buildCheckoutUrl(
  key: PlanPriceKey,
  uid: string,
  email?: string | null
): string | null {
  const base = PAYMENT_LINKS[key];
  if (!base || !uid || !PURCHASABLE.includes(key)) return null;
  const params = new URLSearchParams({ client_reference_id: uid });
  if (email) params.set("prefilled_email", email);
  return `${base}?${params.toString()}`;
}

/** True once real payment links have been pasted in. */
export function paymentsEnabled(): boolean {
  return Object.values(PAYMENT_LINKS).every((url) => url.startsWith("https://"));
}

/** Plans that can be bought today. Team is not for sale yet. */
export const PURCHASABLE: readonly PlanPriceKey[] = ["pro_monthly", "pro_annual"];

/** A plan key from a URL (?plan=...) that may be checked out. */
export function isPlanPriceKey(value: string | null | undefined): value is PlanPriceKey {
  return !!value && (PURCHASABLE as readonly string[]).includes(value);
}
