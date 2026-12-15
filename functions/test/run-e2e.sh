#!/usr/bin/env bash
# Starts the Auth, Firestore and Functions emulators (offline demo project)
# with fake Stripe credentials, runs test/e2e.test.js, and cleans up.
# Never touches real Stripe or Firebase: the project id starts with "demo-"
# and the Stripe client is pointed at a local fake (FUNCTIONS_EMULATOR only).
set -euo pipefail
cd "$(dirname "$0")/.."
FN_DIR="$(pwd)"
for f in .secret.local .env.local; do
  if [ -e "$f" ]; then echo "functions/$f already exists; move it aside before running e2e tests" >&2; exit 1; fi
done
trap 'rm -f "$FN_DIR/.secret.local" "$FN_DIR/.env.local"' EXIT
cat > .secret.local <<'S'
STRIPE_SECRET_KEY=sk_test_fake
STRIPE_WEBHOOK_SECRET=whsec_e2e_test_only
RESEND_API_KEY=re_test_fake
S
cat > .env.local <<'S'
STRIPE_API_HOST=127.0.0.1:12111
STRIPE_PRO_PRICE_IDS=price_test_pro_m,price_test_pro_y
STRIPE_TEAM_PRICE_IDS=price_test_team_m,price_test_team_y
S
npm run build
FIREBASE="${FIREBASE:-npx firebase}"
cd ..
$FIREBASE emulators:exec --only auth,firestore,functions --project demo-livecue \
  "cd functions && node --test --test-concurrency=1 test/e2e.test.js"
