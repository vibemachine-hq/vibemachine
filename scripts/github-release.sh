#!/usr/bin/env bash
# Publishes a GitHub Release for a vX.Y.Z tag (task VM-1335, .github/workflows/release.yml, docs/RELEASING.md) or
# a nightly pre-release X.Y.Z-nightly.YYYYMMDD (task VM-1476, the prerelease job of .github/workflows/images.yml).
#   TAG=<tag> [DRY_RUN=1] [VIBEM_RELEASE_IMAGES_DONE=1] scripts/github-release.sh <dir>
# <dir> holds `node scripts/release.mjs assets --tag $TAG --out <dir>`: notes.md and assets/*.
# 1. Waits for the Images workflow (images.yml) of the tag's push to finish: the release links images that must exist
#    first. Fails when that run failed or did not finish within VIBEM_RELEASE_WAIT_MIN minutes (120).
#    VIBEM_RELEASE_IMAGES_DONE=1 skips the wait: the caller runs after the images (a nightly, in images.yml itself).
# 2. Creates the release (a stable vX.Y.Z is marked latest — install.sh resolves its default version from
#    releases/latest; vX.Y.Z-rc.N and nightlies are pre-releases, never latest) with the notes and the assets; a
#    release that already exists (a rerun, a second nightly of a day) gets its notes and assets replaced.
# DRY_RUN=1 waits for nothing and changes nothing: it prints what it would do. Needs `gh` with GH_TOKEN and GH_REPO.
set -euo pipefail

dir="${1:?usage: TAG=vX.Y.Z scripts/github-release.sh <dir>}"
TAG="${TAG:?TAG is required}"
DRY_RUN="${DRY_RUN:-0}"
WORKFLOW="${VIBEM_RELEASE_IMAGES_WORKFLOW:-images.yml}"
WAIT_MIN="${VIBEM_RELEASE_WAIT_MIN:-120}"
POLL_S="${VIBEM_RELEASE_POLL_S:-30}"

[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ || "$TAG" =~ ^[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}$ ]] ||
  { echo "github-release: $TAG is not vX.Y.Z or X.Y.Z-nightly.YYYYMMDD" >&2; exit 1; }
[ -s "$dir/notes.md" ] || { echo "github-release: $dir/notes.md is missing" >&2; exit 1; }
assets=()
for f in install.sh docker-compose.yml docker-compose.release.yml SHA256SUMS; do
  [ -s "$dir/assets/$f" ] || { echo "github-release: $dir/assets/$f is missing" >&2; exit 1; }
  assets+=("$dir/assets/$f")
done
sha="${SHA:-$(git rev-parse "$TAG^{commit}")}"
kind=(--latest)
case "$TAG" in *-*) kind=(--prerelease --latest=false) ;; esac

if [ "$DRY_RUN" = "1" ]; then
  echo "github-release: dry run, nothing is published"
  echo "  would wait for $WORKFLOW on $sha ($TAG)"
  echo "  would run: gh release create $TAG ${kind[*]} --verify-tag --title \"VibeMachine $TAG\" --notes-file $dir/notes.md ${assets[*]}"
  echo "--- notes.md"
  cat "$dir/notes.md"
  echo "--- SHA256SUMS"
  cat "$dir/assets/SHA256SUMS"
  exit 0
fi

# 1. The images of this tag.
deadline=$(( $(date +%s) + WAIT_MIN * 60 ))
[ "${VIBEM_RELEASE_IMAGES_DONE:-0}" = "1" ] && echo "github-release: images of $TAG published before this step"
while [ "${VIBEM_RELEASE_IMAGES_DONE:-0}" != "1" ]; do
  # The newest run of the workflow for this commit and tag: "<status> <conclusion> <url>".
  run="$(gh run list --workflow "$WORKFLOW" --commit "$sha" --event push --limit 20 \
    --json status,conclusion,headBranch,url \
    --jq "[.[] | select(.headBranch == \"$TAG\")][0] | \"\(.status) \(.conclusion) \(.url)\"" 2>/dev/null || true)"
  read -r status conclusion url <<<"${run:-}" || true
  if [ "${status:-}" = "completed" ]; then
    if [ "$conclusion" = "success" ]; then
      echo "github-release: images of $TAG published ($url)"
      break
    fi
    echo "github-release: the $WORKFLOW run of $TAG ended '$conclusion' ($url): no release without its images" >&2
    exit 1
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "github-release: $WORKFLOW for $TAG did not finish within $WAIT_MIN min (status '${status:-no run yet}')" >&2
    exit 1
  fi
  echo "github-release: waiting for $WORKFLOW of $TAG (${status:-no run yet})"
  sleep "$POLL_S"
done

# 2. The release.
if gh release view "$TAG" >/dev/null 2>&1; then
  echo "github-release: $TAG exists, replacing its notes and assets"
  gh release edit "$TAG" --title "VibeMachine $TAG" --notes-file "$dir/notes.md" "${kind[@]}"
  gh release upload "$TAG" "${assets[@]}" --clobber
else
  gh release create "$TAG" "${kind[@]}" --verify-tag --title "VibeMachine $TAG" --notes-file "$dir/notes.md" "${assets[@]}"
fi
echo "github-release: $TAG released"
