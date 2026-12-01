#!/usr/bin/env bash
# Decides which CI areas a pull request touches, so a PR only runs the jobs its files can
# break. Writes `<area>=true|false` lines to $GITHUB_OUTPUT (or stdout).
# Pushes to main, the nightly schedule and manual runs always run everything.
# Usage: changes.sh <event_name> [base_sha head_sha]
set -euo pipefail

out="${GITHUB_OUTPUT:-/dev/stdout}"
areas=(e2e images installer share agent agent_image)

emit_all() {
  for a in "${areas[@]}"; do echo "$a=$1" >>"$out"; done
}

if [[ "${1:-}" != pull_request ]]; then
  emit_all true
  exit 0
fi

base="${2:?base sha}"
head="${3:?head sha}"
# No rename detection (a move lists both paths) and no quoting of non-ASCII names.
if ! files="$(git -c core.quotePath=false diff --name-only --no-renames "$base" "$head")"; then
  echo "diff $base..$head failed, running everything" >&2
  emit_all true
  exit 0
fi

declare -A hit=()
for a in "${areas[@]}"; do hit[$a]=false; done

while IFS= read -r f; do
  [[ -z "$f" ]] && continue
  case "$f" in
    # A change to CI itself runs everything once.
    .github/workflows/* | .github/scripts/*)
      for a in "${areas[@]}"; do hit[$a]=true; done
      continue ;;
    # Template READMEs ship in the core image.
    templates/*) ;;
    # Docs and notes: lint (prettier) and the security scans still run.
    docs/* | *.md | .claude/* | LICENSE | .gitleaksignore) continue ;;
  esac
  # Everything that ends up in the core or web app: e2e and the core image smokes.
  case "$f" in
    apps/agent/* | deploy/* | test/docker/* | test/install*) ;;
    *) hit[e2e]=true ;;
  esac
  # Everything that goes into the core image: docker health and the HA smoke.
  case "$f" in
    apps/agent/package.json) hit[images]=true ;; # part of the workspace install
    apps/agent/* | e2e/* | playwright.config.ts) ;;
    *) hit[images]=true ;;
  esac
  case "$f" in
    # The installer also reads the core's setup-link log line and writes its env file.
    deploy/install*.sh | deploy/docker-compose.core*.yml | deploy/Dockerfile.core | test/install* | \
      apps/core/* | .dockerignore | .npmrc)
      hit[installer]=true ;;
  esac
  case "$f" in
    apps/share/* | packages/* | design/* | deploy/*share* | package.json | pnpm-lock.yaml | \
      pnpm-workspace.yaml | tsconfig*.json | .dockerignore | .npmrc)
      hit[share]=true ;;
  esac
  # The agent smoke runs core + agent + a real game server.
  case "$f" in
    apps/agent/* | apps/core/* | packages/shared/* | templates/games/* | test/docker/* | deploy/* | \
      package.json | pnpm-lock.yaml | pnpm-workspace.yaml | tsconfig*.json | .dockerignore | .npmrc)
      hit[agent]=true ;;
  esac
  case "$f" in
    apps/agent/* | packages/shared/* | package.json | pnpm-lock.yaml | pnpm-workspace.yaml | \
      tsconfig*.json | .dockerignore | .npmrc)
      hit[agent_image]=true ;;
  esac
done <<<"$files"

for a in "${areas[@]}"; do echo "$a=${hit[$a]}" | tee -a "$out" >&2; done
