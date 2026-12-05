# Engineering Guidelines

## Production facts

> Each fact cites its source on main. Update the cited fact in the same PR that changes its source.

- **Hosting/runtime** uses a SvelteKit Cloudflare web Worker and a Rust wasm32 API Worker. [`web/wrangler.toml:2`] `main = "worker.ts"` [`workers/api/wrangler.toml:2`] `main = "build/index.js"`
- **Sheet storage** uses the tagged shared Kofra S3 client for bounded JSON snapshots and D1 for ownership, the committed revision and save time. [`workers/api/Cargo.toml`] `tag = "kofra-s3-v0.1.0"` [`workers/api/migrations/0001_sheets.sql`] `CREATE TABLE sheets`
- **Availability** defaults to flag off. Both Workers ship with workers.dev, preview URLs and routes off. Isolated test-site deploys enable workers.dev only on the web ingress and use a private service binding for storage. [`web/wrangler.toml:4`] `workers_dev = false` [`web/wrangler.toml:27`] `SHEETS_TEST_ENABLED = "false"` [`workers/api/wrangler.toml:4`] `workers_dev = false`
- **Observability** uses Cloudflare Web Analytics on HTML responses, request IDs on errors and Workers Logs and Traces. [`web/worker.ts`] `CF_WEB_ANALYTICS_TOKEN` [`web/wrangler.toml`] `redact_query_string = true` [`workers/api/wrangler.toml`] `[observability.traces]`
- **Test sites** use an hourly deterministic sweep restricted to this app's row-slug prefix. [`.github/workflows/test-site-sweep.yml`] `--project riaklo --key-prefix sheets --apply`
- **Production target** keeps the checked-in profiles private. The protected release workflow adds the web Custom Domain only after both production flags are enabled. The API remains private with D1 bound. [`web/wrangler.toml`] `SHEETS_ORIGIN = "https://sheets.riaklo.com"` [`workers/api/wrangler.toml`] `[[env.production.d1_databases]]` [`.github/workflows/sheets-release.yml`] `SHEETS_PRODUCTION_LIVE`
- **Release artifacts** contain both Workers, web assets and D1 migrations. The main release checks green CI on the exact commit and matches the staging digest before applying migrations. [`.github/workflows/ci.yml`] `Package and validate the Worker release bundle` [`.github/workflows/sheets-release.yml`] `Match the candidate to the staged bundle`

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
