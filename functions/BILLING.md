# How paid plans work

Stripe is the source of truth. LiveCue never decides a plan from a webhook's
payload. Every path does the same three things (`syncUserFromStripe` in
`src/billing.ts`):

1. Work out which LiveCue user this is about.
2. Ask Stripe for all of that user's subscriptions as they are right now.
3. Write the result to `users/{uid}`.

Running it twice, or in any order, gives the same answer. A missed webhook is
repaired by the next event, by the checkout page, or by the 6-hourly reconcile.

## The flow

| Step | What happens |
| --- | --- |
| Upgrade | Pricing page opens the Stripe Payment Link with `client_reference_id=<uid>` (`src/Config/stripeLinks.ts`). |
| Pay | Stripe creates a customer and subscription. |
| Back in the app | `/checkout-success` calls `syncMyPlan` (with `session_id` when the link's success URL includes it) and listens to the user doc. Pro shows as soon as it is written. |
| Webhook | Any billing event (`checkout.session.completed`, `customer.subscription.*`, `invoice.*`) runs the same sync. Checkout completion alone is enough. |
| In the app | `usePlan` listens to the user doc live, so every screen updates without a refresh. |
| Plan change / cancel in portal | Portal returns to `/settings?billing=updated`, which runs `syncMyPlan`; the webhook does the same. Cancel at period end keeps access until the end date. |
| Payment fails | `past_due` keeps access (Stripe retries the card); `unpaid` / `canceled` / `paused` / `incomplete` remove it. |
| Account deleted | `onAccountDeleted` (auth trigger) cancels the Stripe subscriptions, removes the user from teams and deletes the user doc. Failures are logged to `_billingIssues/{uid}`. |
| Safety net | `reconcileBillingScheduled` runs every 6 hours over every known customer plus anyone who completed checkout in the last 7 days. |

### Finding the user

In order: a user doc whose `stripeCustomerIds` contains the customer, the
`client_reference_id` on the customer's checkout session, then
`metadata.firebaseUID` on the customer. A user can have several customers
(Payment Links create one per checkout); the best live subscription across all
of them wins, and paying twice is reported.

### Fields on `users/{uid}` (server-only, enforced by `firestore.rules`)

`plan`, `planExpiry`, `billingInterval`, `subscriptionStatus`,
`cancelAtPeriodEnd`, `stripeSubscriptionId`, `stripeCustomerId` (the one the
billing portal opens), `stripeCustomerIds` (all of them), `billingReadAt` /
`billingSyncedAt` (so an older Stripe read never overwrites a newer one).
`planOverride` (comp grants) is never touched by Stripe sync.

## Running a reconcile by hand

Signed in as an admin, in the browser console on live-cue.com:

```js
const { getFunctions, httpsCallable } = await import("firebase/functions");
// Dry run: reports what would change, writes nothing
(await httpsCallable(getFunctions(), "adminReconcileBilling")({ days: 45 })).data
// Apply
(await httpsCallable(getFunctions(), "adminReconcileBilling")({ days: 45, dryRun: false })).data
```

## Tests

Both suites run fully offline against the Firebase emulators (`demo-livecue`
project) with an in-memory Stripe (`test/fakeStripe.js`). They never call real
Stripe or Firebase.

```sh
cd functions
npm run test:billing   # sync logic: ordering, duplicates, cancel, teams, reconcile, deletion
npm run test:e2e       # signed webhooks and callables through the Functions emulator
```

Needs Java (for the Firestore emulator) and `firebase-tools`.

## Stripe dashboard settings this relies on

- Webhook endpoint events: `checkout.session.completed`,
  `customer.subscription.created`, `customer.subscription.updated`,
  `customer.subscription.deleted`. Recommended too: `invoice.paid`,
  `invoice.payment_failed`, `customer.subscription.paused`,
  `customer.subscription.resumed`.
- Each Payment Link's success URL:
  `https://live-cue.com/#/checkout-success?session_id={CHECKOUT_SESSION_ID}`
  (works without the `session_id` too, just slightly slower to find).
- Test mode: set `STRIPE_PRO_PRICE_IDS` / `STRIPE_TEAM_PRICE_IDS` in
  `functions/.env.<project>` to the test price ids.
