# Sheets production release

The production environment accepts only the `main` branch, and every merge to
`main` deploys it (see [03_release.md](./03_release.md)). Its
`SHEETS_PRODUCTION_LIVE` variable starts at `false`, so those deploys stop at
the launch-flag check and ship nothing. Set it only after `SUITE-DELETION`,
`SUITE-NOTICE`, and `SUITE-SUPPORT-INTAKE` clear the Privacy & Legal gates.
Set `SHEETS_CORE_PROD_LIVE` only after verifying `CORE-PROD`. The current
editor and lifecycle flags remain off. The activation work must wire live
core sign-in, storage and lifecycle before enabling member access. Exercise
the private API through the web service binding on a `preview` site before
enabling the editor.

1. A `preview` PR is the staging step. Its site is the bundle CI checked on a
   fresh `sheetspr<N>` lane (`deploy_sheets.py test`). The run provisions a
   fresh workers.dev ingress, private API and migrated D1, and checks the
   revision, RUM markup and visible error request ID. A staging Web Analytics
   token is optional for the markup smoke. Use a registered site token to
   verify analytics ingestion.
2. The production environment supplies `CLOUDFLARE_ACCOUNT_ID`,
   `CLOUDFLARE_API_TOKEN`, `CF_WEB_ANALYTICS_TOKEN`, and the existing
   `SHEETS_PRODUCTION_D1_ID` variable. The token for Cloudflare API access
   needs Workers, Custom Domains and D1 permissions.
3. Once the launch gates clear, set both flags to `true`. The next deploy of
   `main` (a merge, or **Deploy production** run on `main`) checks both flags,
   applies the D1 migrations, deploys the private API, then attaches the web
   Custom Domain. It verifies the revision, public HTML, RUM markup and a
   visible error ID.
4. Watch health and errors for at least 30 minutes and through the first
   scheduled invocation. Verify the browser beacon and correlate a synthetic
   error ID and Ray ID with Workers Logs and Traces.

## Rollback

Stop ingress by removing the web Custom Domain in Cloudflare and check the
host can no longer reach the Worker. Switch off `SHEETS_PRODUCTION_LIVE` and
keep D1 intact. For a first release, this is the rollback.

For later releases, note both prior Worker versions before relying on a
deploy. A migration only adds (see [03_release.md](./03_release.md)), so the
previous Worker keeps working against the new schema. Merge a revert, or run
**Deploy production** on `main` once the revert is there, and confirm the
expected revision and support pages and watch the error rate.

If a preview deploy is interrupted, delete its site after the run ends
(`PR_NUMBER` is the pull request number):

```sh
python3 .github/scripts/test_site_sweep.py --project riaklo --key-prefix sheets --only ts-riaklo-sheetspr<PR_NUMBER> --delete-site --apply
```

Keep `REVISION_BYTES_ENABLED=false` in the checked-in profiles. Apply the additive revision body migration before deploying the Worker. If a later rollout enables optimized writes, retain this release or a later reader-capable API for rollback. Turning the flag off restores raw writes while preserving reads of compressed and shared revisions. Historical raw bodies remain readable.
