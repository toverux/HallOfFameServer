#!/usr/bin/env bash
# Deploys develop to staging, then with "production" to prod; see SKILL.md.
set -euo pipefail

api=https://coolify.mtq.io/api/v1
token=$(jq -r .mcpServers.coolify.headers.Authorization ~/.claude.json)
sha=$(git rev-parse develop)

fail() {
  echo "FAILED: $*"
  exit 1
}

coolify() {
  curl -sSf --max-time 60 -H "Authorization: $token" "$api/$1"
}

# Waits for the app's deployment of $sha, then runs the server's health check.
deploy() {
  local name=$1 app=$2 url=$3 line deployment status password body
  local deadline=$((SECONDS + 1200))

  echo "$name: waiting for the deployment of ${sha:0:8}"
  while :; do
    line=$(coolify "deployments/applications/$app?take=1" | jq -r --arg sha "$sha" \
      '.deployments[0] | select(.commit == $sha) | "\(.deployment_uuid) \(.status)"')

    read -r deployment status <<<"$line"

    case ${status:-} in
      finished) break ;;
      failed | cancelled*) fail "$name deployment $deployment $status" ;;
    esac

    ((SECONDS < deadline)) || fail "$name deployment of ${sha:0:8} not done in 20 minutes"
    sleep 10
  done

  echo "$name: deployment $deployment finished"

  password=$(coolify "applications/$app/envs" |
    jq -r '[.[] | select(.key == "HOF_SYSTEM_PASSWORD" and (.is_preview | not))][0].value')

  body=$(curl -sS --max-time 60 --fail-with-body -H "Authorization: System $password" \
    "$url/api/v1/system/healthcheck") || fail "$name health check: $body"

  echo "$name: health check passed"
}

[[ $# -eq 0 || $* == production ]] || fail "usage: deploy.sh [production]"

git push origin develop
deploy staging dk00gc40ksoosw8gog0sw8g4 https://test.halloffame.cs2.mtq.io

[[ ${1:-} == production ]] || exit 0

echo "ci: waiting for the run on ${sha:0:8}"
run=$(gh run list --commit "$sha" --workflow ci.yml --json databaseId -q '.[0].databaseId')
[[ -n $run ]] || fail "ci: no run on ${sha:0:8}"

gh run watch "$run" --exit-status >/dev/null || fail "ci run $run"
echo "ci: run $run passed"

git push . "$sha:main"
git push origin main
deploy prod bk4sk40wgcwc4k0gc8skwogw https://halloffame.cs2.mtq.io
