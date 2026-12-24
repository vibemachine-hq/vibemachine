#!/usr/bin/env bash
# Publishes a GitHub Release for a vX.Y.Z tag (task VM-1335, .github/workflows/release.yml, docs/RELEASING.md) or
# a nightly pre-release X.Y.Z-nightly.YYYYMMDD[.N] (task VM-1476, .N: VM-1949, the prerelease job of .github/workflows/images.yml).
#   TAG=<tag> [DRY_RUN=1] [VIBEM_RELEASE_IMAGES_DONE=1] scripts/github-release.sh <dir>
# <dir> holds `node scripts/release.mjs assets --tag $TAG --out <dir>`: notes.md and assets/*.
# 1. Waits for the Images workflow (images.yml) of the tag to finish: the release links images that must exist first.
#    Runs of the tag's push and runs started by hand on the tag both count (VM-2219): while one is unfinished it
#    waits, then the newest successful one is used. Fails when none succeeded or none finished within
#    VIBEM_RELEASE_WAIT_MIN minutes (120). A run in which only macOS bundle jobs failed is good enough (VM-2391): the
#    images and Linux bundles are out, the release goes on with a warning.
#    VIBEM_RELEASE_IMAGES_DONE=1 skips the wait: the caller runs after the images (a nightly, in images.yml itself).
# 2. Creates the release (a stable vX.Y.Z is marked latest — install.sh resolves its default version from
#    releases/latest; vX.Y.Z-rc.N and nightlies are pre-releases, never latest) with the notes and the assets; a
#    release that already exists (a rerun) gets its notes and assets replaced.
#    VIBEM_RELEASE_BUNDLES=1: then the native bundles of that run (artifact `native-bundles`, VM-1484, and the darwin
#    ones `native-bundles-darwin-<arch>` when that run built them, VM-2168) join the assets and SHA256SUMS. Every
#    file in <dir>/assets is uploaded.
# DRY_RUN=1 waits for nothing and changes nothing: it prints what it would do. Needs `gh` with GH_TOKEN and GH_REPO.
set -euo pipefail

dir="${1:?usage: TAG=vX.Y.Z scripts/github-release.sh <dir>}"
TAG="${TAG:?TAG is required}"
DRY_RUN="${DRY_RUN:-0}"
WORKFLOW="${VIBEM_RELEASE_IMAGES_WORKFLOW:-images.yml}"
WAIT_MIN="${VIBEM_RELEASE_WAIT_MIN:-120}"
POLL_S="${VIBEM_RELEASE_POLL_S:-30}"

[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ || "$TAG" =~ ^[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}(\.[1-9][0-9]*)?$ ]] ||
  { echo "github-release: $TAG is not vX.Y.Z or X.Y.Z-nightly.YYYYMMDD[.N]" >&2; exit 1; }
[ -s "$dir/notes.md" ] || { echo "github-release: $dir/notes.md is missing" >&2; exit 1; }
for f in install.sh docker-compose.yml docker-compose.release.yml SHA256SUMS; do
  [ -s "$dir/assets/$f" ] || { echo "github-release: $dir/assets/$f is missing" >&2; exit 1; }
done
list_assets() { # every file of the assets dir, the four release files first
  assets=()
  for f in install.sh docker-compose.yml docker-compose.release.yml SHA256SUMS; do assets+=("$dir/assets/$f"); done
  for f in "$dir"/assets/*; do
    case "$(basename "$f")" in install.sh | docker-compose.yml | docker-compose.release.yml | SHA256SUMS) ;; *) assets+=("$f") ;; esac
  done
}
list_assets
warn() {
  echo "github-release: warning: $*" >&2
  [ "${GITHUB_ACTIONS:-}" != "true" ] || echo "::warning::github-release: $*"
}
# The jobs of an Images run that keep it from being released, one per line; empty = only the macOS bundle jobs
# ("Native bundle darwin (<arch>)", not required: VM-2168) did not succeed. "Native bundles" runs after both images.
blocking_jobs() {
  { gh run view "$1" --json jobs || true; } | node -e '
    let jobs;
    try { jobs = JSON.parse(require("node:fs").readFileSync(0, "utf8")).jobs; } catch {}
    if (!Array.isArray(jobs)) { console.log("its jobs could not be read"); process.exit(0); }
    const needed = jobs.filter((j) => !j.name.startsWith("Native bundle darwin"));
    const bad = needed.filter((j) => j.conclusion !== "success" && j.conclusion !== "skipped");
    for (const j of bad) console.log(`${j.name}: ${j.conclusion || "not finished"}`);
    if (!bad.length && !needed.some((j) => j.name === "Native bundles" && j.conclusion === "success"))
      console.log("Native bundles: did not run");
  '
}
sha="${SHA:-$(git rev-parse "$TAG^{commit}")}"
kind=(--latest)
case "$TAG" in *-*) kind=(--prerelease --latest=false) ;; esac

if [ "$DRY_RUN" = "1" ]; then
  echo "github-release: dry run, nothing is published"
  echo "  would wait for $WORKFLOW on $sha ($TAG)"
  [ "${VIBEM_RELEASE_BUNDLES:-0}" = "1" ] && echo "  would add the native bundles of that run (artifacts native-bundles, native-bundles-darwin-*)"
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
  # The run of the workflow for this commit and tag that decides: an unfinished one, else the newest successful one,
  # else the newest: "<status> <conclusion> <url> <id>". `-`: gh prints an unfinished run's conclusion as ''.
  run="$(gh run list --workflow "$WORKFLOW" --commit "$sha" --limit 50 \
    --json status,conclusion,event,headBranch,url,databaseId \
    --jq "[.[] | select(.headBranch == \"$TAG\" and (.event == \"push\" or .event == \"workflow_dispatch\"))]
      | (map(select(.status != \"completed\")) + map(select(.conclusion == \"success\")) + .)[0] // empty
      | \"\(.status) \(if (.conclusion // \"\") == \"\" then \"-\" else .conclusion end) \(.url) \(.databaseId)\"" 2>/dev/null || true)"
  read -r status conclusion url run_id <<<"${run:-}" || true
  if [ "${status:-}" = "completed" ]; then
    blocking=""
    if [ "$conclusion" != "success" ]; then
      blocking="$(blocking_jobs "${run_id:-}")"
      [ -n "$blocking" ] || warn "the $WORKFLOW run of $TAG ended '$conclusion' ($url), but only macOS bundle jobs failed: releasing without them"
    fi
    if [ -z "$blocking" ]; then
      echo "github-release: images of $TAG published ($url)"
      if [ "${VIBEM_RELEASE_BUNDLES:-0}" = "1" ]; then
        gh run download "$run_id" -n native-bundles -D "$dir/assets"
        # The darwin bundles (VM-2168): one artifact per arch, each into a directory of its name; not required.
        rm -rf "$dir/darwin"
        if gh run download "$run_id" -p 'native-bundles-darwin-*' -D "$dir/darwin"; then
          find "$dir/darwin" -type f -name 'vibemachine-*-darwin-*' -exec mv {} "$dir/assets/" \;
        fi
        for a in arm64 amd64; do
          ls "$dir"/assets/vibemachine-*-darwin-"$a".tar.gz >/dev/null 2>&1 || warn "no darwin/$a bundle in run $run_id"
        done
        rm -rf "$dir/darwin"
        "$(dirname "$0")/release-bundles.sh" sums "$dir/assets"
        list_assets
        echo "github-release: native bundles of run $run_id added"
      fi
      break
    fi
    echo "github-release: the $WORKFLOW run of $TAG ended '$conclusion' ($url): no release without its images and Linux bundles" >&2
    sed 's/^/  /' <<<"$blocking" >&2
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
