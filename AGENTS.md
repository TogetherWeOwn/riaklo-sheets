# Engineering Guidelines

## Production facts

> Each fact cites its source on main. Update the cited fact in the same PR that changes its source.

- **Hosting/runtime** uses a SvelteKit Cloudflare web Worker and a Rust wasm32 API Worker. [`web/wrangler.toml:2`] `main = "worker.ts"` [`workers/api/wrangler.toml:2`] `main = "build/index.js"`
- **Sheet storage** uses the tagged shared Kofra S3 client for bounded JSON snapshots and D1 for ownership, the committed revision and save time. [`workers/api/Cargo.toml`] `tag = "kofra-s3-v0.1.0"` [`workers/api/migrations/0001_sheets.sql`] `CREATE TABLE sheets`
- **Availability** defaults to flag off. Both Workers ship with workers.dev, preview URLs and routes off. Isolated test-site deploys enable workers.dev only on the web ingress and use a private service binding for storage. [`web/wrangler.toml:4`] `workers_dev = false` [`web/wrangler.toml:27`] `SHEETS_TEST_ENABLED = "false"` [`workers/api/wrangler.toml:4`] `workers_dev = false`
- **Release controls** default to off for both local and production web profiles. [`web/wrangler.toml`] `SHEETS_ENROLLMENT_PAUSED = "false"` [`web/wrangler.toml`] `SHEETS_READ_ONLY = "false"`
- **Observability** uses Cloudflare Web Analytics on HTML responses, request IDs on errors and Workers Logs and Traces. [`web/worker.ts`] `CF_WEB_ANALYTICS_TOKEN` [`web/wrangler.toml`] `redact_query_string = true` [`workers/api/wrangler.toml`] `[observability.traces]`
- **Test sites** use an hourly deterministic sweep restricted to this app's row-slug prefix. [`.github/workflows/test-site-sweep.yml`] `--project riaklo --key-prefix sheets --apply`
- **Production target** keeps the checked-in profiles private. The protected release workflow adds the web Custom Domain only after both production flags are enabled. The API remains private with D1 bound. [`web/wrangler.toml`] `SHEETS_ORIGIN = "https://sheets.riaklo.com"` [`workers/api/wrangler.toml`] `[[env.production.d1_databases]]` [`.github/workflows/sheets-release.yml`] `SHEETS_PRODUCTION_LIVE`
- **Release artifacts** contain both Workers, web assets and D1 migrations. The main release checks green CI on the exact commit and matches the staging digest before applying migrations. [`.github/workflows/ci.yml`] `Package and validate the Worker release bundle` [`.github/workflows/sheets-release.yml`] `Match the candidate to the staged bundle`

The [reliability runbook](docs/reliability.md) covers the public probes, signed-in 5xx alerts and readout.

## What this project is

The spreadsheet editor, a private app repository on the shared core. Operator is TWO Gaming LLC. Work is tracked in the Riaklo queue under the T3 handoff progress directory.

## Rules

- **Rename-proof:** read all application branding from `APP_NAME`. Keep deployment identifiers in Wrangler config.
- **Public pages stay public:** reserve Cloudflare Access for admin surfaces.
- **Observability:** enable Cloudflare Web Analytics on every HTML page and Workers Logs and Traces on deployed Workers. Show a request ID for every user-visible error. Keep body text and session material out of logs.
- **Decision models first:** AI steps call a decision model before a heavier model.
- **Member data:** the lead requests the Privacy & Legal Officer's check through the queue before go-live.
- **Storage:** all member sheet snapshots live on Kofra S3 through the tagged shared client. Keep metadata in D1.
- **Secrets:** store credentials in Worker secrets. Never commit them.
- **Core first:** use the pinned shared shell, tagged Rust dependency and core OIDC protocol. Keep each app repository private. No README.md.

## Engineering discipline

- Follow the T3 working model for reviews and the release gate. Run scoped pre-push checks and let CI run the full configured suite.
- Run `cargo fmt --all --check`, Rust clippy and tests, the wasm32 Worker build, and the web typecheck and build. Keep CI concurrency cancellation enabled.
- Keep this slice on isolated synthetic workers.dev sites. The [release runbook](docs/release.md) has the rollout gates, evidence fields and rollback steps.

## Sheets release and rollback

- Release from green main using the protected workflow and the [production release record](docs/release.md). Record the tested SHA, test-site proof, staging smoke, backup and rollback evidence, and release reviewer approval. The lead obtains the Privacy & Legal Officer's check before member data goes live. Shared core and the live editor bindings must clear their release gates first.
- Keep `SHEETS_ENROLLMENT_PAUSED=false` and `SHEETS_READ_ONLY=false` in the normal web Worker profile. Deploy the private API with migration `0004_admissions.sql` before the matching web Worker. The migration carries forward saved-item owners, and the pause check also recognizes items saved during a rolling deployment. Earlier sessions remain usable. Run normal sign-in before testing a pause for accounts that had never saved.
- Before a release, use a fresh workers.dev site with the [synthetic test setup](docs/test-site.md). With both switches off, sign in with a synthetic account, create a sheet, reload it and download CSV and JSON with formula source. Force a sign-in or storage failure and check the failing step, request ID and retry. Remove the failure and confirm the retry succeeds. Record the request IDs, exported-content checks and exact SHA on the PR, then sweep the site's Workers, databases and synthetic storage and verify their absence.
- To pause admissions, configure `SHEETS_ENROLLMENT_PAUSED=true` on the web Worker and deploy the validated build through the release gate. A fresh core account should see the sign-in failure and retry action. Sign in again as an admitted account and confirm that a session opened before the change still works. This switch gates admission to this app after core sign-in. Core manages creation of shared accounts.
- For a write regression, set `SHEETS_READ_ONLY=true` on the web Worker and pause enrollment if needed. Confirm that create, save, import and delete are refused, including submissions from a tab opened before the rollout. Confirm an existing member can open the same revision and export CSV and JSON with formula source. Requests already admitted by the old version can finish during rollout. Keep D1, the private API, Kofra storage and cookie secrets in place, and allow scheduled retention and account closure processing to finish.
- Watch health, request errors and the first scheduled invocation under §2 step 8. If the current build cannot serve reads, promote the last reviewed read-capable web and API pair that implements both switches. Verify it supports the current schema and deploy it with both switches enabled. For the first release, withdraw the hostname through the production runbook if the switches must stay enforced. The previous web and API builds can be rolled back together against the additive schema if the release gate approves reopening. Roll back the web first, then the API. The new web build needs the API admission endpoint to complete sign-in. After the fix passes staging, reopen writes first, verify the saved content and reopen enrollment separately. Record the final flag values and smoke results.
