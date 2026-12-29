# Release runbook

How Riaklo Sheets ships. Every merge to `main` deploys production; release tags only record what is live.

## Production

`.github/workflows/deploy-production.yml` runs on every push to `main`: it builds the bundle, applies the D1 migrations, deploys the private API, then attaches the web Custom Domain, and posts a `deploy / production` commit status. There is no approval, staging step, or schedule in front of it. A newer merge waits behind a running deploy and replaces any older waiting one, so the latest `main` is always the one that deploys.

- **Migrations** run in the deploy, so a migration must leave the release that is still running working. Add first, remove later: a PR that drops or renames a table or column, or adds a `NOT NULL` column without a `DEFAULT`, fails the `Migrations` check. Remove something only in a release after the one that stopped using it, and say so with `-- contract: <that release>` in the migration.
- **Launch flags** stay off until they are cleared: `deploy_sheets.py production` refuses to deploy unless the production environment sets `SHEETS_PRODUCTION_LIVE` and `SHEETS_CORE_PROD_LIVE` to `true`. While either is `false`, each merge's deploy fails at that check before anything ships.
- **After a deploy**, watch errors and health. Fix forward, or merge a revert that leaves the storage client alone and passes the [storage checks](./production-release.md#never-go-back-to-an-unsigned-storage-client). Never revert the `kofra-s3` pin to an unsigned client, because every save and every open of a saved sheet fails while the deploy stays green. [Rollback](./production-release.md#rollback) says how to withdraw a first release and how to go back to an earlier pair of Workers. Both need evidence that members are harmed and the Release Reviewer's approval. A missing or unclear release record is neither, so change nothing on that alone. `workflow_dispatch` on `main` redeploys the current commit, for example after changing a variable or secret.
- **Environments.** `production` admits only `main` and has no reviewers or wait timer. `staging` holds the workers.dev test-site credentials and admits only `main`; previews deploy from main's workflow, so a PR's code runs only in CI (no deploy secrets) and, as a built Worker, on its own preview site, never with the staging credentials.

## Previews

Label a same-repository PR `preview` to deploy its bundle to `ts-riaklo-sheetspr<N>` on workers.dev (`preview.yml`). The deploy ships the bundle CI built for the PR's current commit, so it appears once CI passes; every push redeploys it from scratch and the workflow comments the URL. Removing the label or closing the PR deletes it (`preview-cleanup.yml`), and a daily run retries failed deletions. After reopening a PR, add the label again to get its preview back; if the old label is still there, remove it first. The hourly `test-site-sweep` also deletes a preview after 24 hours without a push; the next push brings it back. A branch with two open PRs gets no new preview, because GitHub lists both on each CI run. A PR never gets a bundle that CI built for another PR, even a closed one from the same branch and commit. Use synthetic data only.

A preview runs the PR's bundle with the `wrangler.toml` files and the deploy script on `main`. A binding, variable, flag, or compatibility date that the PR adds or changes there is missing from its preview, so a page that needs it fails or does not show it. The PR cannot supply its own Wrangler config. The deploy job holds the credentials for every test site, and a Wrangler config can name any database, bucket, or Worker in that account. To preview such a change, first merge the config change in its own PR, with the test site's own value in `stage()` in `deploy_sheets.py`. Until `stage()` has that value, it refuses to create any preview.

## Release tags

`release.yml` tags a commit that is already live, so a tag or GitHub release never gates a deploy.

| Channel | Trigger | What it produces |
| --- | --- | --- |
| nightly | Scheduled (`17 9 * * *`) or manual `nightly` | A prerelease tagged `vX.Y.Z-nightly.YYYYMMDD.N` for `main`, only when its production deploy succeeded and it is at least 20 hours and one commit past the last nightly |
| stable | Push a `vX.Y.Z` tag, or manual `stable` | A release for the latest nightly's commit, or for the tagged commit if it is live |
| preview | Manual only | An untagged draft release for any branch, never published |

Set the repository variable `PAUSE_NIGHTLY=true` to stop scheduled nightlies. Manual runs still work.

The version comes from the tag and is stamped into the build in memory. After a stable release, the `finalize` job pushes the version to the branch `release/record-<tag>` and opens the pull request `chore(release): prepare <tag>`. `main` records the version once that pull request merges. That merge deploys like any other.

## One-time setup

1. Keep **Allow GitHub Actions to create and approve pull requests** on under Settings > Actions > General. `finalize` opens the version pull request with the workflow's own token, so it needs no app or key.
2. In the `production` environment set the secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `CF_WEB_ANALYTICS_TOKEN` (the production Web Analytics beacon) and the variables `SHEETS_PRODUCTION_D1_ID`, `SHEETS_PRODUCTION_LIVE` and `SHEETS_CORE_PROD_LIVE`.
3. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Merging the version pull request

After a stable release, open the pull request that `finalize` prints.

1. Select **Approve workflows to run**. GitHub holds CI because a workflow opened the pull request, and drops the held runs after 30 days.
2. Review and merge it like any other change. If `main` already records a later version, close it instead.

## Recovering

- A failed deploy stops at the failing step (the API deploys before the web Worker). Re-run the failed job or merge the fix.
- A release stuck as a draft holds no tag. Delete it and start again.
- If `finalize` fails, re-run the failed jobs. It picks up the branch and pull request it already made. If it reports that the branch holds other changes, delete or rename that branch first.
