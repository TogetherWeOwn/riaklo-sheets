#!/usr/bin/env bash
# Decides whether a preview deploy is still wanted and which CI run built its bundle.
# The PR must still want a preview (preview-state.sh) and be at the commit CI built, and
# the run's `sheets-release-worker` bundle must not have expired. Writes skip=true|false,
# run_id, and gone=true for a PR whose site must go, with clear_label=true if an old
# label must go too, to $GITHUB_OUTPUT. Runs from the default branch; it never reads PR
# code.
# Env: GH_TOKEN, GITHUB_REPOSITORY, EVENT, PR_NUMBER, HEAD_SHA, RUN_ID (workflow_run only).
set -euo pipefail

skip() {
  echo "$1"
  echo "skip=true" >> "$GITHUB_OUTPUT"
  exit 0
}

pr=$(bash "$(dirname "$0")/preview-state.sh")
if jq -e .gone <<< "$pr" > /dev/null; then
  jq -r '"gone=true", "clear_label=\(.clear_label)"' <<< "$pr" >> "$GITHUB_OUTPUT"
  skip "PR #$PR_NUMBER is closed or has no current preview request; not deploying."
fi
jq -e --arg sha "$HEAD_SHA" '.head == $sha' <<< "$pr" > /dev/null \
  || skip "PR #$PR_NUMBER is no longer at $HEAD_SHA; not deploying."
if [ "$EVENT" = pull_request_target ]; then
  runs=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$HEAD_SHA&event=pull_request&status=success&per_page=100")
  RUN_ID=$(jq -r --arg repo "$GITHUB_REPOSITORY" --argjson pr "$PR_NUMBER" '
    first(.workflow_runs[] | select(.head_repository.full_name == $repo and [.pull_requests[].number] == [$pr]).id) // empty' <<< "$runs")
  [ -n "$RUN_ID" ] || skip "CI has no successful run at $HEAD_SHA for PR #$PR_NUMBER alone; the preview deploys when it does."
fi
gh api "repos/$GITHUB_REPOSITORY/actions/runs/$RUN_ID/artifacts?name=sheets-release-worker" \
  --jq 'any(.artifacts[]; .expired == false)' | grep -qx true \
  || skip "CI run $RUN_ID has no sheets-release-worker bundle; the change did not build the web shell."
printf 'skip=false\nrun_id=%s\n' "$RUN_ID" >> "$GITHUB_OUTPUT"
