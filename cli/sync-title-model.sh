#!/bin/bash
# Words calls hooks on z with the direct Flash and Pro IDs. Keeps only uses Flash.
set -euo pipefail
export LC_ALL=C GH_PROMPT_DISABLED=1
export PATH="$PATH:/opt/homebrew/bin"
repo=github.com/chris-straka/ccez-keeps
if [[ $# != 2 || ! $1 =~ ^deepseek-[A-Za-z0-9._-]{1,87}$ ]]; then
  echo "Expected Flash and Pro model IDs" >&2
  exit 2
fi

# The variable is non-secret. An API failure must not look like an unset value.
current=$(gh variable list -R "$repo" --json name,value,updatedAt \
  --jq '.[] | select(.name == "DEEPSEEK_FLASH_MODEL") | [.value, .updatedAt] | @tsv')
if [[ ${current%%$'\t'*} == "$1" ]]; then
  # A dispatch can fail after the variable is saved. Retry on the next sync
  # only if no deployment picked it up or that deployment failed.
  since=${current##*$'\t'}
  run=$(gh run list -R "$repo" --branch main --workflow deploy.yml --created ">=$since" \
    --json event,status,conclusion,databaseId --jq '
      map(select(.event == "push" or .event == "workflow_dispatch")) | .[0] |
      if . == null then "missing"
      elif .status != "completed" or .conclusion == "success" then "done"
      else .databaseId end')
  case "$run" in
    done) exit 0 ;;
    missing) ;;
    *)
      # Android is independent and may have failed after the Worker shipped.
      deployed=$(gh run view "$run" -R "$repo" --json jobs \
        --jq 'any(.jobs[]; .name == "deploy" and .conclusion == "success")')
      if [[ $deployed == true ]]; then exit 0; fi
      ;;
  esac
else
  gh variable set DEEPSEEK_FLASH_MODEL -R "$repo" --body "$1"
fi
exec gh workflow run deploy.yml -R "$repo" --ref main -f title_model_only=true
