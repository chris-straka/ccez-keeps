#!/bin/bash
# Only main pushes and dispatches can deploy. A later model dispatch may
# share the exact same commit, so comparing the branch tip isn't enough.
set -euo pipefail
url="$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/actions/workflows/deploy.yml/runs"
# Public run metadata. No token, workflow write access or model value needed.
# GitHub permits a minute of caching. Each job needs a fresh view, even
# when a second run for this commit began seconds after the first.
check="$GITHUB_RUN_NUMBER-$GITHUB_RUN_ATTEMPT-$GITHUB_JOB"
latest=$(curl -fsS --retry 2 --max-time 15 -H "Cache-Control: no-cache" \
  "$url?branch=main&per_page=20&check=$check" |
  jq -er '[.workflow_runs[] | select(.head_branch == "main" and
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
