#!/usr/bin/env bash
# Commits a release's generated CHANGELOG.md section to develop (task VM-1477, .github/workflows/release.yml).
#   TAG=vX.Y.Z scripts/changelog-develop.sh <section file> <develop checkout>
# The section (`release.mjs assets` wrote it: the notes of the GitHub Release) replaces a section of the same version
# or goes below `## Unreleased`; the Unreleased notes it carries leave that section. Nothing to commit = done (a rerun).
# A push that lost a race with a merge into develop is retried on the new head (3 times).
set -euo pipefail

section="$(realpath "${1:?usage: TAG=vX.Y.Z scripts/changelog-develop.sh <section file> <develop checkout>}")"
dir="${2:?develop checkout}"
TAG="${TAG:?TAG is required}"
script="$(cd "$(dirname "$0")" && pwd)/release.mjs"
version="${TAG#v}"
branch="${VIBEM_CHANGELOG_BRANCH:-develop}"

cd "$dir"
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
for attempt in 1 2 3; do
  node "$script" changelog --root . --version "$version" --section "$section" --write
  if git diff --quiet -- CHANGELOG.md; then
    echo "changelog-develop: CHANGELOG.md on $branch has the $version section already"
    exit 0
  fi
  git commit -q -m "docs(changelog): $TAG release notes" -- CHANGELOG.md
  if git push -q origin "HEAD:$branch"; then
    echo "changelog-develop: $version section committed to $branch ($(git rev-parse --short HEAD))"
    exit 0
  fi
  echo "changelog-develop: push $attempt refused, retrying on the new $branch head" >&2
  git fetch -q origin "$branch"
  git reset -q --hard "origin/$branch"
done
echo "changelog-develop: could not push the $version section to $branch; add it by hand (docs/RELEASING.md)" >&2
exit 1
