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

### Never go back to an unsigned storage client

Workers adds a `cache-control` header to storage requests, and Kofra refuses it
unless the client signed it. With storage on, a build with an unsigned client
still deploys green, and then every save and every open of a saved sheet fails.
The release smoke never opens a saved sheet, so it does not notice. The
`kofra-s3-v0.1.0` tag is unsigned.

Do not merge a revert that moves the `kofra-s3` pin back, do not pin a core commit
that dropped the signing, and do not promote an older Worker version built with
either.

Every save, open and delete of a sheet is an ordinary request, which the core client
signs and sends itself. Check it at the exact commit you would release or roll back
to. For a rollback, that is the full commit both versions name in `GIT_SHA`.

- **Pinned core client.** Run this in the Sheets checkout. It must print one entry
  whose `source` is TogetherWeOwn/riaklo. The core commit is the 40 characters after
  `#`.

  ```sh
  git grep -A 2 'name = "kofra-s3"' <sheets-commit> -- Cargo.lock
  ```
- **Sheets uses that client.** Run this in the Sheets checkout. It must print live
  code that calls `Client::new(` in a file that imports `Client` and
  `WorkersTransport` from `kofra_s3`, and that calls `.put(`, `.get(`, `.list(` and
  `.delete(` on that client. These checks do not cover a `presign` call, so one here
  is a failure.

  ```sh
  git grep -n -A 1 -E 'use kofra_s3|Client::new|presign|storage\(env\)|\.client\b' <sheets-commit> -- workers/api/src
  ```
- **Ordinary requests.** Run both in a checkout of TogetherWeOwn/riaklo. The first
  must print one function, and these steps must always run, in this order. It sets
  `header::CACHE_CONTROL` to `NO_STORE` on `request`, `signing::sign_request(` signs
  that `request`, and `.transport` sends that same `request`. A header set after the
  signing is unsigned. The second must print `NO_STORE` as `"no-store"` and a
  `self.send(` call after every `pub async fn`. Otherwise an operation can skip the
  first function.

  ```sh
  git show <core-commit>:crates/kofra-s3/src/lib.rs | sed -n '/async fn send(/,/^    }/p'
  git grep -n -E 'const NO_STORE|pub async fn |self\.send\(' <core-commit> -- crates/kofra-s3/src/lib.rs
  ```

The commit passes only when every check does. A function name or a comment proves
nothing. No output, an error, another call, a line that is commented out or a result
you cannot read clearly is a failure. Do not release that commit or roll back to it.

### Fix forward

Prefer this while members can still work. Merge the fix, or a revert that leaves
the storage client alone and passes every check above. The deploy rebuilds both
Workers from that commit. To redeploy the current commit without a merge, run
**Deploy production** on `main`.
Confirm the expected revision and support pages and watch the error rate.

### Before you withdraw or roll back

Both take Sheets away from every member, including those who can still work.
Change nothing until the release thread holds both of these for this release:

- **Evidence that it harms members now**, such as saves or opens that fail, lost
  work, or a sheet shown to the wrong person. Record request IDs from Logs or
  Traces, or the same failure reproduced on the production site with a test
  account. Never record member content.
- **The Release Reviewer's approval of the exact step**, either to withdraw this
  release or to roll it back to a named pair. Approval of one does not cover the
  other.

Missing or unclear history is not evidence of harm. That includes an incomplete
release record, a failed, cancelled or missing deploy run, a version without
`GIT_SHA`, and a version list that shows no earlier release. If that is all you
have, leave the hostname, both Workers and `SHEETS_PRODUCTION_LIVE` as they are,
and give what you found to the Release Reviewer.

With both recorded, and for a rollback only once step 1 below has found the pair,
set `SHEETS_PRODUCTION_LIVE` to `false` and wait for any running deploy to end.
Otherwise the next merge puts `main` back and attaches the hostname again. Keep
both Workers, their versions and D1.

### Withdraw a first release

Do this only with the evidence and approval above, and only when leaving the
release up until the fix lands is worse for members than taking it down. Being a
first release is not a reason to withdraw, and finding no earlier pair does not
prove that this is one.

The first release with the signed client has no earlier pair to go back to. Detach
the public hostname from the web Worker in the Cloudflare dashboard (Workers →
sheets-web → Domains). Read back that the mapping is gone and that the hostname no
longer reaches the Worker.

Then fix forward. Merge the fix, check that nothing else uses the hostname,
because the deploy takes it from another Worker or DNS record without asking, set
`SHEETS_PRODUCTION_LIVE` to `true` and run **Deploy production** on `main`. It
attaches the hostname again.

### Roll the web and API Workers back as a pair

Do this only when members cannot work, the fix has to wait, and you have the
evidence and approval above.

1. Find the last good version of each Worker in the release record or with
   `versions list`. In the JSON, `GIT_SHA` names the commit it was built from. Both
   versions must name the same commit, and that commit must pass every check above.
   A missing, mismatched or unclear result fails it. API versions from before
   releases recorded it have none. Do not guess their commit, and do not use them.
   If you do not find such a pair, stop here and change nothing. That is not a
   reason to withdraw.

   ```sh
   npx wrangler versions list --name sheets-web
   npx wrangler versions view <version-id> --name sheets-web --json
   npx wrangler versions list --name sheets-api
   npx wrangler versions view <version-id> --name sheets-api --json
   ```
2. Detach the hostname as for a first release and wait until it no longer answers.
   The Workers change one after the other, and members must not reach a mixed
   pair.
3. Roll both back.

   ```sh
   npx wrangler rollback <api-version-id> --name sheets-api
   npx wrangler rollback <web-version-id> --name sheets-web
   ```
4. Run `npx wrangler deployments list --name <worker>` for both and check that the
   newest deployment serves the chosen version at 100%.
5. Attach the hostname to `sheets-web` again. The pages must answer with that
   commit in `X-App-Revision`. That header covers only the web Worker, so rely on
   step 1 for the API. If it keeps answering with an error or another commit,
   detach it again under the same approval and fix forward.
6. Keep `SHEETS_PRODUCTION_LIVE` at `false` until the fix is on `main`, because
   the next deploy ships `main`.

Migrations only add (see [03_release.md](./03_release.md)), so an earlier pair
runs on the current D1 schema.

### Preview sites

If a preview deploy is interrupted, delete its site after the run ends
(`PR_NUMBER` is the pull request number):

```sh
python3 .github/scripts/test_site_sweep.py --project riaklo --key-prefix sheets --only ts-riaklo-sheetspr<PR_NUMBER> --delete-site --apply
```

Keep `REVISION_BYTES_ENABLED=false` in the checked-in profiles. Apply the additive revision body migration before deploying the Worker. If a later rollout enables optimized writes, retain this release or a later reader-capable API for rollback. Turning the flag off restores raw writes while preserving reads of compressed and shared revisions. Historical raw bodies remain readable.
