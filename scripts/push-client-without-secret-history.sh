#!/usr/bin/env bash
# Push current tree to `client` remote as a single commit (no old history with leaked keys).
# Usage: ./scripts/push-client-without-secret-history.sh
set -euo pipefail
cd "$(dirname "$0")/.."

if ! git remote get-url client &>/dev/null; then
  echo "Add remote first: git remote add client https://github.com/NursevarsityApp/Nursevarsity-backend.git"
  exit 1
fi

if git status --porcelain | grep -q '^'; then
  echo "Commit or stash local changes before running this script."
  exit 1
fi

PREV_BRANCH=$(git branch --show-current)
CLEAN_BRANCH="client-clean-$(date +%Y%m%d)"

git checkout --orphan "$CLEAN_BRANCH"
git add -A
if git diff --cached --quiet; then
  echo "Nothing to commit."
  git checkout "$PREV_BRANCH"
  git branch -D "$CLEAN_BRANCH" 2>/dev/null || true
  exit 1
fi

git commit -m "Nursevarsity backend (env-based secrets; no credentials in tree)"

echo "Pushing to client/main (single commit, no historical secrets)..."
git push client "HEAD:main" --force

git checkout "$PREV_BRANCH"
git branch -D "$CLEAN_BRANCH"

echo "Done. Remote: client -> main"
echo "Use: git push client HEAD:main  (only this pattern — not git push client --all)"