#!/usr/bin/env bash
# Decides whether a preview deploy is still wanted and which CI run built its bundle.
# The PR must still be open, labeled `preview` and at the commit CI built, and the
# run's `sheets-release-worker` bundle must not have expired. Writes skip=true|false
# and run_id to $GITHUB_OUTPUT. Runs from the default branch; it never reads PR code.
# Env: GH_TOKEN, GITHUB_REPOSITORY, EVENT, PR_NUMBER, HEAD_SHA, RUN_ID (workflow_run only).
set -euo pipefail

skip() {
  echo "$1"
  echo "skip=true" >> "$GITHUB_OUTPUT"
  exit 0
}

[ -n "$PR_NUMBER" ] || skip "No pull request is attached to this run."
if [ "$EVENT" = pull_request_target ]; then
  RUN_ID=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$HEAD_SHA&event=pull_request&status=success&per_page=1" \
    --jq '.workflow_runs[0].id // empty')
  [ -n "$RUN_ID" ] || skip "CI has not passed for $HEAD_SHA yet; the preview deploys when it does."
fi
pr=$(gh pr view "$PR_NUMBER" --repo "$GITHUB_REPOSITORY" --json state,labels,headRefOid)
jq -e --arg sha "$HEAD_SHA" '.state == "OPEN" and .headRefOid == $sha and any(.labels[]; .name == "preview")' <<< "$pr" > /dev/null \
  || skip "PR #$PR_NUMBER is not open, labeled preview and at $HEAD_SHA; not deploying."
gh api "repos/$GITHUB_REPOSITORY/actions/runs/$RUN_ID/artifacts?name=sheets-release-worker" \
  --jq 'any(.artifacts[]; .expired == false)' | grep -qx true \
  || skip "CI run $RUN_ID has no sheets-release-worker bundle; the change did not build the web shell."
printf 'skip=false\nrun_id=%s\n' "$RUN_ID" >> "$GITHUB_OUTPUT"
