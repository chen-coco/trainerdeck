#!/usr/bin/env bash
# Run only in the protected stable tag job, after the release exists.
set -euo pipefail

test "$GITHUB_REPOSITORY" = chen-coco/trainerdeck
test "$GITHUB_EVENT_NAME" = push
test "$GITHUB_REF" = refs/tags/v1.0.0
tested="$(git rev-parse HEAD^{commit})"
test "$tested" = "$(git rev-parse "$GITHUB_SHA^{commit}")"
branch=refs/heads/codex/release-1.0.0
git fetch --no-tags origin "$GITHUB_REF"
test "$tested" = "$(git rev-parse FETCH_HEAD^{commit})"
git fetch --no-tags origin "$branch"
test "$tested" = "$(git rev-parse FETCH_HEAD^{commit})"
git fetch --no-tags origin refs/heads/main
base="$(git rev-parse FETCH_HEAD^{commit})"
git merge-base --is-ancestor "$base" "$tested"

# Both refs must still match. The ancestry check excludes rewriting main.
git push --atomic --force-with-lease="$branch:$tested" --force-with-lease="refs/heads/main:$base" \
    origin "$tested:refs/heads/main" ":$branch"
