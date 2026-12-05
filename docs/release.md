# Sheets release

The production environment accepts only the `main` branch. Its
`SHEETS_PRODUCTION_LIVE` variable starts at `false`. Set it only after
`SUITE-DELETION`, `SUITE-NOTICE`, and `SUITE-SUPPORT-INTAKE` clear the
Privacy & Legal gates and the §2 step 8 reviewer approves the release.
Set `SHEETS_CORE_PROD_LIVE` only after verifying `CORE-PROD`. The current
editor and lifecycle flags remain off. The activation work must wire live
core sign-in, storage and lifecycle before enabling member access. Exercise
the private API through the web service binding on staging before enabling
the editor.

1. Find the successful CI push run for the exact `main` SHA. Dispatch
   `Sheets release` on `main` with `target=test` and that `ci_run`. The
   run provisions a fresh workers.dev ingress, private API and migrated D1,
   checks the revision, RUM markup and visible error request ID, and verifies
   cleanup. A staging Web Analytics token is optional for the markup smoke.
   Use a registered site token to verify analytics ingestion.
2. Fill in the release evidence in the T3 thread. The production environment
   supplies `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`,
   `CF_WEB_ANALYTICS_TOKEN`, and the existing `SHEETS_PRODUCTION_D1_ID`
   variable. The token for Cloudflare API access needs Workers, Custom Domains
   and D1 permissions.
3. After the launch gates clear, dispatch `target=production` on `main`
   with the same `ci_run`, successful `staging_run`, and `release_record`
   thread link. The workflow compares the artifact digest, applies the D1
   migrations, deploys the private API, then attaches the web Custom Domain.
   It verifies the revision, public HTML, RUM markup and a visible error ID.
   Keep the dispatch flag enabled for this approved release only. Return it
   to `false` when the run finishes. The flag gates dispatch independently
   of the deployed route.
4. Watch health and errors for at least 30 minutes and through the first
   scheduled invocation. Verify the browser beacon and correlate a synthetic
   error ID and Ray ID with Workers Logs and Traces. Record the outcome.

## §2 step 8 evidence

| Step | Record in the release thread |
| --- | --- |
| 8a | Exact main SHA, green CI run, tier review approvals |
| 8b | Test release run, artifact SHA-256, staging smoke, logs, traces and analytics acceptance |
| 8c | Active writers and bindings, plus resolutions of recovery unknowns |
| 8d | D1 backup or Time Travel bookmark, restore rehearsal or first-release empty readback, previous Worker versions and rollback plan |
| 8e | Release reviewer approval and Privacy & Legal and core launch gate evidence |
| 8f | Protected deploy run, revision readback, 30-minute watch and first scheduled result |

## Rollback

Stop ingress by removing the web Custom Domain in Cloudflare and check the
host can no longer reach the Worker. Switch off `SHEETS_PRODUCTION_LIVE` and
keep D1 intact. For a first release, this is the rollback.

For subsequent releases, record both prior Worker versions before deploying.
If the schema is incompatible, follow the approved D1 restore plan before
serving the previous version. For a compatible schema, re-run the previous
protected production release with the dispatch flag enabled for the recovery.
The original run is pinned to its own main SHA and staged digest. If either
artifact has expired, revert the release change on `main`, stage the resulting
green build, and dispatch the protected production workflow on that SHA. Confirm
the expected revision and support pages and watch the error rate.

If a test workflow is interrupted, wait for the run to end before using the
staging credential to sweep its site. Use the site key from the run ID.

```sh
python3 .github/scripts/test_site_sweep.py --project riaklo --key-prefix sheets --only sheetsrelease<RUN_ID> --idle-hours 0 --max-hours 0 --apply
```

Keep `REVISION_BYTES_ENABLED=false` in the checked-in profiles. Apply the additive revision body migration before deploying the Worker. If a later rollout enables optimized writes, retain this release or a later reader-capable API for rollback. Turning the flag off restores raw writes while preserving reads of compressed and shared revisions. Historical raw bodies remain readable.
