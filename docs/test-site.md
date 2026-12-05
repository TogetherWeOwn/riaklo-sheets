# Isolated test site

Use lane key `sheetsmvp` for the first proof. Use a hyphen-free `sheets`-prefixed row slug for each later site so the hourly sweep touches only this app's resources. Give the app and issuer dedicated D1 databases. Keep all routes empty and enable workers.dev only for the web and synthetic core issuer ingress.

Build the API with `worker-build --release -- --locked` in `workers/api`. Build the web bundle with `npm ci` and `npm run build` in `web`. Register the web app as a public client on the lane issuer with the exact `/auth/callback` redirect URI. Use the core issuer staging config, including its rate limiter. Apply the issuer's own migrations. Apply `workers/api/migrations` to the app database.

On the web Worker, set `SHEETS_TEST_ENABLED=true`, `SHEETS_ORIGIN` to the web origin, `CORE_ISSUER` to the test issuer origin, `CORE_CLIENT_ID` to the registered client, `GIT_SHA` to the tested commit, and `CF_WEB_ANALYTICS_TOKEN` to the lane beacon token. Bind `CORE_AUTH` to the issuer and `SHEETS` to the sheet API. Generate a random 32-byte base64url `SHEETS_COOKIE_KEY` Worker secret.

On the API Worker, bind `SHEETS_DB`, enable the same flag, set `CORE_ISSUER` to the same issuer, and set `TEST_LANE` to the lane key. Keep public ingress off. The private service binding accepts a subject only from the web Worker after core verifies the session. Set `KOFRA_ENDPOINT`, `KOFRA_REGION` and `KOFRA_BUCKET` to the customer's staging storage. Set `KOFRA_ACCESS_KEY_ID` and `KOFRA_SECRET_ACCESS_KEY` as Worker secrets scoped to `lanes/<key>/sheets/`.

Run `npx playwright install chromium` in `web`, then run `node tests/test-site-smoke.mjs <web-origin> <issuer-origin> <sha> save`. Supply the opaque synthetic session token on stdin. The run exercises the core callback, edits the grid, checks six formula forms, imports and exports CSV, reloads confirmed saves, and checks stale-save protection and observability. To exercise interrupted saves, add a temporary `BEFORE UPDATE ON sheets` D1 trigger with `SELECT RAISE(ABORT, 'fixture interruption')`, then run the same command with `interrupt`. Drop the trigger and run `recover`.

Each save writes an immutable object and advances its D1 head only if the expected revision matches. Older and unpublished bodies remain within the disposable lane prefix. Before live rollout, add durable retention for superseded and unpublished objects that preserves bodies referenced by in-flight reads. After recording proof, delete the lane's Kofra prefix and all Cloudflare resources. Verify both inventories are empty.

CSV import replaces the editable grid and requires a save to publish it. CSV export downloads the last confirmed revision as calculated values. The saved sheet retains formula text. CSV exports prefix formula-like literal text with an apostrophe to keep it inert in other spreadsheet apps. Importing that CSV preserves the added apostrophe as text.

CI mints a short-lived GitHub App token scoped to contents read on the shared core repository for each Rust and web job. Configure `CORE_APP_CLIENT_ID` and `CORE_APP_PRIVATE_KEY` in both the Actions and Dependabot secret stores.
