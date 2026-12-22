#!/usr/bin/env bash
# One-time repository setup: creates two GitHub rulesets.
#   1. "Protect main"   - no direct pushes/force-pushes/deletion; changes only via pull request;
#                         required status check "CI Gate"; branch must be up to date with main.
#   2. "Branch naming"  - branches may only be named feature/*, bug/* (or main).
#
# Requires the GitHub CLI (`gh`) logged in as a repository ADMIN:   gh auth login
# Usage: bash scripts/ci/protect-main.sh [owner/repo]        (re-running updates the rulesets)
set -euo pipefail

REPO="${1:-puneetsaini-me/CodeFlex}"
command -v gh >/dev/null || { echo "Install the GitHub CLI first: https://cli.github.com" >&2; exit 1; }

upsert() { # $1 = ruleset name, stdin = JSON body
  local name="$1" body id
  body="$(cat)"
  id="$(gh api "repos/$REPO/rulesets" --jq ".[] | select(.name==\"$name\") | .id" | head -n1)"
  if [[ -n "$id" ]]; then
    echo "Updating ruleset '$name' (id $id)"
    echo "$body" | gh api -X PUT "repos/$REPO/rulesets/$id" --input - >/dev/null
  else
    echo "Creating ruleset '$name'"
    echo "$body" | gh api -X POST "repos/$REPO/rulesets" --input - >/dev/null
  fi
}

upsert "Protect main" <<'JSON'
{
  "name": "Protect main",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": true
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "required_status_checks": [ { "context": "CI Gate" } ]
      }
    }
  ]
}
JSON

upsert "Branch naming" <<'JSON'
{
  "name": "Branch naming",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["~ALL"], "exclude": [] } },
  "rules": [
    {
      "type": "branch_name_pattern",
      "parameters": { "name": "feature/*, bug/* or main", "negate": false, "operator": "regex", "pattern": "^(main|feature/.+|bug/.+)$" }
    }
  ]
}
JSON

echo "Done. Review: https://github.com/$REPO/settings/rules"
