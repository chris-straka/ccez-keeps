#!/bin/bash
# Only main pushes and dispatches can deploy. A later model dispatch may
# share the exact same commit, so comparing the branch tip isn't enough.
set -euo pipefail
url="repos/$GITHUB_REPOSITORY/actions/workflows/deploy.yml/runs"
# Use the job's existing read-only token. Shared runner IPs can exhaust
# the public API's anonymous quota before this job starts.
# GitHub permits a minute of caching. Each job needs a fresh view, even
# when a second run for this commit began seconds after the first.
check="$GITHUB_RUN_NUMBER-$GITHUB_RUN_ATTEMPT-$GITHUB_JOB"
latest=$(gh api -H "Cache-Control: no-cache" "$url?branch=main&per_page=20&check=$check" \
  --jq '[.workflow_runs[] | select(.head_branch == "main" and
    (.event == "push" or .event == "workflow_dispatch")) | .run_number] | max')
if [[ ! $latest =~ ^[0-9]+$ || ! $GITHUB_RUN_NUMBER =~ ^[0-9]+$ ]] || (( latest < GITHUB_RUN_NUMBER )); then
  echo "Cannot confirm the latest deployment run" >&2
  exit 1
fi
if (( latest == GITHUB_RUN_NUMBER )); then
  echo 'current=true'
else
  echo "Superseded by deploy run $latest" >&2
  echo 'current=false'
fi
