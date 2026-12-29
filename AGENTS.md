# Riaklo Sheets

- Merging to `main` deploys production at once, D1 migrations included. There is no staging step.
- D1 migrations are additive first. Drop or rename only in a later release. Never edit an applied migration.
- Production is dormant until the `production` environment sets `SHEETS_PRODUCTION_LIVE=true` and `SHEETS_CORE_PROD_LIVE=true`. `REVISION_COMPACTION_ENABLED` and `REVISION_BYTES_ENABLED` stay `false`. Never enable production from a branch or a test.
- Never go back to a build whose `kofra-s3` client does not sign `cache-control`, such as the `kofra-s3-v0.1.0` tag. With storage on, the deploy stays green while every save and every open of a saved sheet fails. Do not revert the pin or promote an older Worker version without the checks in [Rollback](docs/operations/production-release.md#rollback).
- Never lose a confirmed save. A save writes an immutable Kofra object first and moves the D1 head only on the expected revision.
- Test with synthetic members and files only, never with production sign-in, APIs or member data.
- Accounts, billing, entitlements and the shared shell are decided in TogetherWeOwn/riaklo. Change them there first, then move the pin here.
- The API trusts only the web Worker's binding.
- Direction: fast, cheap, WCAG 2.2 AA in light and dark, Cloudflare Web Analytics on every page, a request ID on every error page.
