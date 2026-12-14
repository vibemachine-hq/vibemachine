#!/usr/bin/env bash
# Prunes old nightly pre-releases (task VM-1476, the prerelease job of .github/workflows/images.yml, docs/RELEASING.md).
#   [DRY_RUN=1] [VIBEM_NIGHTLY_KEEP=14] scripts/prune-nightlies.sh
# Keeps the newest VIBEM_NIGHTLY_KEEP nightlies (X.Y.Z-nightly.YYYYMMDD[.N], by version;
# a day's later .N pre-releases count one each, VM-1949) and deletes every older one: the
# GitHub pre-release together with its git tag (`gh release delete --cleanup-tag`), a nightly tag without a release
# (from before VM-1476) as a tag. Releases, release candidates and their tags are never touched; neither are the
# images on GHCR. Needs `gh` (GH_TOKEN, GH_REPO) and a git checkout whose `origin` may push tags.
set -euo pipefail

KEEP="${VIBEM_NIGHTLY_KEEP:-14}"
DRY_RUN="${DRY_RUN:-0}"
here="$(cd "$(dirname "$0")" && pwd)"

releases="$(gh release list --limit 1000 --json tagName --jq '.[].tagName')"
tags="$(git ls-remote --tags origin | awk '{ sub("^refs/tags/", "", $2); sub("\\^\\{\\}$", "", $2); print $2 }')"
prune="$(printf '%s\n%s\n' "$releases" "$tags" | node "$here/release.mjs" prune-nightlies --keep "$KEEP")"
if [ -z "$prune" ]; then
  echo "prune-nightlies: nothing to prune (keeping the newest $KEEP)"
  exit 0
fi
while read -r tag; do
  if grep -qxF "$tag" <<<"$releases"; then
    what="pre-release and tag"
    cmd=(gh release delete "$tag" --cleanup-tag --yes)
  else
    what="tag"
    cmd=(git push -q origin ":refs/tags/$tag")
  fi
  if [ "$DRY_RUN" = "1" ]; then
    echo "prune-nightlies: would delete the $what $tag: ${cmd[*]}"
  else
    "${cmd[@]}"
    echo "prune-nightlies: deleted the $what $tag"
  fi
done <<<"$prune"
