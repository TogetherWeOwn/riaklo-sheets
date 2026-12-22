#!/usr/bin/env bash
# Decides whether a preview deploy is still wanted and which CI run built its bundle.
# The PR must still want a preview (preview-state.sh) and be at the commit CI built, and
# the run's `sheets-release-worker-<n>` bundle must not have expired. A run lists the PRs
# open on its branch now, so a closed PR's run can list this one. Only the bundle's name
# says which PR it was built for. Writes skip=true|false,
# run_id, and gone=true for a PR whose site must go, with clear_label=true if an old
# label must go too, to $GITHUB_OUTPUT. Runs from the default branch; it never reads PR
# code.
# Env: GH_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, HEAD_SHA, EVENT_RUN_ID (empty for a label).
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
runs=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$HEAD_SHA&event=pull_request&status=success&per_page=100")
runs=$(jq -r --arg repo "$GITHUB_REPOSITORY" --argjson pr "$PR_NUMBER" '
  .workflow_runs[] | select(.head_repository.full_name == $repo and [.pull_requests[].number] == [$pr]).id' <<< "$runs")
for run_id in $EVENT_RUN_ID $runs; do
  built=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run_id/artifacts?name=sheets-release-worker-$PR_NUMBER" \
    --jq 'any(.artifacts[]; .expired == false)')
  if [ "$built" = true ]; then
    printf 'skip=false\nrun_id=%s\n' "$run_id" >> "$GITHUB_OUTPUT"
    exit 0
  fi
done
skip "No successful CI run at $HEAD_SHA has a Sheets bundle for PR #$PR_NUMBER alone; not deploying."
